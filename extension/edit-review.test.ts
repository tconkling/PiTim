import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { MockIde } from "./mock-ide.ts";
import { CTRL_O, MockPi, SHIFT_TAB, waitUntil } from "./mock-pi.ts";

// The extension resolves its lock directory from the home directory when it's imported.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-diff-test-"));
process.env.HOME = home;
delete process.env.PI_IDE_PORT;
delete process.env.PI_CODING_AGENT_DIR;
const { default: editReview } = await import("./edit-review.ts");
const { default: modes } = await import("./modes.ts");

const LOCK_DIR = path.join(home, ".pi", "ide");
const YES = "1";
const YES_FOR_SESSION = "2";
const NO = "3";

let project: string;
let ide: MockIde;
let pi: MockPi;

beforeEach(async () => {
	project = fs.mkdtempSync(path.join(home, "project-"));
	ide = await MockIde.start(LOCK_DIR, project);
	pi = new MockPi([editReview, modes]);
});
afterEach(() => {
	ide.stop();
	fs.rmSync(path.join(home, ".claude"), { recursive: true, force: true });
});
after(() => fs.rmSync(home, { recursive: true, force: true }));

function createFile(name: string, contents: string): string {
	const filePath = path.join(project, name);
	fs.writeFileSync(filePath, contents);
	return filePath;
}

/** Saves an ask rule in the user's settings. */
function writeAskRule(rule: string): void {
	const claudeDir = path.join(home, ".claude");
	fs.mkdirSync(claudeDir, { recursive: true });
	fs.writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify({ permissions: { ask: [rule] } }));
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

/** The diff is the only question about an edit, so the check before the edit runs doesn't ask too. */
test("an edit in manual mode runs without a question before its diff", async () => {
	assert.equal(await pi.allows("edit", { path: path.join(project, "a.txt") }), true);
});

/** These files control what auto mode may do, so they're reviewed in it. */
test("accepting for the session doesn't accept the open diff of a protected file", async () => {
	const settings = path.join(home, ".pi", "agent", "settings.json");
	const homeIde = await MockIde.start(LOCK_DIR, home);
	try {
		const protectedWrite = pi.write(settings, "proposed\n");
		const protectedDiff = await homeIde.nextDiff();
		const otherWrite = pi.write(createFile("a.txt", "old\n"), "new\n");
		await ide.nextDiff();
		pi.press(YES_FOR_SESSION);
		await otherWrite;
		assert.equal(fs.existsSync(settings), false);

		protectedDiff.accept();
		await protectedWrite;
		assert.equal(fs.readFileSync(settings, "utf8"), "proposed\n");
	} finally {
		homeIde.stop();
	}
});

/** An ask rule for `Write` covers the `write` tool in every mode. The `edit` tool isn't covered by it. */
test("an ask rule for Write makes auto mode review writes", async () => {
	writeAskRule("Write");
	const file = createFile("a.txt", "old\n");
	await pi.runCommand("ide-diff", "off");

	await pi.edit(file, "old", "edited");
	assert.equal(fs.readFileSync(file, "utf8"), "edited\n");

	const writing = pi.write(file, "written\n");
	assert.equal(await pi.nextQuestion(), "Apply this change to a.txt? (also open in Mock IDE)");
	assert.equal(fs.readFileSync(file, "utf8"), "edited\n");
	pi.press(YES);
	await writing;
	assert.equal(fs.readFileSync(file, "utf8"), "written\n");
});

/** Switching to auto mode accepts the open diffs, except those of calls that an ask rule covers. */
test("accepting for the session doesn't accept the open diff of a write that an ask rule covers", async () => {
	writeAskRule("Write");
	const written = createFile("written.txt", "old\n");
	const edited = createFile("edited.txt", "old\n");
	const writing = pi.write(written, "new\n");
	const writeDiff = await ide.nextDiff();
	const editing = pi.edit(edited, "old", "new");
	await ide.nextDiff();

	pi.press(YES_FOR_SESSION);
	await editing;
	// Gives the extension time to accept the other diff.
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(fs.readFileSync(written, "utf8"), "old\n");

	writeDiff.accept();
	await writing;
	assert.equal(fs.readFileSync(written, "utf8"), "new\n");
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
