import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { getToolPaths, matchesPath } from "./path-rules.ts";

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-path-rules-test-")));
process.env.HOME = home;
const cwd = path.join(home, "project");
const settingsDir = path.join(home, ".claude");
fs.mkdirSync(path.join(cwd, "secrets"), { recursive: true });
fs.symlinkSync(path.join(cwd, "secrets"), path.join(home, "link"));
after(() => fs.rmSync(home, { recursive: true, force: true }));

/** Asserts which paths a rule matches and which it doesn't. Relative ones are in `cwd`. */
function assertMatches(pattern: string, matching: string[], notMatching: string[]): void {
	const matches = (requested: string) => matchesPath(pattern, getToolPaths(requested, cwd), { cwd, settingsDir });
	for (const requested of matching) {
		assert.equal(matches(requested), true, `${pattern} should match ${requested}`);
	}
	for (const requested of notMatching) {
		assert.equal(matches(requested), false, `${pattern} shouldn't match ${requested}`);
	}
}

/** The start of a pattern says which directory it's relative to, as in Claude Code's documentation. */
test("patterns are relative to the directory their start stands for", () => {
	assertMatches("//etc/*.conf", ["/etc/a.conf"], ["etc/a.conf", "/etc/a/b.conf"]);
	assertMatches("~/.zshrc", ["~/.zshrc", path.join(home, ".zshrc")], ["~/a/.zshrc", ".zshrc"]);
	assertMatches("/a.txt", ["~/.claude/a.txt"], ["a.txt", "/a.txt"]);
	assertMatches("./a/b.txt", ["a/b.txt"], ["c/a/b.txt", "~/a/b.txt"]);
	assertMatches("//**/.env", ["/.env", "/a/b/.env", ".env"], ["/a/.env2"]);
});

/** A pattern without a directory, or with one before `/**`, matches at any depth below the current directory. */
test("deny and ask patterns match at the depth that Claude Code documents", () => {
	assertMatches(".env", [".env", "a/b/.env"], ["~/.env", "a.env"]);
	assertMatches("src/**", ["src/a.ts", "vendor/src/b/c.ts", "src"], ["src2/a.ts"]);
	assertMatches("src/a/**", ["src/a/b.ts"], ["vendor/src/a/b.ts"]);
	assertMatches("**/src/**", ["src/a.ts", "vendor/src/a.ts"], ["a.ts"]);
	assertMatches("a/**/b", ["a/b", "a/c/d/b"], ["a/c"]);
	assertMatches("src/*", ["src/a/b.ts"], ["src"]);
	assertMatches("**", ["a", "a/b", "."], ["~/a"]);
});

/** Only gitignore's own wildcards are special. Letter case is ignored, because macOS and Windows ignore it. */
test("patterns use gitignore's wildcards", () => {
	assertMatches("a?[bc][!d].t+t", ["a/axbe.t+t", "AXBE.T+T"], ["axde.t+t", "axbd.t+t", "axbe.ttt"]);
	assertMatches("Config/*.JSON", ["config/a.json", "CONFIG/new.Json"], []);
	assertMatches("Finance (2024)/x", ["Finance (2024)/x"], ["Finance 2024/x"]);
	assertMatches("a\\*", ["a*"], ["ab"]);
});

/** A symlink is another name for a file, so neither the rule nor the path can get around the other through one. */
test("rules match through symlinks on either side", () => {
	assertMatches("secrets/**", ["~/link/new/a.txt"], []);
	assertMatches("~/link/**", ["~/link/a.txt", "secrets/a.txt"], ["a.txt"]);
});

/** Pi's tools accept these forms, so a rule has to match each of them. */
test("every form of a path that pi accepts is matched", () => {
	assertMatches("secrets/key", ["./secrets/../secrets/key", "~/project/secrets/key", pathToFileURL(path.join(cwd, "secrets/key")).href], []);
});
