import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { ENTER, ESC, MockPi, SHIFT_TAB } from "./mock-pi.ts";
import modes from "./modes.ts";

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-modes-test-"));
delete process.env.PI_CODING_AGENT_DIR;
let home: string;
let pi: MockPi;

beforeEach(() => {
	home = fs.mkdtempSync(path.join(testDir, "home-"));
	process.env.HOME = home;
	pi = new MockPi([modes]);
});
after(() => fs.rmSync(testDir, { recursive: true, force: true }));

/** Writes the general rule file and returns its path. */
function writeRules(lists: object): string {
	const filePath = path.join(home, ".pi", "agent", "permissions.json");
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(lists));
	return filePath;
}

/** Read-only calls and calls that a rule allows run without a question. Others wait for the user. */
test("manual mode asks about calls that aren't read-only or allowed", async () => {
	writeRules({ allow: ["Bash(npm test *)"] });
	assert.equal(await pi.allows("bash", { command: "git status" }), true);
	assert.equal(await pi.allows("bash", { command: "npm test -- a" }), true);

	const running = pi.allows("bash", { command: "npm install" });
	assert.equal(await pi.nextQuestion(), "Allow this call?");
	pi.press("1");
	assert.equal(await running, true);

	const rejected = pi.allows("docs_update");
	await pi.nextQuestion();
	pi.press("2");
	assert.equal(await rejected, false);
	assert.equal(pi.turnAborted, true);
});

/** The answer shows each rule in full, because it applies from then on. */
test("the second answer saves rules for the repository, so that the same command runs without a question", async () => {
	execFileSync("git", ["-C", home, "init", "--quiet"]);
	pi = new MockPi([modes]);

	const running = pi.allows("bash", { command: "npm test && make all" });
	await pi.nextQuestion();
	assert.deepEqual(pi.renderPrompt(200).slice(3), [
		"> 1. Yes",
		`  2. Yes, and don't ask again in ${path.basename(home)} for Bash(npm test *) and Bash(make all)`,
		"  3. No, and tell pi what to do differently (esc)",
		"  4. Yes, and don't ask again in any repo for Bash(npm test *) and Bash(make all)",
		"",
		"1-4 or ↑↓ enter to answer",
	]);
	pi.press("2");
	assert.equal(await running, true);

	const saved = JSON.parse(fs.readFileSync(path.join(home, ".pi", "permissions.json"), "utf8"));
	assert.deepEqual(saved, { allow: ["Bash(npm test *)", "Bash(make all)"] });
	assert.equal(await pi.allows("bash", { command: "make all; npm test -- a" }), true);
});

/** Outside a repository, only the general file can take a rule. */
test("the last answer saves rules for every repository, and is offered outside one", async () => {
	const running = pi.allows("bash", { command: "make all" });
	await pi.nextQuestion();
	// The rules have to stay readable in a narrow terminal.
	assert.deepEqual(pi.renderPrompt(50).slice(3), [
		"> 1. Yes",
		"  2. No, and tell pi what to do differently (esc)",
		"  3. Yes, and don't ask again in any repo for",
		"Bash(make all)",
		"",
		"1-3 or ↑↓ enter to answer",
	]);
	pi.press("3");
	assert.equal(await running, true);

	const saved = JSON.parse(fs.readFileSync(path.join(home, ".pi", "agent", "permissions.json"), "utf8"));
	assert.deepEqual(saved, { allow: ["Bash(make all)"] });
	assert.equal(await pi.allows("bash", { command: "make all" }), true);
});

/** An allow rule wouldn't stop these questions, so saving one isn't offered. */
test("questions that come from a rule or from plan mode don't offer to save a rule", async () => {
	execFileSync("git", ["-C", home, "init", "--quiet"]);
	writeRules({ ask: ["Bash(npm test)"] });
	pi = new MockPi([modes]);
	const getAnswerCount = async (command: string) => {
		const running = pi.allows("bash", { command });
		await pi.nextQuestion();
		const count = pi.renderPrompt(200).filter((line) => /^[> ] \d\. /.test(line)).length;
		pi.press("1");
		await running;
		return count;
	};

	assert.equal(await getAnswerCount("npm install"), 4);
	assert.equal(await getAnswerCount("npm test"), 2);
	pi.pressShiftTab();
	assert.equal(await getAnswerCount("npm install"), 2);
});

