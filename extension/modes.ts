import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	getMarkdownTheme,
	type ThemeAppearance,
} from "@earendil-works/pi-coding-agent";
import { type Color, Markdown, replaceControlCharacters, rgbColor } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	REVIEW_NEEDED_EVENT,
	REVIEW_RUNNING_EVENT,
	type ReviewNeededEvent,
	type ReviewRunningEvent,
	SET_REVIEW_EVENT,
	type SetReviewEvent,
} from "./events.ts";
import {
	type AskCause,
	decide,
	type Decision,
	EXIT_PLAN_TOOL,
	getRulesToSave,
	isEdit,
	type Mode,
	type ToolCall,
} from "./permissions.ts";
import { askInPi, CYCLE_KEY, type Question } from "./prompt.ts";
import { RuleFiles, type RuleScope } from "./rule-files.ts";

const MODE_STATUS_KEY = "ide-diff-mode";

// In the order that shift+tab cycles through them.
const MODES: Mode[] = ["auto", "manual", "plan"];

const MODE_LABELS: Record<Mode, string> = {
	auto: "⏵⏵ auto: edits apply without review",
	manual: "◆ manual: edits and commands ask first",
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

/** The titles of the question whether a call may run, if the mode isn't the reason for it. */
const CALL_TITLES: Record<Exclude<AskCause, "mode">, string> = {
	rule: "Allow this call? One of your permission rules asks about it.",
	"protected-file": "Allow this edit? The file controls what pi may do.",
	"unknown-command": "Allow this command? It can't be checked against your deny and ask rules.",
};

/** Returns the title of the question whether a call may run. */
function getCallTitle(cause: AskCause, mode: Mode): string {
	if (cause !== "mode") {
		return CALL_TITLES[cause];
	}
	return mode === "plan" ? "Plan mode: allow this call? It may not be read-only." : "Allow this call?";
}

/**
 * Returns the question whether a call may run. `call` is shown in full. A `RuleScope` as the answer means yes, and saves
 * `rulesToSave` there. Without rules, neither is offered. Without `repositoryName`, only "general" is.
 */
function getCallQuestion(
	title: string,
	call: string,
	rulesToSave: string[] | undefined,
	repositoryName: string | undefined,
): Question<"yes" | "no" | RuleScope> {
	const answers: Question<"yes" | "no" | RuleScope>["answers"] = [{ answer: "yes", label: "Yes" }];
	const rules = rulesToSave?.join(" and ");
	if (rules !== undefined && repositoryName !== undefined) {
		answers.push({ answer: "repository", label: `Yes, and don't ask again in ${replaceControlCharacters(repositoryName)} for ${rules}` });
	}
	answers.push({ answer: "no", label: "No, and tell pi what to do differently (esc)" });
	if (rules !== undefined) {
		// The last answer, because it allows the most.
		answers.push({ answer: "general", label: `Yes, and don't ask again in any repo for ${rules}` });
	}
	return {
		title,
		// Terminal control characters could hide part of the call.
		detail: call.split("\n").map(replaceControlCharacters).join("\n"),
		answers,
		hint: `1-${answers.length} or ↑↓ enter to answer`,
		cancelAnswer: "no",
	};
}

export default function (pi: ExtensionAPI) {
	let mode: Mode = "manual";
	// These are set when the session starts.
	let cwd: string;
	let ruleFiles: RuleFiles;
	// The files and directories that edits need the user's answer for in every mode.
	let protectedPaths: string[];
	let shownWarnings = "";

	function decideCall(call: ToolCall): Decision {
		return decide(call, { mode, rules: ruleFiles.load().rules, cwd, protectedPaths });
	}

	/** Shows the problems in the rule files, once until they change. */
	function showWarnings(ctx: ExtensionContext): void {
		const warnings = ruleFiles.load().warnings.join("\n");
		if (warnings !== shownWarnings) {
			shownWarnings = warnings;
			if (warnings !== "") {
				if (ctx.hasUI) {
					ctx.ui.notify(warnings, "warning");
				} else {
					// Notifications do nothing here, and the standard output is for pi's answer.
					console.error(warnings);
				}
			}
		}
	}

	/** Saves allow rules. If that fails, tells the user, because the next such call asks again. */
	function saveRules(rules: string[], scope: RuleScope, ctx: ExtensionContext): void {
		try {
			ruleFiles.saveAllowRules(rules, scope);
		} catch (e) {
			ctx.ui.notify(`${rules.join(" and ")} couldn't be saved: ${(e as Error).message}`, "error");
		}
	}

	function isEditReviewRunning(): boolean {
		const event: ReviewRunningEvent = { isRunning: false };
		pi.events.emit(REVIEW_RUNNING_EVENT, event);
		return event.isRunning;
	}

	function setMode(next: Mode, ctx: ExtensionContext): void {
		mode = next;
		const otherTools = pi.getActiveTools().filter((name) => name !== EXIT_PLAN_TOOL);
		pi.setActiveTools(mode === "plan" ? [...otherTools, EXIT_PLAN_TOOL] : otherTools);
		const { theme } = ctx.ui;
		const colors = { auto: "warning", manual: "muted", plan: PLAN_COLORS[theme.appearance] } as const;
		const label = theme.style(MODE_LABELS[mode], { fg: colors[mode] });
		ctx.ui.setStatus(MODE_STATUS_KEY, `${label}${theme.fg("dim", ` (${CYCLE_KEY})`)}`);
	}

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

	pi.on("session_start", (_event, ctx) => {
		cwd = ctx.cwd;
		ruleFiles = new RuleFiles(cwd);
		protectedPaths = [
			...ruleFiles.paths,
			path.join(getAgentDir(), "settings.json"),
			path.join(cwd, CONFIG_DIR_NAME, "settings.json"),
			// This extension's own code.
			path.dirname(fileURLToPath(import.meta.url)),
		];
		// Pi restores the tools of a session that ended in plan mode. Deactivating one of them would also drop the MCP tools
		// that wait for their server to connect.
		setMode(pi.getActiveTools().includes(EXIT_PLAN_TOOL) ? "plan" : mode, ctx);
		showWarnings(ctx);
	});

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
		showWarnings(ctx);
		const { toolName } = event;
		const input = event.input as Record<string, unknown>;
		const hasReadOnlyHint = pi.getAllTools().find((tool) => tool.name === toolName)?.annotations?.readOnlyHint === true;
		const toolCall: ToolCall = { toolName, input, hasReadOnlyHint };
		const decision = decideCall(toolCall);
		if (decision.kind === "allow") {
			return;
		}
		if (decision.kind === "deny") {
			return { block: true, reason: decision.reason };
		}
		if (ctx.mode !== "tui") {
			// Nobody can answer. Manual mode is the default, so its questions don't stop a run without a terminal UI.
			const isBlocked = decision.cause !== "mode" || mode === "plan";
			return isBlocked ? { block: true, reason: "This call needs the user's approval, and pi has no terminal UI to ask in." } : undefined;
		}
		if (isEdit(event) && isEditReviewRunning()) {
			// Edit review shows the diff and asks.
			return;
		}
		const call = toolName === "bash" ? String(input.command) : `${toolName} ${JSON.stringify(input)}`;
		// Allow rules count only for questions that manual mode itself asks.
		const canSave = mode === "manual" && decision.cause === "mode";
		const rulesToSave = canSave ? getRulesToSave(toolCall, ruleFiles.load().rules) : undefined;
		const question = getCallQuestion(getCallTitle(decision.cause, mode), call, rulesToSave, ruleFiles.getSavableRepositoryName());
		const dismiss = ctx.signal ?? new AbortController().signal;
		// Rejecting one call aborts the turn while the calls proposed with it still come through here.
		const answer = dismiss.aborted ? undefined : await askInPi(ctx, question, dismiss);
		if (answer === undefined) {
			return { block: true, reason: "Operation aborted" };
		}
		if ((answer === "repository" || answer === "general") && rulesToSave !== undefined) {
			saveRules(rulesToSave, answer, ctx);
		}
		if (answer === "no") {
			ctx.abort();
			const planNote = mode === "plan" ? " Plan mode is still active." : "";
			return { block: true, reason: `The user rejected this call and will tell you what to do differently.${planNote}` };
		}
	});

	pi.events.on(REVIEW_NEEDED_EVENT, (data) => {
		const event = data as ReviewNeededEvent;
		const { toolName, filePath } = event;
		// Plan mode denies edits, but one that was already running when the user switched to it is reviewed.
		event.isNeeded = decideCall({ toolName, input: { path: filePath }, hasReadOnlyHint: false }).kind !== "allow";
	});

	pi.events.on(SET_REVIEW_EVENT, (data) => {
		const event = data as SetReviewEvent;
		setMode(event.isOn ? "manual" : "auto", event.ctx);
		event.isHandled = true;
	});
}
