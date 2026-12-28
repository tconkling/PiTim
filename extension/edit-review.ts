import { access, readFile } from "node:fs/promises";
import path from "node:path";
import {
	createEditToolDefinition,
	createWriteToolDefinition,
	type EditOperations,
	type ExtensionAPI,
	type ExtensionContext,
	generateDiffString,
	renderDiff,
	type ToolDefinition,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, Text } from "@earendil-works/pi-tui";
import { type Choice, createChangeReviewer, getReviewNote, normalizeEol, readContents, type WriteOutcome } from "./change-review.ts";
import {
	type EditToolName,
	REVIEW_NEEDED_EVENT,
	REVIEW_RUNNING_EVENT,
	type ReviewNeededEvent,
	type ReviewRunningEvent,
	SET_REVIEW_EVENT,
	type SetReviewEvent,
} from "./events.ts";
import { findIde } from "./ide-client.ts";
import { askInPi, CYCLE_KEY, type Question } from "./prompt.ts";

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

/** Returns a diff for display from the file's contents to `proposed`, or undefined if the file is new, empty or unchanged. */
async function getReplacementDiff(filePath: string, proposed: string): Promise<string | undefined> {
	const [before, after] = [await readContents(filePath), proposed].map((text) => normalizeEol(text.replace(/^\uFEFF/, "")));
	return before === "" || before === after ? undefined : generateDiffString(before, after).diff;
}

/**
 * Returns the question whether to apply a change. `ideName` is the IDE that also shows the change, if any. `hasModes` is
 * whether the modes extension is running.
 */
function getEditQuestion(fileName: string, ideName: string | undefined, hasModes: boolean): Question<Choice> {
	return {
		title: `Apply this change to ${fileName}?${ideName === undefined ? "" : ` (also open in ${ideName})`}`,
		answers: [
			{ answer: "yes", label: "Yes" },
			{ answer: "always", label: `Yes, and ${hasModes ? "switch to auto mode" : "turn off review for this session"} (${CYCLE_KEY})` },
			{ answer: "no", label: "No, and tell pi what to do differently (esc)" },
		],
		hint: ideName === undefined ? "1-3 or ↑↓ enter to answer" : "1-3 or ↑↓ enter to answer here, or accept/reject in the IDE",
		getCycleKeyAnswer: () => "always",
		cancelAnswer: "no",
	};
}

export default function (pi: ExtensionAPI) {
	// Used only while the modes extension isn't running.
	let isReviewOn = true;

	/** Returns the modes extension's answer whether a change needs review, or undefined if that extension isn't running. */
	function askModesExtension(toolName: EditToolName, filePath: string): boolean | undefined {
		const event: ReviewNeededEvent = { toolName, filePath };
		pi.events.emit(REVIEW_NEEDED_EVENT, event);
		return event.isNeeded;
	}

	const isReviewNeeded = (toolName: EditToolName, filePath: string) => askModesExtension(toolName, filePath) ?? isReviewOn;

	/** Turns review on or off. Returns whether the modes extension did it by switching the mode. */
	function setReview(isOn: boolean, ctx: ExtensionContext): boolean {
		const event: SetReviewEvent = { isOn, ctx, isHandled: false };
		pi.events.emit(SET_REVIEW_EVENT, event);
		if (!event.isHandled) {
			isReviewOn = isOn;
		}
		return event.isHandled;
	}

	pi.events.on(REVIEW_RUNNING_EVENT, (data) => {
		(data as ReviewRunningEvent).isRunning = true;
	});

	const { runInOrder, makeWriter } = createChangeReviewer({
		isReviewNeeded,
		turnOffReview(ctx) {
			const message = setReview(false, ctx)
				? `Auto mode: edits are applied without review. ${CYCLE_KEY} changes the mode.`
				: "Edits are applied without review for the rest of this session. /ide-diff on turns review back on.";
			ctx.ui.notify(message, "info");
		},
		askUser: (ctx, toolName, filePath, ideName, dismiss) =>
			askInPi(ctx, getEditQuestion(path.basename(filePath), ideName, askModesExtension(toolName, filePath) !== undefined), dismiss),
	});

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
					writeFile: makeWriter("edit", toolCallId, signal, ctx, outcome, previousCall),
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
				const reviewAndWrite = makeWriter("write", toolCallId, signal, ctx, outcome, previousCall);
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

	pi.registerCommand("ide-diff", {
		description: "Review edits in the IDE diff viewer: on, off, or show status",
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "on" || arg === "off") {
				setReview(arg === "on", ctx);
			}
			const ide = findIde(ctx.cwd);
			const where = ide ? `${ide.ideName} on port ${ide.port}` : "no IDE found for this directory";
			ctx.ui.notify(`Review of edits is ${isReviewNeeded("edit", ctx.cwd) ? "on" : "off"}. IDE: ${where}`, "info");
		},
	});
}
