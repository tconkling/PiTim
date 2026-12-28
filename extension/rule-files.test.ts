import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import type { PermissionRules } from "./permissions.ts";
import { RuleFiles } from "./rule-files.ts";

const testDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-rule-files-test-")));
delete process.env.PI_CODING_AGENT_DIR;
let home: string;
let repository: string;
let generalFile: string;
let repositoryFile: string;

beforeEach(() => {
	home = fs.mkdtempSync(path.join(testDir, "home-"));
	process.env.HOME = home;
	repository = path.join(home, "repository");
	generalFile = path.join(home, ".pi", "agent", "permissions.json");
	repositoryFile = path.join(repository, ".pi", "permissions.json");
	fs.mkdirSync(repository);
	runGit("init", "--quiet");
});
after(() => fs.rmSync(testDir, { recursive: true, force: true }));

function runGit(...args: string[]): void {
	execFileSync("git", ["-C", repository, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args]);
}

/** Writes a rule file. */
function writeRules(filePath: string, lists: object): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(lists));
}

/** Returns the rules as written, by kind. */
function getTexts({ allow, ask, deny }: PermissionRules): Record<string, string[]> {
	return { allow: allow.map(({ text }) => text), ask: ask.map(({ text }) => text), deny: deny.map(({ text }) => text) };
}

test("rules from the general file and the repository's file apply together", () => {
	writeRules(generalFile, { allow: ["Bash(a)"], deny: ["Edit(/a)"] });
	writeRules(repositoryFile, { allow: ["Bash(b)"], ask: ["Edit(/b)"], deny: ["Edit(/c)"] });

	const { rules, warnings } = new RuleFiles(repository).load();

	assert.deepEqual(getTexts(rules), { allow: ["Bash(a)", "Bash(b)"], ask: ["Edit(/b)"], deny: ["Edit(/a)", "Edit(/c)"] });
	assert.deepEqual(rules.deny.map(({ patternDir }) => patternDir), [repository, repository]);
	assert.deepEqual(warnings, []);
});

/** A cloned repository could otherwise allow its own commands. Rules that restrict apply wherever they come from. */
test("allow rules in a file that git tracks are ignored with a warning", () => {
	writeRules(repositoryFile, { allow: ["Bash"], ask: ["Bash(a)"], deny: ["Bash(b)"] });
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, ["Bash"]);

	runGit("add", "--force", ".pi/permissions.json");
	const { rules, warnings } = new RuleFiles(repository).load();
	assert.deepEqual(getTexts(rules), { allow: [], ask: ["Bash(a)"], deny: ["Bash(b)"] });
	assert.deepEqual(warnings, [`The allow rules in ${repositoryFile} don't apply, because git tracks the file or can't tell whether it does.`]);
});

/** Some file systems open `Permissions.json` as `permissions.json`, but git tells the two names apart. */
test("allow rules in a tracked file with a different spelling are ignored", () => {
	// macOS also opens a name with the long s (U+017F) as the one with a plain s.
	for (const name of [".pi/Permissions.json", ".Pi/permissions.json", ".pi/permi\u017fsions.json"]) {
		writeRules(path.join(repository, name), { allow: ["Bash"] });
		runGit("add", "--force", name);
		assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, [], name);
		runGit("rm", "--force", "--quiet", name);
	}
});

test("allow rules in a file behind a symlink are ignored", () => {
	writeRules(path.join(repository, "other", "permissions.json"), { allow: ["Bash"] });
	fs.symlinkSync(path.join(repository, "other"), path.join(repository, ".pi"));
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, []);
});

/** The repository around a submodule tracks only the submodule's directory, not the files in it. */
test("allow rules in a file in a submodule are ignored", () => {
	writeRules(repositoryFile, { allow: ["Bash"] });
	runGit("-C", ".pi", "init", "--quiet");
	runGit("-C", ".pi", "commit", "--quiet", "--allow-empty", "--message", "a");
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, ["Bash"]);

	runGit("add", "--force", "--no-warn-embedded-repo", ".pi");
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, []);
});

/** Without git, nothing shows whether the repository's file is the user's own, so only its allow rules are ignored. */
test("in a repository that git refuses, the root's file applies without its allow rules", () => {
	const directory = path.join(repository, "a");
	fs.mkdirSync(directory);
	writeRules(repositoryFile, { allow: ["Bash"], deny: ["Edit(b)"] });
	// Makes git fail as it does in a repository that another user owns.
	process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
	try {
		for (const cwd of [repository, directory]) {
			assert.deepEqual(getTexts(new RuleFiles(cwd).load().rules), { allow: [], ask: [], deny: ["Edit(b)"] }, cwd);
		}
	} finally {
		delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
	}
});

/** A rule means the same wherever in the repository pi is started. */
test("in a subdirectory, the repository's file and the paths in rules start from the root", () => {
	const directory = path.join(repository, "a");
	writeRules(repositoryFile, { deny: ["Edit(root)"] });
	writeRules(path.join(directory, ".pi", "permissions.json"), { deny: ["Edit(a)"] });

	const { rules } = new RuleFiles(directory).load();

	assert.deepEqual(getTexts(rules).deny, ["Edit(root)"]);
	assert.equal(rules.deny[0].patternDir, repository);
});

