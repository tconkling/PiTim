import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	createEditToolDefinition,
	createWriteToolDefinition,
	type EditOperations,
	type ExtensionAPI,
	type ExtensionContext,
	generateDiffString,
	getMarkdownTheme,
	renderDiff,
	type ThemeAppearance,
	type ToolDefinition,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { createTwoFilesPatch, diffLines } from "diff";
import { type Color, type Component, Container, type Focusable, Input, Markdown, matchesKey, replaceControlCharacters, rgbColor, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { findIde, type IdeReview, openReview, type ReviewVerdict } from "./ide-client.ts";
import { isReadOnlyCommand } from "./read-only-bash.ts";

const STATUS_KEY = "ide-diff";
const MODE_STATUS_KEY = "ide-diff-mode";
const CYCLE_KEY = "shift+tab";
const EXIT_PLAN_TOOL = "exit_plan";

/** auto applies edits without review, manual reviews each one in the IDE, plan is read-only. */
type Mode = "auto" | "manual" | "plan";

// In the order that shift+tab cycles through them.
const MODES: Mode[] = ["auto", "manual", "plan"];

const MODE_LABELS: Record<Mode, string> = {
	auto: "⏵⏵ auto: edits apply without review",
	manual: "◆ manual: review edits in the IDE",
	plan: "⏸ plan: read-only",
};

// pi's themes have no color for plan mode. The key is the appearance of the theme.
const PLAN_COLORS: Record<ThemeAppearance, Color> = { dark: rgbColor(72, 150, 140), light: rgbColor(0, 102, 102) };

/** What the system prompt says about the current mode. Manual mode is the default and needs no note. */
const MODE_PROMPTS: Partial<Record<Mode, string>> = {
	auto: "Auto mode is on: edits apply without the user's review.",
	plan: `Plan mode is active: the user wants a plan, not changes.
- Explore with read-only tools and commands. The edit and write tools are blocked, and anything not known to be read-only needs the user's approval.
- Don't work around this, for example by writing files through bash.
- Ask about unclear requirements first. When the plan is complete, call ${EXIT_PLAN_TOOL} with it. The user approves the plan there, so don't ask for approval in chat.
- If the user only wants an answer or research, reply in chat without calling ${EXIT_PLAN_TOOL}.`,
};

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

/** What a `write` that replaces a file's contents adds to its result. */
interface WriteDetails {
	// For display only, in the format `renderDiff` takes.
	diff: string;
}

/** Shared by the renderers of one `write` call. */
interface WriteRenderState {
	diff?: string;
	callComponent?: Component;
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

/** Returns a diff for display from the file's contents to `proposed`, or undefined if the file is new, empty or unchanged. */
async function getReplacementDiff(filePath: string, proposed: string): Promise<string | undefined> {
	const [before, after] = [await readContents(filePath), proposed].map((text) => normalizeEol(text.replace(/^\uFEFF/, "")));
	return before === "" || before === after ? undefined : generateDiffString(before, after).diff;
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

/** A question with a list of answers, optionally followed by a text field. */
interface Question<T> {
	title: string;
	// Shown under the title, wrapped to the width of the terminal.
	detail?: string;
	answers: { answer: T; label: string }[];
	hint: string;
	textField?: { placeholder: string; hint: string; getAnswer(text: string): T };
	// Returns the answer `CYCLE_KEY` picks. `text` is what the text field holds, or an empty string. The key does nothing
	// in a question without this.
	getCycleKeyAnswer?(text: string): T;
	// Picked by esc.
	cancelAnswer: T;
}

/** Returns the question whether to apply a change. `ideName` is the IDE that also shows the change, if any. */
function getEditQuestion(fileName: string, ideName: string | undefined): Question<Choice> {
	return {
		title: `Apply this change to ${fileName}?${ideName === undefined ? "" : ` (also open in ${ideName})`}`,
		answers: [
			{ answer: "yes", label: "Yes" },
			{ answer: "always", label: "Yes, and switch to auto mode (shift+tab)" },
			{ answer: "no", label: "No, and tell pi what to do differently (esc)" },
		],
		hint: ideName === undefined ? "1-3 or ↑↓ enter to answer" : "1-3 or ↑↓ enter to answer here, or accept/reject in the IDE",
		getCycleKeyAnswer: () => "always",
		cancelAnswer: "no",
	};
}

interface PlanAnswer {
	// The mode to continue in. "plan" means the plan isn't approved.
	mode: Mode;
	// What the user typed about the plan.
	feedback?: string;
}

/** Asks whether to carry out a plan. */
const PLAN_QUESTION: Question<PlanAnswer> = {
	title: "Ready to code?",
	detail: "Would you like to proceed?",
	answers: [
		{ answer: { mode: "auto" }, label: "Yes, and auto-accept edits (shift+tab)" },
		{ answer: { mode: "manual" }, label: "Yes, manually approve edits" },
	],
	hint: "1-3 or ↑↓ enter to answer, esc to keep planning",
	textField: {
		placeholder: "Tell pi what to change",
		hint: "enter to send, shift+tab to approve with this feedback, esc to keep planning",
		getAnswer: (text) => ({ mode: "plan", feedback: text }),
	},
	getCycleKeyAnswer: (text) => (text === "" ? { mode: "auto" } : { mode: "auto", feedback: text }),
	cancelAnswer: { mode: "plan" },
};

/** Returns the question whether plan mode may run a call that isn't known to be read-only. `call` is shown in full. */
function getPlanModeCallQuestion(call: string): Question<"yes" | "no"> {
	return {
		title: "Plan mode: allow this call? It may not be read-only.",
		// Terminal control characters could hide part of the call.
		detail: call.split("\n").map(replaceControlCharacters).join("\n"),
		answers: [
			{ answer: "yes", label: "Yes" },
			{ answer: "no", label: "No, and tell pi what to do differently (esc)" },
		],
		hint: "1-2 or ↑↓ enter to answer",
		cancelAnswer: "no",
	};
}

/**
 * Asks a question in pi's editor slot: digits pick an answer or move to the text field, arrows and enter select one.
 * Resolves undefined when `dismiss` fires.
 */
function askInPi<T>(ctx: ExtensionContext, question: Question<T>, dismiss: AbortSignal): Promise<T | undefined> {
	if (ctx.mode !== "tui" || dismiss.aborted) {
		return new Promise(() => {}); // only the IDE can answer
	}
	const { title, detail, answers, hint, textField } = question;
	const rowCount = answers.length + (textField === undefined ? 0 : 1);
	return ctx.ui.custom<T | undefined>(
		(tui, theme, keybindings, done) => {
			let selected = 0;
			const input = new Input({
				prompt: `> ${rowCount}. `,
				placeholder: textField?.placeholder,
				placeholderStyle: (text) => theme.fg("dim", text),
			});
			const getText = () => input.getValue().trim();
			// The text field is the row after the last answer.
			const isTextFieldSelected = () => selected === answers.length;
			dismiss.addEventListener("abort", () => done(undefined), { once: true });
			const prompt: Component & Focusable = {
				// Set by pi's TUI.
				focused: false,
				render(width: number): string[] {
					// The cursor is drawn only while the text field is selected.
					input.focused = this.focused && isTextFieldSelected();
					const textFieldLines: string[] = [];
					if (textField !== undefined) {
						const unselectedLine = `  ${rowCount}. ${getText() === "" ? textField.placeholder : getText()}`;
						textFieldLines.push(...(isTextFieldSelected() ? input.render(width) : [unselectedLine]));
					}
					const lines = [
						theme.fg("accent", theme.bold(title)),
						...(detail === undefined ? [] : wrapTextWithAnsi(detail, width)),
						"",
						...answers.map(({ label }, i) =>
							i === selected ? theme.fg("accent", `> ${i + 1}. ${label}`) : `  ${i + 1}. ${label}`,
						),
						...textFieldLines,
						"",
						theme.fg("dim", textField !== undefined && isTextFieldSelected() ? textField.hint : hint),
					];
					return lines.map((line) => truncateToWidth(line, width));
				},
				handleInput(data: string): void {
					// In the text field, digits, j and k are text.
					const isTyping = isTextFieldSelected();
					const digit = isTyping ? 0 : Number(data);
					if (matchesKey(data, CYCLE_KEY)) {
						if (question.getCycleKeyAnswer !== undefined) {
							done(question.getCycleKeyAnswer(getText()));
						}
					} else if (digit >= 1 && digit <= answers.length) {
						done(answers[digit - 1].answer);
					} else if (digit === rowCount) {
						selected = answers.length;
						tui.requestRender();
					} else if (keybindings.matches(data, "app.tools.expand")) {
						// The editor handles this key, but the prompt has replaced it.
						ctx.ui.setToolsExpanded(!ctx.ui.getToolsExpanded());
					} else if (keybindings.matches(data, "tui.select.up") || (!isTyping && data === "k")) {
						selected = (selected + rowCount - 1) % rowCount;
						tui.requestRender();
					} else if (keybindings.matches(data, "tui.select.down") || (!isTyping && data === "j")) {
						selected = (selected + 1) % rowCount;
						tui.requestRender();
					} else if (keybindings.matches(data, "tui.select.confirm")) {
						if (textField === undefined || !isTyping) {
							done(answers[selected].answer);
						} else if (getText() !== "") {
							done(textField.getAnswer(getText()));
						}
					} else if (keybindings.matches(data, "tui.select.cancel")) {
						done(question.cancelAnswer);
					} else if (isTyping) {
						input.handleInput(data);
						tui.requestRender();
					}
				},
				invalidate() {},
			};
			return prompt;
		},
		{ blocked: { kind: "permission", message: title } },
	);
}

export default function (pi: ExtensionAPI) {
	let mode: Mode = "manual";
	// Accepts each diff that is waiting for the user, as if they had answered "yes" in its prompt.
	const acceptOpenDiffs = new Set<() => void>();
	// Settles when the latest `edit` or `write` call finishes.
	let lastCall: Promise<void> = Promise.resolve();

	function setMode(next: Mode, ctx: ExtensionContext): void {
		mode = next;
		const otherTools = pi.getActiveTools().filter((name) => name !== EXIT_PLAN_TOOL);
		pi.setActiveTools(mode === "plan" ? [...otherTools, EXIT_PLAN_TOOL] : otherTools);
		const { theme } = ctx.ui;
		const colors = { auto: "warning", manual: "muted", plan: PLAN_COLORS[theme.appearance] } as const;
		const label = theme.style(MODE_LABELS[mode], { fg: colors[mode] });
		ctx.ui.setStatus(MODE_STATUS_KEY, `${label}${theme.fg("dim", ` (${CYCLE_KEY})`)}`);
	}

	const plainWrite = async (filePath: string, content: string) => {
		await mkdir(path.dirname(filePath), { recursive: true });
		await writeFile(filePath, content, "utf-8");
	};

	/** Switches to auto mode for "always". Stops the turn and throws for "no", so the user can say what to do instead. */
	function applyChoice(choice: Choice, ctx: ExtensionContext): void {
		if (choice === "always") {
			setMode("auto", ctx);
			acceptOpenDiffs.forEach((accept) => accept());
			ctx.ui.notify(`Auto mode: edits are applied without review. ${CYCLE_KEY} changes the mode.`, "info");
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
	async function reviewInPi(filePath: string, signal: AbortSignal | undefined, ctx: ExtensionContext, previousCall: Promise<void>): Promise<void> {
		const dismiss = new AbortController();
		const dismissPrompt = () => dismiss.abort();
		try {
			await previousCall;
			if (signal?.aborted) {
				throw new Error("Operation aborted");
			}
			// The answer to an earlier change may have switched to auto mode.
			if (mode !== "auto") {
				signal?.addEventListener("abort", dismissPrompt, { once: true });
				acceptOpenDiffs.add(dismissPrompt);
				const choice = await askInPi(ctx, getEditQuestion(path.basename(filePath), undefined), dismiss.signal);
				if (signal?.aborted) {
					throw new Error("Operation aborted");
				}
				// Without an abort, only a switch to auto mode dismisses the prompt, and that accepts the change.
				applyChoice(choice ?? "yes", ctx);
			}
		} finally {
			signal?.removeEventListener("abort", dismissPrompt);
			acceptOpenDiffs.delete(dismissPrompt);
		}
	}

	function makeWriter(
		toolCallId: string,
		signal: AbortSignal | undefined,
		ctx: ExtensionContext,
		outcome: WriteOutcome,
		previousCall: Promise<void>,
	) {
		return async (filePath: string, content: string) => {
			outcome.filePath = filePath;
			outcome.proposed = content;
			const needsReview = mode !== "auto";
			const ide = needsReview ? findIde(filePath) : undefined;
			// Without an IDE or a terminal UI, nobody can answer.
			if (!needsReview || (!ide && ctx.mode !== "tui")) {
				await plainWrite(filePath, content);
				return;
			}
			const base = await readContents(filePath);
			if (!ide) {
				await reviewInPi(filePath, signal, ctx, previousCall);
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
					await reviewInPi(filePath, signal, ctx, previousCall);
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
				const acceptedForSession = new Promise<Choice>((resolve) => (acceptDiff = () => resolve("yes")));
				acceptOpenDiffs.add(acceptDiff);
				if (mode === "auto") {
					acceptDiff(); // the user switched to auto while this diff was opening
				}
				signal?.addEventListener("abort", onAbort, { once: true });
				let verdict: ReviewVerdict;
				try {
					const asked = askInPi(ctx, getEditQuestion(path.basename(filePath), ide.ideName), dismiss.signal);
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
			const result = await runInOrder((previousCall) => {
				const operations: EditOperations = {
					readFile: (p) => readFile(p),
					access: (p) => access(p),
					writeFile: makeWriter(toolCallId, signal, ctx, outcome, previousCall),
				};
				return createEditToolDefinition(cwd, { operations }).execute(toolCallId, params, signal, onUpdate, ctx);
			});
			const note = getReviewNote(outcome);
			return note ? { ...result, content: [...result.content, { type: "text", text: note }] } : result;
		},
	});

	const renderWriteCall: NonNullable<ToolDefinition<typeof baseWrite.parameters, WriteDetails | undefined, WriteRenderState>["renderCall"]> = (
		args,
		theme,
		context,
	) => {
		// The diff replaces the preview of the new contents. Empty contents leave only the title.
		const shownArgs = context.state.diff === undefined ? args : { ...args, content: "" };
		context.state.callComponent = baseWrite.renderCall!(shownArgs, theme, context);
		return context.state.callComponent;
	};

	pi.registerTool<typeof baseWrite.parameters, WriteDetails | undefined, WriteRenderState>({
		...baseWrite,
		renderCall: renderWriteCall,
		renderResult(result, options, theme, context) {
			// A failed call's result has no details, so the diff comes from the update sent before the review.
			const diff = result.details?.diff ?? context.state.diff;
			const baseResult = { ...result, details: undefined };
			if (diff === undefined) {
				return baseWrite.renderResult!(baseResult, options, theme, context);
			}
			if (context.state.diff === undefined) {
				// Pi has already rendered the call with its preview, so it's rendered again without one.
				context.state.diff = diff;
				renderWriteCall(context.args, theme, { ...context, lastComponent: context.state.callComponent });
			}
			const component = new Container();
			component.addChild(new Text(`\n${renderDiff(diff)}`, 0, 0));
			component.addChild(baseWrite.renderResult!(baseResult, options, theme, { ...context, lastComponent: undefined }));
			return component;
		},
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const outcome: WriteOutcome = {};
			let details: WriteDetails | undefined;
			const result = await runInOrder((previousCall) => {
				const reviewAndWrite = makeWriter(toolCallId, signal, ctx, outcome, previousCall);
				const operations: WriteOperations = {
					// The writer creates directories after the user accepts, so a rejected new file leaves none behind.
					mkdir: async () => {},
					writeFile: async (filePath, content) => {
						const diff = await getReplacementDiff(filePath, content);
						if (diff !== undefined) {
							details = { diff };
							onUpdate?.({ content: [], details });
						}
						await reviewAndWrite(filePath, content);
					},
				};
				return createWriteToolDefinition(cwd, { operations }).execute(toolCallId, params, signal, undefined, ctx);
			});
			const note = getReviewNote(outcome);
			const content = note ? [...result.content, { type: "text" as const, text: note }] : result.content;
			return { ...result, content, details };
		},
	});

	pi.registerTool({
		name: EXIT_PLAN_TOOL,
		label: "plan",
		description: "Show the user your finished plan and ask them to approve it. Plan mode ends if they do.",
		parameters: Type.Object({ plan: Type.String({ description: "The whole plan, in Markdown" }) }),
		defaultActive: false,
		exposure: "model-only",
		renderCall(args, _theme, _context) {
			// The plan is missing until the first part of it has streamed in.
			return new Markdown(args.plan ?? "", 0, 0, getMarkdownTheme());
		},
		async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
			// The user can press `CYCLE_KEY` while the model is writing the plan.
			if (mode !== "plan") {
				throw new Error("The user left plan mode before seeing the approval prompt. Ask them whether to carry out this plan.");
			}
			const dismiss = signal ?? new AbortController().signal;
			const answer = await askInPi(ctx, PLAN_QUESTION, dismiss);
			if (answer === undefined) {
				throw new Error("Operation aborted");
			}
			const { feedback } = answer;
			let reply: string;
			if (answer.mode === "plan") {
				if (feedback === undefined) {
					ctx.abort();
					throw new Error("The user wants to keep planning and will tell you what to change. Plan mode is still active.");
				}
				reply = `The user wants changes to the plan. Plan mode is still active. Revise the plan and call ${EXIT_PLAN_TOOL} again. Their feedback:\n${feedback}`;
			} else {
				setMode(answer.mode, ctx);
				// The system prompt describes the old mode until the user's next message.
				const modeNote = MODE_PROMPTS[answer.mode] ?? "Manual mode is on: the user reviews each edit.";
				const task = feedback === undefined ? "Carry out the plan." : `Carry out the plan with this feedback:\n${feedback}`;
				reply = `The user approved the plan. Plan mode is off. ${modeNote} ${task}`;
			}
			return { content: [{ type: "text", text: reply }], details: undefined };
		},
	});

	pi.registerShortcut(CYCLE_KEY, {
		description: "Cycle auto, manual and plan mode",
		handler: (ctx) => setMode(MODES[(MODES.indexOf(mode) + 1) % MODES.length], ctx),
	});

	pi.on("session_start", (_event, ctx) => setMode(mode, ctx));

	// Pi sends the model only the difference when this section appears or disappears.
	pi.on("before_agent_start", (event) => {
		const prompt = MODE_PROMPTS[mode];
		if (prompt !== undefined) {
			(event.systemPromptOptions.sections ??= {}).edit_mode = prompt;
		} else {
			delete event.systemPromptOptions.sections?.edit_mode;
		}
	});

	// Checked per call, so that switching to plan mode also stops a running turn from making changes.
	pi.on("tool_call", async (event, ctx) => {
		if (mode !== "plan") {
			return;
		}
		const { toolName } = event;
		if (toolName === "edit" || toolName === "write") {
			return { block: true, reason: "Plan mode is active, so files can't be changed. Put the change in your plan instead." };
		}
		// Codemode scripts change things only through other tools, and each of those calls comes through here.
		if (["read", "grep", "find", "ls", "codemode", EXIT_PLAN_TOOL].includes(toolName)) {
			return;
		}
		if (toolName === "bash" && isReadOnlyCommand(String(event.input.command))) {
			return;
		}
		if (pi.getAllTools().find((tool) => tool.name === toolName)?.annotations?.readOnlyHint) {
			return;
		}
		const call = toolName === "bash" ? String(event.input.command) : `${toolName} ${JSON.stringify(event.input)}`;
		const dismiss = ctx.signal ?? new AbortController().signal;
		// Rejecting one call aborts the turn while the calls proposed with it still come through here.
		const answer = dismiss.aborted ? undefined : await askInPi(ctx, getPlanModeCallQuestion(call), dismiss);
		if (answer === undefined) {
			return { block: true, reason: "Operation aborted" };
		}
		if (answer === "no") {
			ctx.abort();
			return { block: true, reason: "The user rejected this call and will tell you what to do differently. Plan mode is still active." };
		}
	});

	pi.registerCommand("ide-diff", {
		description: "Review edits in the IDE diff viewer: on (manual mode), off (auto mode), or show status",
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "on" || arg === "off") {
				setMode(arg === "on" ? "manual" : "auto", ctx);
			}
			const ide = findIde(ctx.cwd);
			const where = ide ? `${ide.ideName} on port ${ide.port}` : "no IDE found for this directory";
			ctx.ui.notify(`${MODE_LABELS[mode]}. IDE: ${where}`, "info");
		},
	});
}
