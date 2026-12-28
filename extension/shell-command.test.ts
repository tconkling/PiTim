import assert from "node:assert/strict";
import { test } from "node:test";
import { splitCommandLine } from "./shell-command.ts";

/** Returns the text of each command, or undefined if the line can't be split. */
function getTexts(line: string): string[] | undefined {
	return splitCommandLine(line)?.map(({ text }) => text);
}

/** Every separator ends a command, except within quotes or after a backslash. */
test("a command line is split at each separator", () => {
	assert.deepEqual(getTexts("a 1 && b || c | d |& e; f & g\nh"), ["a 1", "b", "c", "d", "e", "f", "g", "h"]);
	assert.deepEqual(getTexts("a &&\n\n b;\n"), ["a", "b"]);
	assert.deepEqual(getTexts(`a 'x;y' "x|y" x\\&y`), [`a 'x;y' "x|y" x\\&y`]);
	assert.deepEqual(getTexts(" \n"), []);
});

/** Rules match the command itself, so parts of the line that don't change what it does are left out of its text. */
test("comments, line continuations and harmless redirections aren't part of a command", () => {
	assert.deepEqual(getTexts("# list files\nls a#b # all"), ["ls a#b"]);
	assert.deepEqual(getTexts("npm test \\\n--watch"), ["npm test --watch"]);
	assert.deepEqual(getTexts("npm test 2>&1 | head"), ["npm test", "head"]);
	assert.deepEqual(getTexts("a >/dev/null; b &> /dev/null; c >&2; d </dev/null"), ["a", "b", "c", "d"]);
});

/** The words are what the program receives, apart from expansions. Their offsets point into the text as written. */
test("words have no quotes or escapes", () => {
	assert.deepEqual(splitCommandLine(`  r\\m 2>&1 "a b"'c' "\\$x \\n" ""`), [
		{ text: `r\\m  "a b"'c' "\\$x \\n" ""`, words: ["rm", "a bc", "$x \\n", ""], wordOffsets: [0, 5, 14, 23], hasExpansions: false },
	]);
});

/** Expansions matter because their result can be an option. Quotes stop globs, and only single quotes stop variables. */
test("variables and unquoted globs count as expansions", () => {
	for (const line of ["a $x", 'a "${x}"', "a $?", "a *.ts", "a [ab]"]) {
		assert.equal(splitCommandLine(line)?.[0].hasExpansions, true, line);
	}
	for (const line of ["a '$x'", "a '*.ts'", 'a "*.ts"', "a \\*", 'grep "end$"']) {
		assert.equal(splitCommandLine(line)?.[0].hasExpansions, false, line);
	}
});

/** These lines can run or write something that no part of the split would show. */
test("lines that could hide a command or a write aren't split", () => {
	for (const line of [
		"a $(b)",
		'a "$(b)"',
		"a `b`",
		'a "`b`"',
		"a ${x:-$(b)}",
		"a $((1 + 1))",
		"a $'\\n'",
		"(a)",
		"{ a; }",
		"a <(b)",
		"a > b",
		"a >> b",
		"a>b",
		"a > /dev/null2",
		"a < b",
		"a <<EOF\nb\nEOF",
		"for x in 1; do a; done",
		"if a; then b; fi",
		"! a",
	]) {
		assert.equal(splitCommandLine(line), undefined, line);
	}
});

test("incomplete lines aren't split", () => {
	for (const line of ["a &&", "a |", "a && ; b", "; a", "a 'b", 'a "b', "a \\"]) {
		assert.equal(splitCommandLine(line), undefined, line);
	}
});