/** Worktrees share the rules of the main checkout, but pi changes the files in the worktree. */
test("a worktree uses the file of the main checkout with paths from its own root", () => {
	runGit("commit", "--quiet", "--allow-empty", "--message", "a");
	const worktree = path.join(home, "worktree");
	runGit("worktree", "add", "--quiet", worktree);
	writeRules(repositoryFile, { allow: ["Bash(main)"] });
	writeRules(path.join(worktree, ".pi", "permissions.json"), { allow: ["Bash(worktree)"] });

	const { rules } = new RuleFiles(worktree).load();

	assert.deepEqual(getTexts(rules).allow, ["Bash(main)"]);
	assert.equal(rules.allow[0].patternDir, worktree);
});

/** Without git, nothing shows whether a file in the directory is the user's own or came with a download. */
test("outside a repository, only the general file applies", () => {
	const directory = path.join(home, "plain");
	writeRules(generalFile, { allow: ["Bash(general)"] });
	writeRules(path.join(directory, ".pi", "permissions.json"), { allow: ["Bash(plain)"] });
	assert.deepEqual(getTexts(new RuleFiles(directory).load().rules).allow, ["Bash(general)"]);
});

/** A rule applies without a restart, whether the user or another session of pi adds it. */
test("changed files are read again", () => {
	const files = new RuleFiles(repository);
	assert.deepEqual(getTexts(files.load().rules).allow, []);
	writeRules(repositoryFile, { allow: ["Bash(a)"] });
	assert.deepEqual(getTexts(files.load().rules).allow, ["Bash(a)"]);
	assert.equal(files.load(), files.load());
	fs.rmSync(repositoryFile);
	assert.deepEqual(getTexts(files.load().rules).allow, []);
});

/** The rest of the file is the user's, so it keeps its contents and its indentation. */
test("saved rules are added to the repository's file", () => {
	const lists = { deny: ["Bash(b)"], allow: ["Bash(a)"], ask: ["Bash(c)"] };
	writeRules(repositoryFile, {});
	fs.writeFileSync(repositoryFile, `${JSON.stringify(lists, null, "\t")}\n`);
	const files = new RuleFiles(repository);

	files.saveAllowRules(["Bash(npm test *)", "Bash(make)"], "repository");

	lists.allow.push("Bash(npm test *)", "Bash(make)");
	assert.equal(fs.readFileSync(repositoryFile, "utf8"), `${JSON.stringify(lists, null, "\t")}\n`);
	assert.deepEqual(getTexts(files.load().rules).allow, ["Bash(a)", "Bash(npm test *)", "Bash(make)"]);
});

/** The general file and its directory don't have to exist yet, and pi doesn't have to run in a repository. */
test("rules for every repository are saved to the general file", () => {
	const files = new RuleFiles(home);
	files.saveAllowRules(["Bash(make)"], "general");
	assert.equal(fs.readFileSync(generalFile, "utf8"), '{\n  "allow": [\n    "Bash(make)"\n  ]\n}\n');
	assert.deepEqual(getTexts(new RuleFiles(repository).load().rules).allow, ["Bash(make)"]);
});

/** Writing to a file that can't be parsed would lose what the user has in it. */
test("rules aren't saved in a file that isn't valid", () => {
	writeRules(repositoryFile, {});
	fs.writeFileSync(repositoryFile, "{");
	assert.throws(() => new RuleFiles(repository).saveAllowRules(["Bash(a)"], "repository"), SyntaxError);
	assert.equal(fs.readFileSync(repositoryFile, "utf8"), "{");
});

/** There's no repository's file outside a repository, and allow rules in a tracked one are ignored. */
test("rules can be saved for a repository only if they would apply", () => {
	assert.equal(new RuleFiles(repository).getSavableRepositoryName(), "repository");
	assert.equal(new RuleFiles(home).getSavableRepositoryName(), undefined);

	writeRules(repositoryFile, {});
	runGit("add", "--force", ".pi/permissions.json");
	assert.equal(new RuleFiles(repository).getSavableRepositoryName(), undefined);
});

test("a file that isn't valid gives a warning and no rules", () => {
	const problems: [object, string][] = [
		[{ allow: ["Bash"], deny: "Bash(a)" }, "deny isn't a list of strings"],
		[["Bash"], "the file doesn't contain a JSON object"],
		// The format of Claude Code's settings files.
		[{ permissions: { deny: ["Bash(a)"] } }, '"permissions" isn\'t one of the lists allow, ask, deny'],
	];
	for (const [contents, problem] of problems) {
		writeRules(generalFile, contents);
		const { rules, warnings } = new RuleFiles(repository).load();
		assert.deepEqual(getTexts(rules), { allow: [], ask: [], deny: [] });
		assert.deepEqual(warnings, [`None of the permission rules in ${generalFile} apply: ${problem}`]);
	}
});

/** The other file still applies. */
test("a file that can't be parsed gives a warning", () => {
	writeRules(generalFile, { deny: ["Bash(a)"] });
	writeRules(repositoryFile, {});
	fs.writeFileSync(repositoryFile, "{");

	const { rules, warnings } = new RuleFiles(repository).load();

	assert.deepEqual(getTexts(rules).deny, ["Bash(a)"]);
	assert.equal(warnings.length, 1);
	assert.ok(warnings[0].startsWith(`None of the permission rules in ${repositoryFile} apply: `), warnings[0]);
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
	writeRules(generalFile, { allow: Object.keys(problems), deny: [...Object.keys(problems), ...working] });

	const { rules, warnings } = new RuleFiles(repository).load();

	assert.deepEqual(getTexts(rules).deny, working);
	assert.deepEqual(warnings, Object.entries(problems).map(([rule, problem]) => `The deny rule ${rule} in ${generalFile} has no effect in pi: ${problem}.`));
});
