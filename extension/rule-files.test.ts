import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import type { PermissionRules } from "./permissions.ts";
import { RuleFiles } from "./rule-files.ts";

const testDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-rule-files-test-")));
let home: string;
let repository: string;

beforeEach(() => {
	home = fs.mkdtempSync(path.join(testDir, "home-"));
	process.env.HOME = home;
	repository = path.join(home, "repository");
	fs.mkdirSync(repository);
	runGit("init", "--quiet");
});
after(() => fs.rmSync(testDir, { recursive: true, force: true }));

function runGit(...args: string[]): void {
	execFileSync("git", ["-C", repository, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args]);
}

/** Writes a settings file with these permission rules and returns its path. */
function writeRules(directory: string, name: string, permissions: object): string {
	const filePath = path.join(directory, ".claude", name);
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify({ permissions }));
	return filePath;
}

/** Records that the user accepted Claude Code's trust dialog for a directory. */
function trust(directory: string): void {
	fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ projects: { [directory]: { hasTrustDialogAccepted: true } } }));
}

/** Returns the rules as written, by kind. */
function getTexts({ allow, ask, deny }: PermissionRules): Record<string, string[]> {
	return { allow: allow.map(({ text }) => text), ask: ask.map(({ text }) => text), deny: deny.map(({ text }) => text) };
}

test("rules from the user, project and local files apply together", () => {
	writeRules(home, "settings.json", { allow: ["Bash(a)"], deny: ["Edit(/a)"] });
	writeRules(repository, "settings.json", { allow: ["Bash(b)"], ask: ["Edit(/b)"] });
	writeRules(repository, "settings.local.json", { allow: ["Bash(c)"], deny: ["Edit(/c)"] });
	trust(repository);

	const { rules, warnings } = new RuleFiles(repository).load();

	assert.deepEqual(getTexts(rules), { allow: ["Bash(a)", "Bash(b)", "Bash(c)"], ask: ["Edit(/b)"], deny: ["Edit(/a)", "Edit(/c)"] });
	assert.deepEqual(rules.deny.map(({ settingsDir }) => settingsDir), [path.join(home, ".claude"), repository]);
	assert.deepEqual(warnings, []);
});

/** A cloned repository could otherwise allow its own commands. Rules that restrict need no trust. */
test("a project's allow rules need the user's trust", () => {
	writeRules(repository, "settings.json", { allow: ["Bash"], ask: ["Bash(a)"], deny: ["Bash(b)"] });
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules), { allow: [], ask: ["Bash(a)"], deny: ["Bash(b)"] });
});

/** The local file is the user's own only as long as the repository doesn't supply it. */
test("allow rules in a local file that comes with the repository need trust", () => {
	writeRules(repository, "settings.local.json", { allow: ["Bash"] });
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, ["Bash"]);

	runGit("add", "--force", ".claude/settings.local.json");
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, []);
	trust(repository);
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, ["Bash"]);
});

/** Some file systems open `Settings.local.json` as `settings.local.json`, but git tells the two names apart. */
test("allow rules in a local file that the repository spells differently need trust", () => {
	// macOS also opens a name with the long s (U+017F) as the one with a plain s.
	for (const name of [".claude/Settings.local.json", ".Claude/settings.local.json", ".claude/\u017fettings.local.json"]) {
		const file = path.join(repository, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ["Bash"] } }));
		runGit("add", "--force", name);
		assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, [], name);
		runGit("rm", "--force", "--quiet", name);
	}
});

test("allow rules in a local file behind a symlink need trust", () => {
	writeRules(path.join(repository, "other"), "settings.local.json", { allow: ["Bash"] });
	fs.symlinkSync(path.join(repository, "other", ".claude"), path.join(repository, ".claude"));
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, []);
});

/** The repository around a submodule tracks only the submodule's directory, not the files in it. */
test("allow rules in a local file in a submodule need trust", () => {
	writeRules(repository, "settings.local.json", { allow: ["Bash"] });
	runGit("-C", ".claude", "init", "--quiet");
	runGit("-C", ".claude", "commit", "--quiet", "--allow-empty", "--message", "a");
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, ["Bash"]);

	runGit("add", "--force", "--no-warn-embedded-repo", ".claude");
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, []);
});

/** Without git, nothing shows whether the local file is the user's own, so only its allow rules need trust. */
test("in a repository that git refuses, the root's local file applies and its allow rules need trust", () => {
	const directory = path.join(repository, "a");
	fs.mkdirSync(directory);
	writeRules(repository, "settings.local.json", { allow: ["Bash"], deny: ["Edit(b)"] });
	// Makes git fail as it does in a repository that another user owns.
	process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
	try {
		for (const cwd of [repository, directory]) {
			assert.deepEqual(getTexts(new RuleFiles(cwd).load().rules), { allow: [], ask: [], deny: ["Edit(b)"] }, cwd);
		}
		trust(repository);
		assert.deepEqual(getTexts(new RuleFiles(directory).load().rules).allow, ["Bash"]);
	} finally {
		delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
	}
});

/** Claude Code looks for the shared file only where it was started, and for the local file at the root. */
test("in a subdirectory, the local file comes from the root and the project file doesn't", () => {
	const directory = path.join(repository, "a");
	writeRules(repository, "settings.json", { deny: ["Bash(root)"] });
	writeRules(directory, "settings.json", { deny: ["Bash(a)"] });
	writeRules(repository, "settings.local.json", { deny: ["Edit(/local)"] });

	const { rules } = new RuleFiles(directory).load();

	assert.deepEqual(getTexts(rules).deny, ["Bash(a)", "Edit(/local)"]);
	assert.equal(rules.deny[1].settingsDir, directory);
});

