import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { createEventBus, type ExtensionAPI, initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { MockIde } from "./mock-ide.ts";
import { isReadOnlyCommand } from "./read-only-bash.ts";

// The extension resolves its lock directory from the home directory when it's imported.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-diff-test-"));
process.env.HOME = home;
delete process.env.PI_IDE_PORT;
const { default: editReview } = await import("./edit-review.ts");
const { default: modes } = await import("./modes.ts");

const LOCK_DIR = path.join(home, ".pi", "ide");
const YES = "1";
const YES_FOR_SESSION = "2";
const NO = "3";
const CTRL_O = "\x0f";
const ENTER = "\r";
const ESC = "\x1b";
const SHIFT_TAB = "\x1b[Z";
const KEYBINDINGS: Record<string, string> = { "app.tools.expand": CTRL_O, "tui.select.confirm": ENTER, "tui.select.cancel": ESC };

let project: string;
let ide: MockIde;
let pi: MockPi;

beforeEach(async () => {
	project = fs.mkdtempSync(path.join(home, "project-"));
	ide = await MockIde.start(LOCK_DIR, project);
	pi = new MockPi([editReview, modes]);
});
afterEach(() => ide.stop());
after(() => fs.rmSync(home, { recursive: true, force: true }));

/** pi with the given extensions loaded, and a user who can press keys in their prompts. */
class MockPi {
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
		cwd: home,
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

	constructor(extensions: ((pi: ExtensionAPI) => void)[]) {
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
		extensions.forEach((extension) => extension(api as any));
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

function createFile(name: string, contents: string): string {
	const filePath = path.join(project, name);
	fs.writeFileSync(filePath, contents);
	return filePath;
}

/** Edits made in the IDE reach the disk in the file's own encoding, and the model is told about them. */
test("accepting an edited diff keeps the BOM and CRLF line breaks and reports the edits", async () => {
	const file = createFile("A.cs", "\uFEFFclass A\r\n{\r\n}\r\n");

	const editing = pi.edit(file, "class A", "class B");
	const diff = await ide.nextDiff();
	assert.equal(diff.contents, "class B\n{\n}\n");
	diff.contents = "class C\n{\n}\n";
	diff.accept();

	const result = await editing;
	assert.equal(fs.readFileSync(file, "utf8"), "\uFEFFclass C\r\n{\r\n}\r\n");
	assert.ok(result.endsWith("@@ -1,3 +1,3 @@\n-class B\n+class C\n {\n }\n"), result);
});

/** Lines the user leaves alone or rewords keep their line break. An added line gets the line break of the line before it. */
test("accepting an edited diff keeps each line's own line break", async () => {
	const file = createFile("mixed.txt", "a\r\nb\nc\r\nd\n");

	const editing = pi.edit(file, "a", "A");
	const diff = await ide.nextDiff();
	diff.contents = "A\nreworded\nc\nadded\nd\n";
	diff.accept();

	await editing;
	assert.equal(fs.readFileSync(file, "utf8"), "A\r\nreworded\nc\r\nadded\r\nd\n");
});

/** The IDE turns a bare CR into LF. That isn't an edit by the user, so the proposal is written unchanged. */
test("accepting an unedited diff keeps bare CR line breaks and reports no edits", async () => {
	const file = createFile("cr.txt", "x\ry\r\nz\r\n");

	const writing = pi.write(file, "x\ry\r\nnew\r\n");
	(await ide.nextDiff()).accept();

	const result = await writing;
	assert.equal(fs.readFileSync(file, "utf8"), "x\ry\r\nnew\r\n");
	assert.ok(!result.includes("The user edited your change"), result);
});

/** An accepted change and a change saved to other lines of the file during the review both reach the disk. */
test("accepting an edited diff keeps changes saved to other lines during the review", async () => {
	const file = createFile("a.txt", "one\ntwo\nthree\n");

	const editing = pi.edit(file, "one", "ONE");
	const diff = await ide.nextDiff();
	diff.contents = "uno\ntwo\nthree\n";
	fs.writeFileSync(file, "one\ntwo\nthree!\n");
	diff.accept();

	const result = await editing;
	assert.equal(fs.readFileSync(file, "utf8"), "uno\ntwo\nthree!\n");
	assert.ok(
		result.endsWith(
			"@@ -1,3 +1,3 @@\n-ONE\n+uno\n two\n three\n\n" +
				"a.txt also changed on disk during the review. Those changes were kept, and the accepted change was applied to them. Read the file again before you edit it.",
		),
		result,
	);
});

/** When the accepted change and a change saved during the review touch the same lines, the model gets the accepted one back. */
test("accepting a diff fails with the accepted change when the same lines changed on disk", async () => {
	const file = createFile("a.txt", "old\n");

	const editing = pi.edit(file, "old", "proposed");
	const diff = await ide.nextDiff();
	diff.contents = "edited\n";
	fs.writeFileSync(file, "saved\n");
	diff.accept();

	await assert.rejects(editing, {
		message:
			"The user accepted this change, but a.txt changed on disk during the review in the same place. This change was not written. " +
			"Read the file again, then propose the accepted change again. Keep the user's wording exactly. This patch is the accepted change:\n" +
			"===================================================================\n" +
			"--- a.txt (before)\n+++ a.txt (accepted)\n@@ -1,1 +1,1 @@\n-old\n+edited\n",
	});
	assert.equal(fs.readFileSync(file, "utf8"), "saved\n");
});

/** Accepting a new file doesn't overwrite a file created at its path during the review. */
test("accepting a new file fails when the file was created during the review", async () => {
	const file = path.join(project, "new.txt");

	const writing = pi.write(file, "proposed\n");
	const diff = await ide.nextDiff();
	fs.writeFileSync(file, "saved\n");
	diff.accept();

	await assert.rejects(writing, /^Error: The user accepted this change, but new\.txt changed on disk during the review in the same place\./);
	assert.equal(fs.readFileSync(file, "utf8"), "saved\n");
});

/** A rejected new file leaves nothing on disk, including the directories it would have needed. */
test("rejecting a new file in the IDE creates neither the file nor its directory", async () => {
	const writing = pi.write(path.join(project, "new-dir", "new.txt"), "text\n");
	(await ide.nextDiff()).reject();

	await assert.rejects(writing, { message: "The user rejected this change in the IDE diff viewer. The file is unchanged." });
	assert.deepEqual(fs.readdirSync(project), []);
});

/** Answering "Yes" in pi writes what the IDE holds, including edits made there. */
test("accepting in pi writes the contents edited in the IDE", async () => {
	const file = createFile("a.txt", "old\n");

	const writing = pi.write(file, "proposed\n");
	(await ide.nextDiff()).contents = "edited\n";
	pi.press(YES);

	await writing;
	assert.equal(fs.readFileSync(file, "utf8"), "edited\n");
});

/** Answering "No" in pi keeps the file and stops the turn so the user can say what to do instead. */
test("rejecting in pi leaves the file unchanged and stops the turn", async () => {
	const file = createFile("a.txt", "old\n");

	const writing = pi.write(file, "proposed\n");
	await ide.nextDiff();
	pi.press(NO);

	await assert.rejects(writing, { message: "The user rejected this change and will tell you what to do differently. The file is unchanged." });
	assert.equal(fs.readFileSync(file, "utf8"), "old\n");
	assert.equal(pi.turnAborted, true);
});

/** "Don't ask again" applies to every later change in the session. */
test("accepting for the session writes later changes without a diff", async () => {
	const file = createFile("a.txt", "old\n");
	const firstWrite = pi.write(file, "first\n");
	await ide.nextDiff();
	pi.press(YES_FOR_SESSION);
	await firstWrite;

	// Would wait forever for a verdict if it opened a diff.
	await pi.write(file, "second\n");

	assert.equal(fs.readFileSync(file, "utf8"), "second\n");
});

/** Without the modes extension there's no auto mode, so the second answer turns off review for the session. */
test("edit review alone writes later changes without a diff after the second answer", async () => {
	pi = new MockPi([editReview]);
	const file = createFile("a.txt", "old\n");
	const firstWrite = pi.write(file, "first\n");
	await ide.nextDiff();
	assert.equal(pi.renderPrompt(80)[3], "  2. Yes, and turn off review for this session (shift+tab)");
	pi.press(YES_FOR_SESSION);
	await firstWrite;

	await pi.write(file, "second\n");

	assert.equal(fs.readFileSync(file, "utf8"), "second\n");
	assert.deepEqual(pi.notifications, [
		"Edits are applied without review for the rest of this session. /ide-diff on turns review back on.",
	]);
});

/** The command turns review off and on without the modes extension. */
test("/ide-diff turns review off and on in edit review alone", async () => {
	pi = new MockPi([editReview]);
	const file = createFile("a.txt", "old\n");

	await pi.runCommand("ide-diff", "off");
	await pi.write(file, "unreviewed\n");
	assert.equal(fs.readFileSync(file, "utf8"), "unreviewed\n");

	await pi.runCommand("ide-diff", "on");
	const writing = pi.write(file, "reviewed\n");
	(await ide.nextDiff()).accept();
	await writing;

	assert.deepEqual(pi.notifications, [
		"Review of edits is off. IDE: no IDE found for this directory",
		"Review of edits is on. IDE: no IDE found for this directory",
	]);
});

/** With the modes extension, the command switches the mode, so the mode and the review can't disagree. */
test("/ide-diff switches between auto and manual mode", async () => {
	const file = createFile("a.txt", "old\n");

	await pi.runCommand("ide-diff", "off");
	assert.deepEqual(pi.startRun(), { edit_mode: "Auto mode is on: edits apply without the user's review." });
	await pi.write(file, "auto\n");
	assert.equal(fs.readFileSync(file, "utf8"), "auto\n");

	await pi.runCommand("ide-diff", "on");
	assert.deepEqual(pi.startRun(), {});
	const writing = pi.write(file, "manual\n");
	(await ide.nextDiff()).accept();
	await writing;
});

/** "Don't ask again" also accepts the diffs that are already open, with the edits the user made in them. */
test("accepting for the session accepts the other open diffs", async () => {
	const first = createFile("first.txt", "old\n");
	const second = createFile("second.txt", "old\n");
	const firstWrite = pi.write(first, "first proposal\n");
	(await ide.nextDiff()).contents = "first edited\n";
	const secondWrite = pi.write(second, "second proposal\n");
	await ide.nextDiff();

	pi.press(YES_FOR_SESSION);
	await Promise.all([firstWrite, secondWrite]);

	assert.equal(fs.readFileSync(first, "utf8"), "first edited\n");
	assert.equal(fs.readFileSync(second, "utf8"), "second proposal\n");
});

/** As in Claude Code, shift+tab in the prompt accepts the change and the ones after it. */
test("shift+tab in the prompt accepts the diff and switches to auto mode", async () => {
	const file = createFile("a.txt", "old\n");
	const firstWrite = pi.write(file, "first\n");
	await ide.nextDiff();
	pi.press(SHIFT_TAB);
	await firstWrite;

	await pi.write(file, "second\n");

	assert.equal(fs.readFileSync(file, "utf8"), "second\n");
});

test("shift+tab cycles from manual to plan, auto and back to manual", async () => {
	const file = createFile("a.txt", "old\n");

	pi.pressShiftTab();
	assert.equal(await pi.allows("write"), false);
	pi.pressShiftTab();
	assert.equal(await pi.allows("write"), true);
	await pi.write(file, "auto\n");
	assert.equal(fs.readFileSync(file, "utf8"), "auto\n");
	pi.pressShiftTab();
	const writing = pi.write(file, "manual\n");
	(await ide.nextDiff()).accept();
	await writing;
});

/** The model can't see the footer, so the system prompt says when plan or auto mode is on. */
test("the system prompt describes plan and auto mode while they're on", () => {
	pi.pressShiftTab();
	const sections = pi.startRun();
	assert.match(sections.edit_mode, /^Plan mode is active/);
	pi.pressShiftTab();
	assert.deepEqual(pi.startRun(sections), { edit_mode: "Auto mode is on: edits apply without the user's review." });
	pi.pressShiftTab();
	assert.deepEqual(pi.startRun(sections), {});
});

/** Read-only calls run and file changes are blocked, both without a question. */
test("plan mode allows read-only calls and blocks file changes", async () => {
	pi.pressShiftTab();
	assert.equal(await pi.allows("read"), true);
	assert.equal(await pi.allows("docs_search"), true);
	assert.equal(await pi.allows("bash", { command: "git status" }), true);
	assert.equal(await pi.allows("write"), false);
});

/** A call that isn't known to be read-only runs if the user picks "Yes" by its number. */
test("plan mode runs other calls after the user accepts them", async () => {
	pi.pressShiftTab();

	const running = pi.allows("docs_update", { page: 1 });
	await pi.nextQuestion();
	assert.deepEqual(pi.renderPrompt(80), [
		"Plan mode: allow this call? It may not be read-only.",
		'docs_update {"page":1}',
		"",
		"> 1. Yes",
		"  2. No, and tell pi what to do differently (esc)",
		"",
		"1-2 or ↑↓ enter to answer",
	]);
	pi.press("1");

	assert.equal(await running, true);
});

/** Rejecting a call stops the turn, so the calls proposed with it are blocked without a question. */
test("rejecting a call in plan mode stops the turn and blocks the next call", async () => {
	pi.pressShiftTab();

	const running = pi.allows("bash", { command: "npm test" });
	await pi.nextQuestion();
	pi.press("2");

	assert.equal(await running, false);
	assert.equal(pi.turnAborted, true);
	assert.equal(await pi.allows("bash", { command: "npm install" }), false);
});

/** The user needs to see all of a command before allowing it, whatever its length or contents. */
test("the plan mode question wraps long commands and shows control characters", async () => {
	pi.pressShiftTab();

	const running = pi.allows("bash", { command: "npm install one two three\nrm a\r\x1b[2Kls" });
	await pi.nextQuestion();
	assert.deepEqual(pi.renderPrompt(20).slice(1, 5), ["npm install one two", "three", "rm a [2Kls", ""]);
	pi.press(ESC);

	assert.equal(await running, false);
});

/** Shift+Tab accepts in other prompts. Here it could run a command by accident, so it does nothing. */
test("shift+tab doesn't answer the plan mode question", async () => {
	pi.pressShiftTab();

	const running = pi.allows("bash", { command: "npm test" });
	await pi.nextQuestion();
	pi.press(SHIFT_TAB);
	pi.press("2");

	assert.equal(await running, false);
});

/** The model can ask for approval of a plan only while there's a plan mode to leave. */
test("exit_plan is active only in plan mode", () => {
	pi.pressShiftTab();
	assert.deepEqual(pi.activeTools, ["read", "bash", "edit", "write", "exit_plan"]);
	pi.pressShiftTab();
	assert.deepEqual(pi.activeTools, ["read", "bash", "edit", "write"]);
});

/** Approving a plan with the first answer lets edits through without review. */
test("approving a plan with auto-accept switches to auto mode", async () => {
	const file = createFile("a.txt", "old\n");
	pi.pressShiftTab();

	const exiting = pi.exitPlan();
	assert.equal(await pi.nextQuestion(), "Ready to code?");
	pi.press("1");

	assert.equal(
		await exiting,
		"The user approved the plan. Plan mode is off. Auto mode is on: edits apply without the user's review. Carry out the plan.",
	);
	assert.equal(await pi.allows("write"), true);
	await pi.write(file, "new\n");
	assert.equal(fs.readFileSync(file, "utf8"), "new\n");
});

/** Approving a plan with the second answer keeps the review of each edit. */
test("approving a plan with manual approval switches to manual mode", async () => {
	const file = createFile("a.txt", "old\n");
	pi.pressShiftTab();

	const exiting = pi.exitPlan();
	await pi.nextQuestion();
	pi.press("2");

	assert.equal(await exiting, "The user approved the plan. Plan mode is off. Manual mode is on: the user reviews each edit. Carry out the plan.");
	const writing = pi.write(file, "new\n");
	(await ide.nextDiff()).accept();
	await writing;
});

/** Feedback goes to the model in the same turn, so it can revise the plan, and files stay protected. */
test("typing what to change sends the feedback in plan mode", async () => {
	pi.pressShiftTab();

	const exiting = pi.exitPlan();
	await pi.nextQuestion();
	// The first 3 moves to the text field. The digits and letters after it are text, including the list's own keys.
	pi.type("3keep 1 job");
	pi.press(ENTER);

	assert.equal(
		await exiting,
		"The user wants changes to the plan. Plan mode is still active. Revise the plan and call exit_plan again. Their feedback:\nkeep 1 job",
	);
	assert.equal(pi.turnAborted, false);
	assert.equal(await pi.allows("write"), false);
});

/** Shift+Tab approves the plan and passes on what the user typed about it. */
test("shift+tab in the text field approves the plan with the feedback", async () => {
	pi.pressShiftTab();

	const exiting = pi.exitPlan();
	await pi.nextQuestion();
	pi.type("3use tabs");
	pi.press(SHIFT_TAB);

	assert.equal(
		await exiting,
		"The user approved the plan. Plan mode is off. Auto mode is on: edits apply without the user's review. Carry out the plan with this feedback:\nuse tabs",
	);
	assert.equal(await pi.allows("write"), true);
});

/** Enter in an empty text field has no feedback to send, so the question stays open. */
test("enter in the empty text field keeps asking", async () => {
	pi.pressShiftTab();

	const exiting = pi.exitPlan();
	await pi.nextQuestion();
	pi.press("3");
	pi.press(ENTER);
	pi.type("shorter");
	pi.press(ENTER);

	assert.equal(
		await exiting,
		"The user wants changes to the plan. Plan mode is still active. Revise the plan and call exit_plan again. Their feedback:\nshorter",
	);
});

/** Esc stops the turn, so the user can say what to change in the editor, and files stay protected. */
test("esc on a plan stops the turn in plan mode", async () => {
	pi.pressShiftTab();

	const exiting = pi.exitPlan();
	await pi.nextQuestion();
	pi.press(ESC);

	await assert.rejects(exiting, { message: "The user wants to keep planning and will tell you what to change. Plan mode is still active." });
	assert.equal(pi.turnAborted, true);
	assert.equal(await pi.allows("write"), false);
});

/** Leaving plan mode with shift+tab isn't approval of a plan the user hasn't been asked about. */
test("a plan finished after leaving plan mode isn't approved", async () => {
	await assert.rejects(pi.exitPlan(), {
		message: "The user left plan mode before seeing the approval prompt. Ask them whether to carry out this plan.",
	});
});

/** Aborting the turn closes the approval prompt without approving the plan. */
test("aborting the turn while a plan waits for approval keeps plan mode", async () => {
	pi.pressShiftTab();
	const turn = new AbortController();

	const exiting = pi.exitPlan(turn.signal);
	await pi.nextQuestion();
	turn.abort();

	await assert.rejects(exiting, { message: "Operation aborted" });
	assert.equal(await pi.allows("write"), false);
});

test("only commands that can't write count as read-only", () => {
	for (const command of [
		"ls -la 2>/dev/null | head -5",
		"cd src && rg 'a|b;c' . 2>&1",
		"git -C /tmp log --oneline; git diff",
		"sed -n 1,20p a.txt",
		"find . -name '*.ts'",
	]) {
		assert.equal(isReadOnlyCommand(command), true, command);
	}
	for (const command of [
		"",
		"echo hi > a.txt",
		"echo hi >/dev/null2",
		"cat $(rm a)",
		'echo "`rm a`"',
		"ls; rm a",
		"ls\nrm a",
		"ls & rm a",
		"find . -delete",
		"find . -exec rm {} +",
		"sed -i s/a/b/ a.txt",
		"sed -n 1p -i a.txt",
		"git branch -D main",
		"git diff --output=a.txt",
		"env rm a",
		"FOO=1 rm a",
	]) {
		assert.equal(isReadOnlyCommand(command), false, command);
	}
});

/** Esc in pi cancels the change and closes its diff. */
test("aborting the turn closes the diff and leaves the file unchanged", async () => {
	const file = createFile("a.txt", "old\n");
	const turn = new AbortController();

	const writing = pi.write(file, "proposed\n", turn.signal);
	const diff = await ide.nextDiff();
	turn.abort();

	await assert.rejects(writing, { message: "Operation aborted" });
	assert.equal(fs.readFileSync(file, "utf8"), "old\n");
	await waitUntil("the tab to close", () => ide.closedTabs.length > 0);
	assert.deepEqual(ide.closedTabs, [diff.tabName]);
});

/** An accepted change waits for the IDE to return the user's edits. Esc ends that wait without writing anything. */
test("aborting the turn ends the wait for a frozen IDE after accepting in pi", async () => {
	const file = createFile("a.txt", "old\n");
	const turn = new AbortController();

	const writing = pi.write(file, "proposed\n", turn.signal);
	await ide.nextDiff();
	ide.freeze();
	pi.press(YES);
	// Gives the extension time to start waiting for the IDE.
	await new Promise((resolve) => setTimeout(resolve, 50));
	turn.abort();

	await assert.rejects(writing, { message: "Operation aborted" });
	assert.equal(fs.readFileSync(file, "utf8"), "old\n");
});

/** A rejected change needs nothing from the IDE, so rejecting in pi doesn't wait for an answer from it. */
test("rejecting in pi doesn't wait for a frozen IDE", async () => {
	const file = createFile("a.txt", "old\n");

	const writing = pi.write(file, "proposed\n");
	await ide.nextDiff();
	ide.freeze();
	pi.press(NO);

	await assert.rejects(writing, { message: "The user rejected this change and will tell you what to do differently. The file is unchanged." });
	assert.equal(fs.readFileSync(file, "utf8"), "old\n");
});

/** Only the user's approval writes a change, so losing the IDE leaves the question open in pi. */
test("a change still needs an answer in pi after the IDE crashes", async () => {
	const file = createFile("a.txt", "old\n");

	const writing = pi.write(file, "proposed\n");
	await ide.nextDiff();
	ide.crash();
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(fs.readFileSync(file, "utf8"), "old\n");
	pi.press(YES);

	await writing;
	assert.equal(fs.readFileSync(file, "utf8"), "proposed\n");
});

/** Only the IDE has the user's edits, so an accepted change isn't written if the IDE disconnects before returning them. */
test("an accepted change isn't written when the IDE crashes before returning the edits", async () => {
	const file = createFile("a.txt", "old\n");

	const writing = pi.write(file, "proposed\n");
	(await ide.nextDiff()).contents = "edited\n";
	ide.freeze();
	pi.press(YES);
	// Gives the extension time to start waiting for the IDE.
	await new Promise((resolve) => setTimeout(resolve, 50));
	ide.crash();

	await assert.rejects(writing, {
		message:
			"The user accepted this change, but the IDE disconnected before returning their edits. The file is unchanged. Propose the change again.",
	});
	assert.equal(fs.readFileSync(file, "utf8"), "old\n");
});

/** When no IDE has the file open in a project, the change waits for an answer in the terminal. */
test("a change outside every IDE project is written after the user accepts it in pi", async () => {
	ide.stop();
	const file = createFile("a.txt", "old\n");

	const writing = pi.write(file, "proposed\n");
	assert.equal(await pi.nextQuestion(), "Apply this change to a.txt?");
	assert.equal(fs.readFileSync(file, "utf8"), "old\n");
	pi.press(YES);

	await writing;
	assert.equal(fs.readFileSync(file, "utf8"), "proposed\n");
});

/** "No" in the terminal keeps the file and stops the turn, as it does when an IDE shows the diff. */
test("rejecting a change outside every IDE project leaves the file unchanged and stops the turn", async () => {
	ide.stop();
	const file = createFile("a.txt", "old\n");

	const writing = pi.write(file, "proposed\n");
	await pi.nextQuestion();
	pi.press(NO);

	await assert.rejects(writing, { message: "The user rejected this change and will tell you what to do differently. The file is unchanged." });
	assert.equal(fs.readFileSync(file, "utf8"), "old\n");
	assert.equal(pi.turnAborted, true);
});

/** Changes proposed together are asked about in order, and switching to auto mode accepts the ones still waiting. */
test("changes outside every IDE project are asked about one at a time", async () => {
	ide.stop();
	const files = ["first.txt", "second.txt", "third.txt"].map((name) => createFile(name, "old\n"));

	const writes = files.map((file) => pi.write(file, "proposed\n"));
	assert.equal(await pi.nextQuestion(), "Apply this change to first.txt?");
	pi.press(YES);
	assert.equal(await pi.nextQuestion(), "Apply this change to second.txt?");
	pi.press(YES_FOR_SESSION);
	await Promise.all(writes);

	assert.deepEqual(files.map((file) => fs.readFileSync(file, "utf8")), ["proposed\n", "proposed\n", "proposed\n"]);
});

/** Aborting the turn closes the question in the terminal without writing the change. */
test("aborting the turn leaves a file outside every IDE project unchanged", async () => {
	ide.stop();
	const file = createFile("a.txt", "old\n");
	const turn = new AbortController();

	const writing = pi.write(file, "proposed\n", turn.signal);
	await pi.nextQuestion();
	turn.abort();

	await assert.rejects(writing, { message: "Operation aborted" });
	assert.equal(fs.readFileSync(file, "utf8"), "old\n");
});

/** An IDE that can't be reached doesn't count as approval. */
test("a change needs an answer in pi when the IDE refuses the connection", async () => {
	ide.refuseConnections();
	const file = createFile("a.txt", "old\n");

	const writing = pi.write(file, "proposed\n");
	assert.equal(await pi.nextQuestion(), "Apply this change to a.txt?");
	assert.equal(fs.readFileSync(file, "utf8"), "old\n");
	pi.press(YES);

	await writing;
	assert.equal(fs.readFileSync(file, "utf8"), "proposed\n");
});

/** Without an IDE or a terminal UI nobody can answer, so the change is written directly. */
test("a change outside every IDE project is written directly without a terminal UI", async () => {
	ide.stop();
	pi.removeTerminal();
	const file = createFile("a.txt", "old\n");

	await pi.write(file, "proposed\n");

	assert.equal(fs.readFileSync(file, "utf8"), "proposed\n");
});

/** The user needs to see what a rewrite changes before answering, and the transcript keeps showing it afterwards. */
test("replacing a file shows a diff during and after the review", async () => {
	ide.stop();
	const file = createFile("a.txt", "one\ntwo\n");

	const { writing, getRow } = pi.writeWithRow(file, "one\nTWO\n");
	await pi.nextQuestion();
	const rowDuringReview = getRow();
	pi.press(YES);
	await writing;

	assert.deepEqual(rowDuringReview, [`write ~/${path.basename(project)}/a.txt`, "1 one", "-2 two", "+2 TWO"]);
	assert.deepEqual(getRow(), rowDuringReview);
});

/** A rejected rewrite keeps its diff in the transcript, followed by the reason it failed. */
test("rejecting a replacement keeps its diff above the error", async () => {
	ide.stop();
	const file = createFile("a.txt", "one\ntwo\n");

	const { writing, getRow } = pi.writeWithRow(file, "one\nTWO\n");
	await pi.nextQuestion();
	pi.press(NO);
	await writing;

	assert.deepEqual(getRow(), [
		`write ~/${path.basename(project)}/a.txt`,
		"1 one",
		"-2 two",
		"+2 TWO",
		"The user rejected this change and will tell you what to do differently. The file is unchanged.",
	]);
});

/** A new file has nothing to compare with, so its contents are shown. */
test("writing a new file shows its contents", async () => {
	ide.stop();

	const { writing, getRow } = pi.writeWithRow(path.join(project, "new.txt"), "one\ntwo\n");
	await pi.nextQuestion();
	pi.press(YES);
	await writing;

	assert.deepEqual(getRow(), [`write ~/${path.basename(project)}/new.txt`, "one", "two"]);
});

/** Long contents are cut off in the transcript, so the key that expands them also works while pi asks. */
test("ctrl+o in the prompt expands and collapses tool output", async () => {
	ide.stop();
	const writing = pi.write(path.join(project, "new.txt"), "text\n");
	await pi.nextQuestion();

	pi.press(CTRL_O);
	assert.equal(pi.toolsExpanded, true);
	pi.press(CTRL_O);
	assert.equal(pi.toolsExpanded, false);

	pi.press(YES);
	await writing;
});

/** With nested projects open, a file is reviewed in the window of the innermost one. */
test("the diff opens in the window with the most specific workspace folder", async () => {
	const nested = path.join(project, "nested");
	fs.mkdirSync(nested);
	const nestedIde = await MockIde.start(LOCK_DIR, nested);
	try {
		const writing = pi.write(path.join(nested, "a.txt"), "text\n");
		(await nestedIde.nextDiff()).accept();
		await writing;
	} finally {
		nestedIde.stop();
	}
});

/** Waits until `condition` holds, or fails with the `event` that didn't happen. */
async function waitUntil(event: string, condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!condition()) {
		assert.ok(Date.now() < deadline, `Timed out waiting for ${event}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
