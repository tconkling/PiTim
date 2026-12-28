import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, type Decision, type Mode, parseRule, type PermissionRule } from "./permissions.ts";

const ALLOW: Decision = { kind: "allow" };
const ASK: Decision = { kind: "ask", cause: "mode" };
const ASK_BY_RULE: Decision = { kind: "ask", cause: "rule" };
const ASK_PROTECTED: Decision = { kind: "ask", cause: "protected-file" };
const ASK_UNKNOWN: Decision = { kind: "ask", cause: "unknown-command" };
const DENY_PLAN_EDIT: Decision = {
	kind: "deny",
	reason: "Plan mode is active, so files can't be changed. Put the change in your plan instead.",
};

/** Returns the decision that a deny rule leads to. */
function denyBy(rule: string): Decision {
	return { kind: "deny", reason: `The user's permission rule ${rule} blocks this call. Don't work around it.` };
}

function parseRules(texts: string[] = []): PermissionRule[] {
	return texts.map((text) => parseRule(text, "/project")!);
}

/** Asserts the decision about a call in each mode. The rules are written as in a settings file. */
function assertDecisions(
	[toolName, input]: [string, Record<string, unknown>],
	rules: { allow?: string[]; ask?: string[]; deny?: string[] },
	expected: Record<Mode, Decision>,
): void {
	for (const mode of ["plan", "auto", "manual"] as const) {
		const decision = decide(
			{ toolName, input, hasReadOnlyHint: toolName === "docs_search" },
			{
				mode,
				rules: { allow: parseRules(rules.allow), ask: parseRules(rules.ask), deny: parseRules(rules.deny) },
				cwd: "/project",
				protectedPaths: ["/project/.claude/settings.json", "/extension"],
			},
		);
		assert.deepEqual(decision, expected[mode], `${toolName} ${JSON.stringify(input)} in ${mode} mode`);
	}
}

const EDIT: [string, Record<string, unknown>] = ["edit", { path: "src/a.ts" }];
const WRITE: [string, Record<string, unknown>] = ["write", { path: "src/a.ts" }];
const TEST_COMMAND: [string, Record<string, unknown>] = ["bash", { command: "npm test" }];

test("without rules, the mode decides", () => {
	for (const edit of [EDIT, WRITE]) {
		assertDecisions(edit, {}, { plan: DENY_PLAN_EDIT, auto: ALLOW, manual: ASK });
	}
	assertDecisions(TEST_COMMAND, {}, { plan: ASK, auto: ALLOW, manual: ASK });
	assertDecisions(["docs_update", {}], {}, { plan: ASK, auto: ALLOW, manual: ASK });
});

/** These never ask on their own, so that exploring isn't interrupted. `exit_plan` shows its own question. */
test("calls that only read are allowed in every mode", () => {
	const calls: [string, Record<string, unknown>][] = [
		["read", { path: "/etc/hosts" }],
		["grep", { pattern: "a" }],
		["find", { pattern: "a" }],
		["ls", {}],
		["codemode", {}],
		["tool_search", {}],
		["docs_search", {}],
		["bash", { command: "git status" }],
		["exit_plan", {}],
	];
	for (const call of calls) {
		assertDecisions(call, {}, { plan: ALLOW, auto: ALLOW, manual: ALLOW });
	}
});

test("a deny rule blocks a call in every mode, whatever the other rules say", () => {
	const denied = (rule: string) => ({ plan: denyBy(rule), auto: denyBy(rule), manual: denyBy(rule) });
	const others = { ask: ["Bash", "Edit"], allow: ["Bash", "Edit"] };
	assertDecisions(TEST_COMMAND, { ...others, deny: ["Bash(ls)", "Bash(npm *)"] }, denied("Bash(npm *)"));
	assertDecisions(EDIT, { ...others, deny: ["Edit(src/**)"] }, denied("Edit(src/**)"));
	assertDecisions(["mcp__github__get_issue", {}], { deny: ["mcp__github"] }, denied("mcp__github"));
	assertDecisions(["docs-update", {}], { deny: ["docs-update"] }, denied("docs-update"));
	assertDecisions(["ls", {}], { deny: ["*"] }, denied("*"));
});

/** Changing these files would change what is allowed, so auto mode asks too. */
test("editing a file that controls permissions asks in auto mode", () => {
	for (const path of [".claude/settings.json", "/extension/modes.ts"]) {
		assertDecisions(["edit", { path }], {}, { plan: DENY_PLAN_EDIT, auto: ASK_PROTECTED, manual: ASK_PROTECTED });
	}
	assertDecisions(["read", { path: ".claude/settings.json" }], {}, { plan: ALLOW, auto: ALLOW, manual: ALLOW });
});