/** Without edit review nothing else would ask about an edit. */
test("manual mode asks about edits if edit review isn't running", async () => {
	const running = pi.allows("edit", { path: "a.txt" });
	assert.equal(await pi.nextQuestion(), "Allow this call?");
	assert.equal(pi.renderPrompt(80)[1], 'edit {"path":"a.txt"}');
	pi.press("1");
	assert.equal(await running, true);
});

/** Auto mode runs everything else, so these are the calls that still need the user. */
test("rules and protected files count in auto mode", async () => {
	pi.pressShiftTab();
	pi.pressShiftTab();
	writeRules({ ask: ["Bash(git push *)"], deny: ["Bash(rm *)"] });
	assert.equal(await pi.allows("bash", { command: "npm install" }), true);
	assert.equal(await pi.allows("bash", { command: "ls && rm a" }), false);

	const questions: [string, object, string][] = [
		["bash", { command: "git push" }, "Allow this call? One of your permission rules asks about it."],
		["bash", { command: "echo $(date)" }, "Allow this command? It can't be checked against your deny and ask rules."],
		["edit", { path: "~/.pi/agent/permissions.json" }, "Allow this edit? The file controls what pi may do."],
		["write", { path: "~/.pi/agent/settings.json" }, "Allow this edit? The file controls what pi may do."],
		["write", { path: path.join(import.meta.dirname, "modes.ts") }, "Allow this edit? The file controls what pi may do."],
	];
	for (const [toolName, input, title] of questions) {
		const running = pi.allows(toolName, input);
		assert.equal(await pi.nextQuestion(), title);
		pi.press("1");
		assert.equal(await running, true);
	}
});

/** `pi -p` can't ask. It runs what the mode would ask about, as pi does by itself, but not what the user's rules ask about. */
test("without a terminal UI only rules and protected files block calls", async () => {
	pi.removeTerminal();
	writeRules({ ask: ["Bash(git push *)"] });
	assert.equal(await pi.allows("bash", { command: "npm install" }), true);
	assert.equal(await pi.allows("edit", { path: "a.txt" }), true);
	assert.equal(await pi.allows("bash", { command: "git push" }), false);
	assert.equal(await pi.allows("edit", { path: "~/.pi/agent/permissions.json" }), false);
});

/** The user has to learn about a rule without effect, but not again for each call. */
test("problems in the rule files are shown once", async () => {
	const file = writeRules({ deny: ["Write(a)"] });
	pi = new MockPi([modes]);
	await pi.allows("read");
	await pi.allows("read");
	assert.deepEqual(pi.notifications, [`The deny rule Write(a) in ${file} has no effect in pi: use Edit(a) instead.`]);
});

/** `pi -p` drops notifications, and its answer goes to the standard output. */
test("without a UI, problems in the rule files go to the error output", async (t) => {
	const logError = t.mock.method(console, "error", () => {});
	pi.removeTerminal();
	const file = writeRules({ deny: ["Write(a)"] });
	await pi.allows("read");
	assert.deepEqual(
		logError.mock.calls.map((call) => call.arguments),
		[[`The deny rule Write(a) in ${file} has no effect in pi: use Edit(a) instead.`]],
	);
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

/** Pi restores `exit_plan`, and removing it would also drop the MCP tools that wait for their server. */
test("a session that ended in plan mode starts in plan mode", () => {
	pi.pressShiftTab();
	const planTools = pi.activeTools;

	pi.startSession();

	assert.deepEqual(pi.activeTools, planTools);
	assert.match(pi.startRun().edit_mode, /^Plan mode is active/);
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
