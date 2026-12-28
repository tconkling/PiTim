import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createTwoFilesPatch, diffLines } from "diff";
import type { EditToolName } from "./events.ts";
import { findIde, type IdeReview, openReview, type ReviewVerdict } from "./ide-client.ts";

const STATUS_KEY = "ide-diff";

export type Choice = "yes" | "always" | "no";

/** What a review needs from the extension that runs it. */
export interface ReviewHost {
	/** Returns whether the user has to review a change. The answer can change while a review waits. */
	isReviewNeeded(toolName: EditToolName, filePath: string): boolean;
	/** Applies later changes without review, and tells the user so. */
	turnOffReview(ctx: ExtensionContext): void;
	/**
	 * Asks whether to apply a change. `ideName` is the IDE that also shows the change, if any. Resolves undefined when
	 * `dismiss` fires, and never resolves without a terminal UI.
	 */
	askUser(
		ctx: ExtensionContext,
		toolName: EditToolName,
		filePath: string,
		ideName: string | undefined,
		dismiss: AbortSignal,
	): Promise<Choice | undefined>;
}

/**
 * What happened to one tool call's write, filled in by its operations and read after the tool returns.
 */
export interface WriteOutcome {
	// Absolute path written; absent when the tool never reached writeFile.
	filePath?: string;
	// Contents the tool proposed.
	proposed?: string;
	// Contents the user accepted; differs from `proposed` when the user edited the diff. Absent without a review.
	accepted?: string;
	// Whether the file changed on disk between opening the diff and accepting it.
	changedOnDisk?: boolean;
}

