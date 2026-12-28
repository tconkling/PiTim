import assert from "node:assert/strict";
import { test } from "node:test";
import { isReadOnlyCommand } from "./read-only-bash.ts";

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
