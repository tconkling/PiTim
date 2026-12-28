import { type ExtensionAPI, type ExtensionContext, getMarkdownTheme, type ThemeAppearance } from "@earendil-works/pi-coding-agent";
import { type Color, Markdown, replaceControlCharacters, rgbColor } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { REVIEW_NEEDED_EVENT, type ReviewNeededEvent, SET_REVIEW_EVENT, type SetReviewEvent } from "./events.ts";
import { askInPi, CYCLE_KEY, type Question } from "./prompt.ts";
import { isReadOnlyCommand } from "./read-only-bash.ts";

const MODE_STATUS_KEY = "ide-diff-mode";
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

export default function (pi: ExtensionAPI) {
	let mode: Mode = "manual";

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

	pi.events.on(REVIEW_NEEDED_EVENT, (data) => {
		// An edit that was already running when the user switched to plan mode is reviewed too.
		(data as ReviewNeededEvent).isNeeded = mode !== "auto";
	});

	pi.events.on(SET_REVIEW_EVENT, (data) => {
		const event = data as SetReviewEvent;
		setMode(event.isOn ? "manual" : "auto", event.ctx);
		event.isHandled = true;
	});
}
