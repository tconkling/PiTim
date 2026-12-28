import assert from "node:assert/strict";
import { test } from "node:test";
import { EVERY_COMMAND, isLineAllowed, matchesAnyCommand } from "./bash-rules.ts";

/** Asserts which lines an allow rule covers and which it doesn't. */
function assertAllows(pattern: string, allowed: string[], notAllowed: string[]): void {
	for (const line of allowed) {
		assert.equal(isLineAllowed([pattern], line), true, `${pattern} should allow ${line}`);
	}
	for (const line of notAllowed) {
		assert.equal(isLineAllowed([pattern], line), false, `${pattern} shouldn't allow ${line}`);
	}
}

/** Asserts which lines a deny or ask rule matches and which it doesn't. */
function assertMatches(pattern: string, matching: string[], notMatching: string[]): void {
	for (const line of matching) {
		assert.equal(matchesAnyCommand([pattern], line), true, `${pattern} should match ${line}`);
	}
	for (const line of notMatching) {
		assert.equal(matchesAnyCommand([pattern], line), false, `${pattern} shouldn't match ${line}`);
	}
}

/** These are the examples in Claude Code's documentation, so that a rule means the same in both programs. */
test("patterns match as in Claude Code's documentation", () => {
	assertMatches("npm run build", ["npm run build"], ["npm run build --watch"]);
	assertMatches("npm run *", ["npm run build", "npm run test --watch", "npm run"], ["npm install"]);
	assertMatches("git log * main", ["git log --oneline main", "git log -5 main"], ["git log main", "git push origin main"]);
	assertMatches("* --version", ["node --version", "bash -c 'echo hi' --version"], ["node -v"]);
	assertMatches("ls *", ["ls -la", "ls"], ["lsof"]);
	assertMatches("ls:*", ["ls -la", "ls"], ["lsof"]);
	assertMatches("ls*", ["ls -la", "lsof"], []);
	assertMatches("* --help *", ["npm --help x"], ["npm --help"]);
	assertMatches("git:* push", [], ["git x push"]);
});

/** Characters that mean something in a regular expression are literal in a rule. */
test("only the asterisk is special in a pattern", () => {
	assertMatches("a.b (c)|d+", [], ["aXb c", "d"]);
	assertMatches("npm run a.b", ["npm run a.b"], ["npm run aXb"]);
});

/** One allowed command can't bring along another one. */
test("allow rules have to cover every command that isn't read-only", () => {
	assertAllows("npm test *", ["npm test 2>&1 | tail -5", "cd a && npm test -- b"], ["npm test && rm a", "npm test; npm install", "npm test & rm a"]);
	assert.equal(isLineAllowed(["npm test", "npm run lint"], "npm test && npm run lint"), true);
	assert.equal(isLineAllowed(["npm test"], ""), false);
});

/** What a line that can't be split does is unknown, so only a rule for exactly this line, or for everything, covers it. */
test("a line that can't be split needs a rule that equals it", () => {
	assertAllows('echo "$(date)" > a.txt', [' echo "$(date)" > a.txt\n'], ['echo "$(date)" > b.txt']);
	assertAllows("npm test *", [], ["npm test $(rm a)", "npm test > a.txt"]);
	assertAllows(EVERY_COMMAND, ["npm test > a.txt", "rm a"], []);
});

/** A rule for a command also covers it with a time limit or a different priority. */
test("allow rules match with and without wrappers", () => {
	assertAllows(
		"npm test *",
		[
			"timeout 30 npm test",
			"timeout -k 5 --signal=INT 30s npm test a",
			"time -p npm test",
			"nice -n 5 npm test",
			"nice -5 nohup npm test",
			"stdbuf -oL -e 0 npm test",
			"command npm test",
			"xargs npm test",
		],
		// An unknown option could take the next word as its value, and a variable could hold another command.
		["xargs -n1 npm test", "timeout $X npm test", "npx npm test", "FOO=1 npm test"],
	);
	assertAllows("timeout 30 npm test *", ["timeout 30 npm test a"], ["timeout 60 npm test a"]);
});

/** A wildcard shows nothing about what these arguments run or delete. An exact rule does. */
test("a wildcard doesn't allow arguments that run commands or delete files", () => {
	assertAllows("find *", ["find . -newer a"], ["find . -delete", "find . -exec rm a", "find . $X", "xargs find .", "nice find . -delete"]);
	assertAllows("watch *", [], ["watch rm a"]);
	assertAllows("find build -name '*.o' -delete", ["find build -name '*.o' -delete"], ["find build -name 'a.o' -delete"]);
	assertAllows("watch ls", ["watch ls"], []);
});

/** Deny and ask rules have to catch a command wherever it is in the line and however it's written. */
test("deny and ask rules match any command in any form", () => {
	assertMatches(
		"rm *",
		[
			"ls && rm a",
			"ls | xargs rm",
			"rm $X",
			"FOO=1 BAR='a b' rm a",
			"FOO=1 timeout 5 rm a",
			"nice FOO=1 rm a",
			"'rm' a",
			"r\\m  a",
			"rm\ta",
		],
		["echo rm a", "command -v rm", "/bin/rm a"],
	);
	assertMatches("rm -rf *", ["rm  -rf a"], ["rm a"]);
	assertMatches("a && b", ["a && b"], ["a; b"]);
});

/** The caller has to ask about such a line, because it could contain the command a rule is about. */
test("a match is unknown for a line that can't be split", () => {
	assert.equal(matchesAnyCommand(["rm *"], "echo $(rm a)"), undefined);
	assert.equal(matchesAnyCommand(["echo *"], "echo $(rm a)"), true);
	assert.equal(matchesAnyCommand([], "echo $(rm a)"), false);
});
