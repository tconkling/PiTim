import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createEventBus, type ExtensionAPI, initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";

export const CTRL_O = "\x0f";
export const ENTER = "\r";
export const ESC = "\x1b";
export const SHIFT_TAB = "\x1b[Z";
const KEYBINDINGS: Record<string, string> = { "app.tools.expand": CTRL_O, "tui.select.confirm": ENTER, "tui.select.cancel": ESC };

/** pi with the given extensions loaded and a session started, and a user who can press keys in their prompts. */
export class MockPi {
	turnAborted = false;
	toolsExpanded = false;
	activeTools = ["read", "bash", "edit", "write"];
	readonly notifications: string[] = [];
	private readonly tools = new Map<string, any>();
	private readonly commands = new Map<string, any>();
	private readonly handlers = new Map<string, Function>();
	private readonly turn = new AbortController();
	private cycleMode!: (ctx: any) => void;
	private prompt: { handleInput(key: string): void; render(width: number): string[] } | undefined;
	private readonly ctx = {
		mode: "tui",
		hasUI: true,
		cwd: os.homedir(),
		signal: this.turn.signal,
		abort: () => {
			this.turnAborted = true;
			this.turn.abort();
		},
		ui: {
			setStatus() {},
			notify: (message: string) => this.notifications.push(message),
			theme: { appearance: "dark", fg: (_color: string, text: string) => text, style: (text: string) => text },
			getToolsExpanded: () => this.toolsExpanded,
			setToolsExpanded: (expanded: boolean) => (this.toolsExpanded = expanded),
			custom: (createPrompt: Function) =>
				new Promise((resolve) => {
					const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
					const keybindings = { matches: (key: string, id: string) => KEYBINDINGS[id] === key };
					const close = (answer: unknown) => {
						this.prompt = undefined;
						resolve(answer);
					};
					this.prompt = createPrompt({ requestRender() {} }, theme, keybindings, close);
				}),
		},
	};

	private readonly extensions: ((pi: ExtensionAPI) => void)[];

	constructor(extensions: ((pi: ExtensionAPI) => void)[]) {
		this.extensions = extensions;
		this.startSession();
	}

	/** Loads the extensions anew and starts a session with the tools that are active, as after `/reload` or a resume. */
	startSession(): void {
		const api = {
			registerTool: (tool: any) => this.tools.set(tool.name, tool),
			registerCommand: (name: string, command: any) => this.commands.set(name, command),
			registerShortcut: (_key: string, { handler }: any) => (this.cycleMode = handler),
			on: (event: string, handler: Function) => this.handlers.set(event, handler),
			getActiveTools: () => this.activeTools,
			setActiveTools: (names: string[]) => (this.activeTools = names),
			getAllTools: () => [{ name: "docs_search", annotations: { readOnlyHint: true } }, { name: "docs_update" }],
			events: createEventBus(),
		};
		this.extensions.forEach((extension) => extension(api as any));
		this.handlers.get("session_start")?.({}, this.ctx);
	}

	/** Runs a slash command. */
	runCommand(name: string, args: string): Promise<void> {
		return this.commands.get(name).handler(args, this.ctx);
	}

	/** Runs pi's `write` tool and returns the text the model gets back. */
	write(filePath: string, content: string, signal?: AbortSignal): Promise<string> {
		return this.run("write", { path: filePath, content }, signal);
	}

	/** Runs pi's `edit` tool and returns the text the model gets back. */
	edit(filePath: string, oldText: string, newText: string): Promise<string> {
		return this.run("edit", { path: filePath, edits: [{ oldText, newText }] });
	}

	/** Runs the `exit_plan` tool and returns the text the model gets back. */
	exitPlan(signal?: AbortSignal): Promise<string> {
		return this.run("exit_plan", { plan: "1. Do it" }, signal);
	}

	/** Presses shift+tab in the editor: manual, plan, auto, manual. */
	pressShiftTab(): void {
		this.cycleMode(this.ctx);
	}

	/** Returns whether pi may run a tool call. */
	async allows(toolName: string, input: object = {}): Promise<boolean> {
		return !(await this.handlers.get("tool_call")!({ toolName, input }, this.ctx))?.block;
	}

	/** Returns the prompt sections of a run started now, given those of the previous one. */
	startRun(sections: Record<string, string> = {}): Record<string, string> {
		this.handlers.get("before_agent_start")!({ systemPromptOptions: { sections } }, this.ctx);
		return sections;
	}

	/** Runs pi's `write` tool with its row in the transcript. `getRow` returns the row's lines as they are shown. */
	writeWithRow(filePath: string, content: string): { writing: Promise<void>; getRow(): string[] } {
		initTheme("dark");
		const args = { path: filePath, content };
		const tool = this.tools.get("write");
		const row = new ToolExecutionComponent("write", "call-1", args, {}, tool, { requestRender() {} } as any, path.dirname(filePath));
		row.setArgsComplete();
		const showUpdate = (update: any) => row.updateResult({ ...update, isError: false }, true);
		const writing = tool.execute("call-1", args, undefined, showUpdate, this.ctx).then(
			(result: any) => row.updateResult({ ...result, isError: false }),
			// Pi turns a tool's exception into a result without details.
			(e: Error) => row.updateResult({ content: [{ type: "text", text: e.message }], isError: true }),
		);
		const getRow = () => row.render(120).map((line) => stripVTControlCharacters(line).trim()).filter((line) => line !== "");
		return { writing, getRow };
	}

	/** Makes pi run without a terminal UI, as `pi -p` does. */
	removeTerminal(): void {
		this.ctx.mode = "print";
		this.ctx.hasUI = false;
	}

	/** Returns the question pi is asking, waiting for it if necessary. */
	async nextQuestion(): Promise<string> {
		await waitUntil("pi to ask a question", () => this.prompt !== undefined);
		return this.renderPrompt(200)[0];
	}

	/** Returns the lines of the open prompt in a terminal of the given width. */
	renderPrompt(width: number): string[] {
		return this.prompt!.render(width);
	}

	/** Presses the key of each character in turn. */
	type(text: string): void {
		for (const character of text) {
			this.press(character);
		}
	}

	press(key: string): void {
		this.prompt!.handleInput(key);
	}

	private async run(tool: string, params: object, signal?: AbortSignal): Promise<string> {
		const result = await this.tools.get(tool).execute("call-1", params, signal, undefined, this.ctx);
		return result.content.map((part: { text: string }) => part.text).join("\n");
	}
}

/** Waits until `condition` holds, or fails with the `event` that didn't happen. */
export async function waitUntil(event: string, condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!condition()) {
		assert.ok(Date.now() < deadline, `Timed out waiting for ${event}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