test("an ask rule asks in every mode, except that plan mode still blocks edits", () => {
	const asked = { plan: ASK_BY_RULE, auto: ASK_BY_RULE, manual: ASK_BY_RULE };
	assertDecisions(TEST_COMMAND, { ask: ["Bash(npm *)"], allow: ["Bash"] }, asked);
	assertDecisions(["bash", { command: "git status" }], { ask: ["Bash(git *)"] }, asked);
	assertDecisions(["read", { path: ".env" }], { ask: ["Read(.env)"] }, asked);
	assertDecisions(EDIT, { ask: ["Edit"] }, { plan: DENY_PLAN_EDIT, auto: ASK_BY_RULE, manual: ASK_BY_RULE });
});

/** The command a deny or ask rule is about could be in the part that can't be seen. */
test("a command that can't be split asks in every mode if there's a deny or ask rule for commands", () => {
	const call: [string, Record<string, unknown>] = ["bash", { command: "echo $(date)" }];
	const asked = { plan: ASK_UNKNOWN, auto: ASK_UNKNOWN, manual: ASK_UNKNOWN };
	assertDecisions(call, { deny: ["Bash(rm *)"] }, asked);
	assertDecisions(call, { ask: ["Bash(rm *)"] }, asked);
	assertDecisions(call, { deny: ["Edit(a)"] }, { plan: ASK, auto: ALLOW, manual: ASK });
});

/** In plan mode, an allow rule such as `Bash(rm *)` would let the model change files. */
test("allow rules count only in manual mode", () => {
	const allowed = { plan: ASK, auto: ALLOW, manual: ALLOW };
	assertDecisions(TEST_COMMAND, { allow: ["Bash(npm test *)"] }, allowed);
	assertDecisions(TEST_COMMAND, { allow: ["Bash"] }, allowed);
	assertDecisions(["mcp__github__get_issue", {}], { allow: ["mcp__github__*"] }, allowed);
	assertDecisions(["docs-update", {}], { allow: ["docs-update"] }, allowed);
	assertDecisions(["mcp__github__get_issue", {}], { allow: ["*"] }, { plan: ASK, auto: ALLOW, manual: ASK });
});

/** Manual mode exists to review each edit. */
test("allow rules don't skip the review of edits", () => {
	assertDecisions(EDIT, { allow: ["Edit", "Edit(src/**)"] }, { plan: DENY_PLAN_EDIT, auto: ALLOW, manual: ASK });
});

/** As in Claude Code, a rule for `Edit` covers `write`, and a file that may not be read may not be edited. */
test("rules for file tools cover pi's tools of that kind", () => {
	const isDenied = (rule: string, toolName: string) => {
		const context = { mode: "auto" as const, cwd: "/project", protectedPaths: [] };
		const rules = { allow: [], ask: [], deny: parseRules([rule]) };
		return decide({ toolName, input: { path: "a/b" }, hasReadOnlyHint: false }, { ...context, rules }).kind === "deny";
	};
	const tools = ["read", "grep", "find", "ls", "edit", "write", "bash"];
	const getDenied = (rule: string) => tools.filter((toolName) => isDenied(rule, toolName));
	assert.deepEqual(getDenied("Read(a/**)"), ["read", "grep", "find", "ls", "edit", "write"]);
	assert.deepEqual(getDenied("Read"), ["read", "grep", "find", "ls", "edit", "write"]);
	assert.deepEqual(getDenied("Edit(a/**)"), ["edit", "write"]);
	assert.deepEqual(getDenied("Write"), ["write"]);
	assert.deepEqual(getDenied("Write(a/**)"), []);
	assert.deepEqual(getDenied("Grep"), ["grep"]);
});

test("a rule has a tool name and an optional pattern", () => {
	assert.deepEqual(parseRule(" Bash(echo (a) *) ", "/s"), { text: " Bash(echo (a) *) ", toolName: "Bash", pattern: "echo (a) *", settingsDir: "/s" });
	assert.deepEqual(parseRule("Bash(*)", "/s"), { text: "Bash(*)", toolName: "Bash", settingsDir: "/s" });
	for (const text of ["", "Bash()", "Bash(a", "Stop Task"]) {
		assert.equal(parseRule(text, "/s"), undefined, text);
	}
});
