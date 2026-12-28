import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { ENTER, ESC, MockPi, SHIFT_TAB } from "./mock-pi.ts";
import modes from "./modes.ts";

let pi: MockPi;

beforeEach(() => {
	pi = new MockPi([modes]);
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
