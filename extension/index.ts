import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	createEditToolDefinition,
	createWriteToolDefinition,
	type EditOperations,
	type ExtensionAPI,
	type ExtensionContext,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { createTwoFilesPatch, diffLines } from "diff";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { findIde, type IdeReview, openReview, type ReviewVerdict } from "./ide-client.ts";

const STATUS_KEY = "ide-diff";

/**
 * What happened to one tool call's write, filled in by its operations and read after the tool returns.
 */
interface WriteOutcome {
	// Absolute path written; absent when the tool never reached writeFile.
	filePath?: string;
	// Contents the tool proposed.
	proposed?: string;
	// Contents the user accepted; differs from `proposed` when the user edited the diff. Absent without a review.
	accepted?: string;
	// Whether the file changed on disk between opening the diff and accepting it.
	changedOnDisk?: boolean;
}

function normalizeEol(text: string): string {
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
async function readContents(filePath: string): Promise<string> {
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

type Choice = "yes" | "always" | "no";

const CHOICES: { choice: Choice; label: string }[] = [
	{ choice: "yes", label: "Yes" },
	{ choice: "always", label: "Yes, and don't ask again this session" },
	{ choice: "no", label: "No, and tell pi what to do differently (esc)" },
];

/**
 * Asks in pi's editor slot whether to apply the change shown in the IDE: 1-3 picks, arrows and enter select, esc is
 * "no". Resolves undefined when `dismiss` fires, which happens once the user answers in the IDE.
 */
function askInPi(ctx: ExtensionContext, title: string, dismiss: AbortSignal): Promise<Choice | undefined> {
	if (ctx.mode !== "tui" || dismiss.aborted) {
		return new Promise(() => {}); // only the IDE can answer
	}
	return ctx.ui.custom<Choice | undefined>(
		(tui, theme, keybindings, done) => {
			let selected = 0;
			dismiss.addEventListener("abort", () => done(undefined), { once: true });
			return {
				render(width: number): string[] {
					const lines = [
						theme.fg("accent", theme.bold(title)),
						"",
						...CHOICES.map(({ label }, i) =>
							i === selected ? theme.fg("accent", `> ${i + 1}. ${label}`) : `  ${i + 1}. ${label}`,
						),
						"",
						theme.fg("dim", "1-3 or ↑↓ enter to answer here, or accept/reject in the IDE"),
					];
					return lines.map((line) => truncateToWidth(line, width));
				},
				handleInput(data: string): void {
					const digit = Number(data);
					if (digit >= 1 && digit <= CHOICES.length) {
						done(CHOICES[digit - 1].choice);
					} else if (keybindings.matches(data, "tui.select.up") || data === "k") {
						selected = (selected + CHOICES.length - 1) % CHOICES.length;
						tui.requestRender();
					} else if (keybindings.matches(data, "tui.select.down") || data === "j") {
						selected = (selected + 1) % CHOICES.length;
						tui.requestRender();
					} else if (keybindings.matches(data, "tui.select.confirm")) {
						done(CHOICES[selected].choice);
					} else if (keybindings.matches(data, "tui.select.cancel")) {
						done("no");
					}
				},
				invalidate() {},
			};
		},
		{ blocked: { kind: "permission", message: title } },
	);
}

export default function (pi: ExtensionAPI) {
	let enabled = true;
	// Accepts each diff that is waiting for the user, as if they had answered "yes" in its prompt.
	const acceptOpenDiffs = new Set<() => void>();

	const plainWrite = async (filePath: string, content: string) => {
		await mkdir(path.dirname(filePath), { recursive: true });
		await writeFile(filePath, content, "utf-8");
	};

	function makeWriter(toolCallId: string, signal: AbortSignal | undefined, ctx: ExtensionContext, outcome: WriteOutcome) {
		return async (filePath: string, content: string) => {
			outcome.filePath = filePath;
			outcome.proposed = content;
			const ide = enabled ? findIde(filePath) : undefined;
			if (!ide) {
				await plainWrite(filePath, content);
				return;
			}
			const base = await readContents(filePath);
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
					ctx.ui.notify(`IDE review failed (${(e as Error).message}); writing ${path.basename(filePath)} directly`, "warning");
					await plainWrite(filePath, content);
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
				const acceptedForSession = new Promise<Choice>((resolve) => (acceptDiff = () => resolve("yes")));
				acceptOpenDiffs.add(acceptDiff);
				if (!enabled) {
					acceptDiff(); // review was turned off while this diff was opening
				}
				signal?.addEventListener("abort", onAbort, { once: true });
				let verdict: ReviewVerdict;
				try {
					const asked = askInPi(ctx, `Apply this change to ${path.basename(filePath)}? (also open in ${ide.ideName})`, dismiss.signal);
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
				if (choice === "always") {
					enabled = false;
					acceptOpenDiffs.forEach((accept) => accept());
					ctx.ui.notify("Edits are applied without review for the rest of this session. /ide-diff on turns review back on.", "info");
				}
				if (choice === "no") {
					// Like Claude Code: stop the turn so the user can say what to do instead.
					ctx.abort();
					throw new Error("The user rejected this change and will tell you what to do differently. The file is unchanged.");
				}
				if (verdict.kind === "rejected") {
					throw new Error("The user rejected this change in the IDE diff viewer. The file is unchanged.");
				}
				if (verdict.kind === "closed") {
					throw new Error(`The user closed the IDE diff without accepting it (${verdict.detail}). The file is unchanged.`);
				}
				const accepted = restoreEncoding(verdict.contents, content);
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
			} finally {
				ctx.ui.setStatus(STATUS_KEY, undefined);
			}
		};
	}

	/** Returns what the model needs to know about the review: the user's edits, and whether the file changed on disk. */
	function getReviewNote(outcome: WriteOutcome): string | undefined {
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

	const cwd = process.cwd();
	const baseEdit = createEditToolDefinition(cwd);
	const baseWrite = createWriteToolDefinition(cwd);

	pi.registerTool({
		...baseEdit,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const outcome: WriteOutcome = {};
			const operations: EditOperations = {
				readFile: (p) => readFile(p),
				access: (p) => access(p),
				writeFile: makeWriter(toolCallId, signal, ctx, outcome),
			};
			const result = await createEditToolDefinition(cwd, { operations }).execute(toolCallId, params, signal, onUpdate, ctx);
			const note = getReviewNote(outcome);
			return note ? { ...result, content: [...result.content, { type: "text", text: note }] } : result;
		},
	});

	pi.registerTool({
		...baseWrite,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const outcome: WriteOutcome = {};
			const operations: WriteOperations = {
				// The writer creates directories after the user accepts, so a rejected new file leaves none behind.
				mkdir: async () => {},
				writeFile: makeWriter(toolCallId, signal, ctx, outcome),
			};
			const result = await createWriteToolDefinition(cwd, { operations }).execute(toolCallId, params, signal, onUpdate, ctx);
			const note = getReviewNote(outcome);
			return note ? { ...result, content: [...result.content, { type: "text", text: note }] } : result;
		},
	});

	pi.registerCommand("ide-diff", {
		description: "Review edits in the IDE diff viewer: on, off, or show status",
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "on" || arg === "off") {
				enabled = arg === "on";
			}
			const ide = findIde(ctx.cwd);
			const where = ide ? `${ide.ideName} on port ${ide.port}` : "no IDE found for this directory";
			ctx.ui.notify(`IDE diff review ${enabled ? "on" : "off"}: ${where}`, "info");
		},
	});
}
