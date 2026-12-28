import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { MockIde } from "./mock-ide.ts";

// The extension resolves its lock directories from the home directory when it's imported.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-diff-test-"));
process.env.HOME = home;
delete process.env.PI_IDE_PORT;
delete process.env.CLAUDE_CODE_SSE_PORT;
const { default: extension } = await import("./index.ts");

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
	pi = new MockPi();
});
afterEach(() => ide.stop());
after(() => fs.rmSync(home, { recursive: true, force: true }));

/** pi with only this extension loaded, and a user who can press keys in its prompt. */
class MockPi {
	turnAborted = false;
	private readonly tools = new Map<string, any>();
	private prompt: { handleInput(key: string): void } | undefined;
	private readonly ctx = {
		mode: "tui",
		abort: () => (this.turnAborted = true),
		ui: {
			setStatus() {},
			notify() {},
			custom: (createPrompt: Function) =>
				new Promise((resolve) => {
					this.prompt = createPrompt({ requestRender() {} }, {}, { matches: () => false }, resolve);
				}),
		},
	};

	constructor() {
		extension({ registerTool: (tool: any) => this.tools.set(tool.name, tool), registerCommand() {} } as any);
	}

	/** Runs pi's `write` tool and returns the text the model gets back. */
	write(filePath: string, content: string, signal?: AbortSignal): Promise<string> {
		return this.run("write", { path: filePath, content }, signal);
	}

	/** Runs pi's `edit` tool and returns the text the model gets back. */
	edit(filePath: string, oldText: string, newText: string): Promise<string> {
		return this.run("edit", { path: filePath, edits: [{ oldText, newText }] });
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