/** Worktrees share the approvals and the trust of the main checkout. */
test("a worktree uses the local file and the trust of the main checkout", () => {
	runGit("commit", "--quiet", "--allow-empty", "--message", "a");
	const worktree = path.join(home, "worktree");
	runGit("worktree", "add", "--quiet", worktree);
	writeRules(repository, "settings.local.json", { allow: ["Bash(local)"] });
	writeRules(worktree, "settings.json", { allow: ["Bash(project)"] });
	trust(repository);

	assert.deepEqual(getTexts(new RuleFiles(worktree).load().rules).allow, ["Bash(project)", "Bash(local)"]);
});

test("outside a repository, both files come from the current directory", () => {
	const directory = path.join(home, "plain");
	writeRules(directory, "settings.json", { allow: ["Bash(project)"] });
	writeRules(directory, "settings.local.json", { allow: ["Bash(local)"] });
	assert.deepEqual(getTexts(new RuleFiles(directory).load().rules).allow, ["Bash(local)"]);
	trust(directory);
	assert.deepEqual(getTexts(new RuleFiles(directory).load().rules).allow, ["Bash(project)", "Bash(local)"]);
});

/** There the project's file is also the user's file, which needs no trust. */
test("in the home directory, the user's rules apply once", () => {
	writeRules(home, "settings.json", { allow: ["Bash(a)"] });
	assert.deepEqual(getTexts(new RuleFiles(home).load().rules).allow, ["Bash(a)"]);
});

/** A rule saved in Claude Code applies in pi without a restart. */
test("changed files are read again", () => {
	const files = new RuleFiles(repository);
	assert.deepEqual(getTexts(files.load().rules).allow, []);
	const file = writeRules(repository, "settings.local.json", { allow: ["Bash(a)"] });
	assert.deepEqual(getTexts(files.load().rules).allow, ["Bash(a)"]);
	assert.equal(files.load(), files.load());
	fs.rmSync(file);
	assert.deepEqual(getTexts(files.load().rules).allow, []);
});

/** The rest of the file is the user's, so it keeps its contents and its indentation. */
test("saved rules are added to the local file", () => {
	const file = writeRules(repository, "settings.local.json", {});
	const settings = { model: "a", permissions: { deny: ["Bash(b)"], allow: ["Bash(a)"] }, env: { A: "1" } };
	fs.writeFileSync(file, `${JSON.stringify(settings, null, "\t")}\n`);
	const files = new RuleFiles(repository);

	files.saveAllowRules(["Bash(npm test *)", "Bash(make)"]);

	settings.permissions.allow.push("Bash(npm test *)", "Bash(make)");
	assert.equal(fs.readFileSync(file, "utf8"), `${JSON.stringify(settings, null, "\t")}\n`);
	assert.deepEqual(getTexts(files.load().rules).allow, ["Bash(a)", "Bash(npm test *)", "Bash(make)"]);
});

/** Writing to a file that can't be parsed would lose what the user has in it. */
test("rules aren't saved in a file that isn't valid", () => {
	const file = writeRules(repository, "settings.local.json", {});
	fs.writeFileSync(file, "{");
	assert.throws(() => new RuleFiles(repository).saveAllowRules(["Bash(a)"]), SyntaxError);
	assert.equal(fs.readFileSync(file, "utf8"), "{");
});

/** Outside a repository, or in a file that needs trust, a saved rule would be in the wrong place or have no effect. */
test("rules can be saved only where they would apply", () => {
	assert.equal(new RuleFiles(repository).canSaveRules(), true);
	assert.equal(new RuleFiles(home).canSaveRules(), false);

	writeRules(repository, "settings.local.json", {});
	runGit("add", "--force", ".claude/settings.local.json");
	assert.equal(new RuleFiles(repository).canSaveRules(), false);
	trust(repository);
	assert.equal(new RuleFiles(repository).canSaveRules(), true);
});

test("a file that isn't valid gives a warning and no rules", () => {
	const user = writeRules(home, "settings.json", { allow: ["Bash"], deny: "Bash(a)" });
	const local = writeRules(repository, "settings.local.json", {});
	fs.writeFileSync(local, "{");

	const { rules, warnings } = new RuleFiles(repository).load();

	assert.deepEqual(getTexts(rules), { allow: [], ask: [], deny: [] });
	assert.equal(warnings.length, 2);
	assert.equal(warnings[0], `None of the permission rules in ${user} apply: permissions.deny isn't a list of strings`);
	assert.ok(warnings[1].startsWith(`None of the permission rules in ${local} apply: `), warnings[1]);
});

/** Someone who relies on such a rule has to know that it protects nothing. An allow rule without effect only asks. */
test("deny and ask rules without effect give a warning", () => {
	const problems = {
		"Bash(": "it isn't written as Tool or Tool(pattern)",
		"Bash(run_in_background:true)": "rules for parameters aren't supported",
		"Write(a/**)": "use Edit(a/**) instead",
		"Grep(a/**)": "use Read(a/**) instead",
		"Read(!a)": "exceptions aren't supported",
		"Edit(app/[user-id]/**)": "its brackets aren't a valid character range. To match a name with brackets, write \\[ and \\]",
		"WebFetch(domain:example.com)": "patterns for WebFetch aren't supported",
		WebSearch: "pi has no such tool",
	};
	const working = ["Bash(timeout:*)", "Bash", "Write", "Read(a)", "mcp__a", "docs_search", "*"];
	const file = writeRules(home, "settings.json", { allow: Object.keys(problems), deny: [...Object.keys(problems), ...working] });

	const { rules, warnings } = new RuleFiles(repository).load();

	assert.deepEqual(getTexts(rules).deny, working);
	assert.deepEqual(warnings, Object.entries(problems).map(([rule, problem]) => `The deny rule ${rule} in ${file} has no effect in pi: ${problem}.`));
});