export function normalizeEol(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

/**
 * Returns `returned` with the BOM and line breaks of `proposed`, which the IDE's LF-only document dropped. A reworded line
 * gets the line break of the line it replaces, and an added line gets that of the line before it.
 */
function restoreEncoding(returned: string, proposed: string): string {
	const bom = proposed.startsWith("\uFEFF") ? "\uFEFF" : "";
	const proposedText = proposed.slice(bom.length);
	const proposedLines = proposedText.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
	const getLineBreak = (line: string | undefined) => line?.match(/[\r\n]+$/)?.[0];

	let result = bom;
	let lineBreak = getLineBreak(proposedLines[0]) ?? "\n";
	let nextLine = 0;
	for (const change of diffLines(normalizeEol(proposedText), returned)) {
		if (change.added) {
			result += change.value.replace(/\n/g, lineBreak);
			continue;
		}
		const lines = proposedLines.slice(nextLine, nextLine + change.count);
		nextLine += change.count;
		// The last line of a file may have no line break.
		lineBreak = getLineBreak(lines.at(-1)) ?? lineBreak;
		if (!change.removed) {
			result += lines.join("");
		}
	}
	return result;
}

/** Returns the file's text, or an empty string if the file doesn't exist. */
export async function readContents(filePath: string): Promise<string> {
	try {
		return await readFile(filePath, "utf-8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") {
			return "";
		}
		throw e;
	}
}

/** A replacement of the whole lines between two character offsets. */
interface LineEdit {
	start: number;
	end: number;
	replacement: string;
}

/** Returns the edits that turn `before` into `after`, in order, with at least one unchanged line between them. */
function getLineEdits(before: string, after: string): LineEdit[] {
	const edits: LineEdit[] = [];
	let offset = 0;
	let edit: LineEdit | undefined;
	for (const change of diffLines(before, after)) {
		if (!change.added && !change.removed) {
			offset += change.value.length;
			edit = undefined;
			continue;
		}
		if (!edit) {
			edit = { start: offset, end: offset, replacement: "" };
			edits.push(edit);
		}
		if (change.removed) {
			offset += change.value.length;
			edit.end = offset;
		} else {
			edit.replacement += change.value;
		}
	}
	return edits;
}

/**
 * Returns `base` with the changes from both `accepted` and `onDisk`, or undefined when they changed the same or
 * adjacent lines.
 */
function mergeChanges(base: string, accepted: string, onDisk: string): string | undefined {
	const edits = [...getLineEdits(base, accepted), ...getLineEdits(base, onDisk)].sort((a, b) => a.start - b.start);
	let merged = "";
	let previousEdit: LineEdit | undefined;
	for (const edit of edits) {
		// Edits from one side never touch each other, so two that touch come from different sides.
		if (previousEdit && edit.start <= previousEdit.end) {
			return undefined;
		}
		merged += base.slice(previousEdit?.end ?? 0, edit.start) + edit.replacement;
		previousEdit = edit;
	}
	return merged + base.slice(previousEdit?.end ?? 0);
}

/** Returns what the model needs to know about the review: the user's edits, and whether the file changed on disk. */
export function getReviewNote(outcome: WriteOutcome): string | undefined {
	if (outcome.accepted === undefined || outcome.proposed === undefined || outcome.filePath === undefined) {
		return undefined;
	}
	const name = path.basename(outcome.filePath);
	const notes: string[] = [];
	const before = normalizeEol(outcome.proposed.replace(/^\uFEFF/, ""));
	const after = normalizeEol(outcome.accepted.replace(/^\uFEFF/, ""));
	if (before !== after) {
		const patch = createTwoFilesPatch(`${name} (proposed)`, `${name} (accepted)`, before, after, undefined, undefined, { context: 2 });
		notes.push(`The user edited your change in the IDE before accepting it. This patch takes your proposal to what the user accepted:\n${patch}`);
	}
	if (outcome.changedOnDisk) {
		notes.push(
			`${name} also changed on disk during the review. Those changes were kept, and the accepted change was applied to them. Read the file again before you edit it.`,
		);
	}
	return notes.length > 0 ? notes.join("\n") : undefined;
}

/** Returns the functions that review the changes of one session's `edit` and `write` calls. */
export function createChangeReviewer(host: ReviewHost) {
	// Accepts each diff that is waiting for the user, as if they had answered "yes" in its prompt, unless it still needs
	// review. Some files need it even in auto mode.
	const acceptOpenDiffs = new Set<() => void>();
	// Settles when the latest `edit` or `write` call finishes.
	let lastCall: Promise<void> = Promise.resolve();

	const plainWrite = async (filePath: string, content: string) => {
		await mkdir(path.dirname(filePath), { recursive: true });
		await writeFile(filePath, content, "utf-8");
	};

	/** Turns off review for "always". Stops the turn and throws for "no", so the user can say what to do instead. */
	function applyChoice(choice: Choice, ctx: ExtensionContext): void {
		if (choice === "always") {
			host.turnOffReview(ctx);
			acceptOpenDiffs.forEach((accept) => accept());
		}
		if (choice === "no") {
			ctx.abort();
			throw new Error("The user rejected this change and will tell you what to do differently. The file is unchanged.");
		}
	}

	/**
	 * Writes an accepted change, keeping what was saved to other lines of the file since `base` was read. Throws if both
	 * changed the same lines.
	 */
	async function writeAccepted(filePath: string, base: string, accepted: string, outcome: WriteOutcome): Promise<void> {
		// The write replaces the whole file, which would erase anything saved to it during the review.
		const onDisk = await readContents(filePath);
		const merged = mergeChanges(base, accepted, onDisk);
		if (merged === undefined) {
			const name = path.basename(filePath);
			const patch = createTwoFilesPatch(`${name} (before)`, `${name} (accepted)`, base, accepted, undefined, undefined, { context: 2 });
			throw new Error(
				`The user accepted this change, but ${name} changed on disk during the review in the same place. This change was not written. ` +
					`Read the file again, then propose the accepted change again. Keep the user's wording exactly. This patch is the accepted change:\n${patch}`,
			);
		}
		await plainWrite(filePath, merged);
		outcome.accepted = accepted;
		outcome.changedOnDisk = onDisk !== base;
	}

	/** Runs a tool call. Passes it a promise that settles when the call before it finishes. */
	async function runInOrder<T>(call: (previousCall: Promise<void>) => Promise<T>): Promise<T> {
		const previousCall = lastCall;
		let finish!: () => void;
		const finished = new Promise<void>((resolve) => (finish = resolve));
		// A call can finish before an earlier one, so later calls wait for both.
		lastCall = previousCall.then(() => finished);
		try {
			return await call(previousCall);
		} finally {
			finish();
		}
	}

	/**
	 * Waits for the user to accept a change that only pi's transcript shows. Asks after `previousCall` settles, so changes
	 * proposed together are asked about in order. Throws if the user rejects the change or the turn is aborted.
	 */
	async function reviewInPi(
		toolName: EditToolName,
		filePath: string,
		signal: AbortSignal | undefined,
		ctx: ExtensionContext,
		previousCall: Promise<void>,
	): Promise<void> {
		const dismiss = new AbortController();
		const dismissPrompt = () => dismiss.abort();
		const acceptDiff = () => {
			if (!host.isReviewNeeded(toolName, filePath)) {
				dismissPrompt();
			}
		};
		try {
			await previousCall;
			if (signal?.aborted) {
				throw new Error("Operation aborted");
			}
			// The answer to an earlier change may have turned off review.
			if (host.isReviewNeeded(toolName, filePath)) {
				signal?.addEventListener("abort", dismissPrompt, { once: true });
				acceptOpenDiffs.add(acceptDiff);
				const choice = await host.askUser(ctx, toolName, filePath, undefined, dismiss.signal);
				if (signal?.aborted) {
					throw new Error("Operation aborted");
				}
				// Without an abort, only turning off review dismisses the prompt, and that accepts the change.
				applyChoice(choice ?? "yes", ctx);
			}
		} finally {
			signal?.removeEventListener("abort", dismissPrompt);
			acceptOpenDiffs.delete(acceptDiff);
		}
	}

	function makeWriter(
		toolName: EditToolName,
		toolCallId: string,
		signal: AbortSignal | undefined,
		ctx: ExtensionContext,
		outcome: WriteOutcome,
		previousCall: Promise<void>,
	) {
		return async (filePath: string, content: string) => {
			outcome.filePath = filePath;
			outcome.proposed = content;
			const needsReview = host.isReviewNeeded(toolName, filePath);
			const ide = needsReview ? findIde(filePath) : undefined;
			// Without an IDE or a terminal UI, nobody can answer.
			if (!needsReview || (!ide && ctx.mode !== "tui")) {
				await plainWrite(filePath, content);
				return;
			}
			const base = await readContents(filePath);
			if (!ide) {
				await reviewInPi(toolName, filePath, signal, ctx, previousCall);
				await writeAccepted(filePath, base, content, outcome);
				return;
			}
			const tabName = `[pi] ${path.basename(filePath)} (${toolCallId.slice(-4)})`;
			ctx.ui.setStatus(STATUS_KEY, `awaiting review in ${ide.ideName}: ${path.basename(filePath)}`);
			try {
				// IntelliJ documents hold LF text only; `restoreEncoding` puts the BOM and line breaks back on accept.
				const shown = normalizeEol(content.replace(/^\uFEFF/, ""));
				let review: IdeReview;
				try {
					review = await openReview(ide, filePath, shown, tabName, signal);
				} catch (e) {
					if (signal?.aborted) {
						throw e;
					}
					const failure = `IDE review failed (${(e as Error).message})`;
					if (ctx.mode !== "tui") {
						ctx.ui.notify(`${failure}; writing ${path.basename(filePath)} directly`, "warning");
						await plainWrite(filePath, content);
						return;
					}
					ctx.ui.notify(`${failure}. Answer in pi instead.`, "warning");
					ctx.ui.setStatus(STATUS_KEY, undefined);
					await reviewInPi(toolName, filePath, signal, ctx, previousCall);
					await writeAccepted(filePath, base, content, outcome);
					return;
				}

				// From here on only the user's approval writes the change. If the IDE fails, the prompt in pi stays open.
				let choice: Choice | undefined;
				let ideLost = false;
				const verdictInIde = review.verdict.catch((e: Error): Promise<ReviewVerdict> => {
					ideLost = true;
					if (signal?.aborted) {
						throw e;
					}
					if (choice !== undefined) {
						return new Promise(() => {}); // the user has answered in pi, which handles the failure below
					}
					if (ctx.mode !== "tui") {
						throw new Error(`The IDE review failed (${e.message}). The file is unchanged.`);
					}
					ctx.ui.notify(`Lost the diff in ${ide.ideName} (${e.message}). Answer in pi instead.`, "warning");
					return new Promise(() => {});
				});
				const dismiss = new AbortController();
				const onAbort = () => dismiss.abort();
				let acceptDiff!: () => void;
				const acceptedForSession = new Promise<Choice>((resolve) => {
					acceptDiff = () => {
						if (!host.isReviewNeeded(toolName, filePath)) {
							resolve("yes");
						}
					};
				});
				acceptOpenDiffs.add(acceptDiff);
				// The user may have turned off review while this diff was opening.
				acceptDiff();
				signal?.addEventListener("abort", onAbort, { once: true });
				let verdict: ReviewVerdict;
				try {
					const asked = host.askUser(ctx, toolName, filePath, ide.ideName, dismiss.signal);
					const first = await Promise.race([verdictInIde, asked, acceptedForSession]);
					dismiss.abort();
					if (signal?.aborted) {
						throw new Error("Operation aborted");
					}
					if (typeof first === "string") {
						choice = first;
						if (ideLost) {
							// The user was told that the diff is gone, so "yes" accepts the proposal as it is.
							verdict = choice === "no" ? { kind: "rejected" } : { kind: "accepted", contents: shown };
						} else {
							await review.answer(choice !== "no");
							// The IDE returns the contents with the user's edits.
							verdict = await review.verdict.catch((e: Error) => {
								if (signal?.aborted) {
									throw e;
								}
								throw new Error(
									"The user accepted this change, but the IDE disconnected before returning their edits. The file is unchanged. Propose the change again.",
								);
							});
						}
					} else {
						verdict = first ?? { kind: "rejected" };
					}
				} finally {
					signal?.removeEventListener("abort", onAbort);
					acceptOpenDiffs.delete(acceptDiff);
					dismiss.abort();
				}
				if (choice !== undefined) {
					applyChoice(choice, ctx);
				}
				if (verdict.kind === "rejected") {
					throw new Error("The user rejected this change in the IDE diff viewer. The file is unchanged.");
				}
				if (verdict.kind === "closed") {
					throw new Error(`The user closed the IDE diff without accepting it (${verdict.detail}). The file is unchanged.`);
				}
				await writeAccepted(filePath, base, restoreEncoding(verdict.contents, content), outcome);
			} finally {
				ctx.ui.setStatus(STATUS_KEY, undefined);
			}
		};
	}

	return { runInOrder, makeWriter };
}
