import { EVERY_COMMAND, getPatternsToSave, isLineAllowed, matchesAnyCommand } from "./bash-rules.ts";
import { isMcpToolAllowed, matchesMcpTool } from "./mcp-rules.ts";
import { getToolPaths, isInside, matchesPath } from "./path-rules.ts";
import { isReadOnlyCommand } from "./read-only-bash.ts";

/** auto applies edits without review, manual reviews each one in the IDE, plan is read-only. */
export type Mode = "auto" | "manual" | "plan";

export const EXIT_PLAN_TOOL = "exit_plan";

/** A permission rule such as `Bash(npm test *)`. */
export interface PermissionRule {
	// As written in the rule file.
	text: string;
	// The part before the parentheses.
	toolName: string;
	// The part in the parentheses. Absent if the rule covers every use of the tool.
	pattern?: string;
	// The directory that patterns such as `src/**` and `/src/**` start from.
	patternDir: string;
}

export interface PermissionRules {
	allow: PermissionRule[];
	ask: PermissionRule[];
	deny: PermissionRule[];
}

export interface ToolCall {
	toolName: string;
	input: Record<string, unknown>;
	// Whether the tool says that it only reads.
	hasReadOnlyHint: boolean;
}

export interface PermissionContext {
	mode: Mode;
	rules: PermissionRules;
	cwd: string;
	// Files and directories that control permissions.
	protectedPaths: readonly string[];
}

/**
 * Why a call needs the user's answer. "unknown-command" is a command line that can't be split while there are deny or ask
 * rules for commands, so one of them could match.
 */
export type AskCause = "mode" | "rule" | "protected-file" | "unknown-command";

export type Decision =
	| { kind: "allow" }
	| { kind: "ask"; cause: AskCause }
	// `reason` is for the model.
	| { kind: "deny"; reason: string };

/**
 * The names that rules use for pi's tools. Rules with a path use only the first name of a tool, and the others cover every
 * use of it.
 */
export const RULE_NAMES: Record<string, string[]> = {
	bash: ["Bash"],
	edit: ["Edit"],
	find: ["Read", "Glob"],
	grep: ["Read", "Grep"],
	ls: ["Read", "LS"],
	read: ["Read"],
	write: ["Edit", "Write"],
};

/** Pi's tools that only read. Codemode scripts change things only through other tools, and each of those calls is checked. */
const READ_ONLY_TOOLS = new Set(["codemode", "find", "grep", "ls", "read", "tool_search"]);

/** Returns the parts of a rule, or undefined if it isn't one. */
export function parseRule(text: string, patternDir: string): PermissionRule | undefined {
	const match = /^([^()\s]+)(?:\((.+)\))?$/s.exec(text.trim());
	if (match === null) {
		return undefined;
	}
	const [, toolName, pattern] = match;
	return { text, toolName, patternDir, ...(pattern === undefined || pattern === "*" ? {} : { pattern }) };
}

/** Returns the patterns of the rules for `Bash`. */
function getBashPatterns(rules: PermissionRule[]): string[] {
	return rules.filter(({ toolName }) => toolName === "Bash").map(({ pattern }) => pattern ?? EVERY_COMMAND);
}

export function isEdit({ toolName }: Pick<ToolCall, "toolName">): boolean {
	return toolName === "edit" || toolName === "write";
}

/** Returns the paths of the file or directory that a call of a file tool is about. */
function getCallPaths({ input }: ToolCall, cwd: string): string[] {
	// Searches without a path search the current directory.
	return getToolPaths(typeof input.path === "string" ? input.path : ".", cwd);
}

/** Returns whether a deny or ask rule matches a call, or undefined if a match can't be ruled out. */
function matchesCall(rule: PermissionRule, call: ToolCall, cwd: string, ruleNames: string[]): boolean | undefined {
	const { toolName, pattern, patternDir } = rule;
	if (toolName === "Bash" && call.toolName === "bash") {
		return matchesAnyCommand([pattern ?? EVERY_COMMAND], String(call.input.command));
	}
	if (pattern === undefined) {
		return toolName === call.toolName || ruleNames.includes(toolName) || matchesMcpTool(toolName, call.toolName);
	}
	return toolName === ruleNames[0] && matchesPath(pattern, getCallPaths(call, cwd), patternDir);
}

/** Returns whether a call is known to only read. False means unknown. */
function isReadOnlyCall({ toolName, input, hasReadOnlyHint }: ToolCall): boolean {
	return hasReadOnlyHint || READ_ONLY_TOOLS.has(toolName) || (toolName === "bash" && isReadOnlyCommand(String(input.command)));
}

function isAllowedByRules(rules: PermissionRule[], { toolName, input }: ToolCall): boolean {
	if (toolName === "bash") {
		return isLineAllowed(getBashPatterns(rules), String(input.command));
	}
	return rules.some((rule) => rule.pattern === undefined && (rule.toolName === toolName || isMcpToolAllowed(rule.toolName, toolName)));
}

/** Returns the allow rules to save so that a call runs without a question next time, or undefined if there are none. */
export function getRulesToSave({ toolName, input }: ToolCall, { allow }: PermissionRules): string[] | undefined {
	if (toolName !== "bash") {
		return undefined;
	}
	return getPatternsToSave(getBashPatterns(allow), String(input.command))?.map((pattern) => `Bash(${pattern})`);
}

/** Decides whether a tool call may run. */
export function decide(call: ToolCall, { mode, rules, cwd, protectedPaths }: PermissionContext): Decision {
	// This tool asks the user itself.
	if (call.toolName === EXIT_PLAN_TOOL) {
		return { kind: "allow" };
	}

	const ruleNames = RULE_NAMES[call.toolName] ?? [];
	const denyMatches = rules.deny.map((rule) => {
		let isMatch = matchesCall(rule, call, cwd, ruleNames);
		if (isEdit(call)) {
			// A file that may not be read may not be edited either.
			isMatch ||= matchesCall(rule, call, cwd, ["Read"]);
		}
		return { rule, isMatch };
	});
	const denyRule = denyMatches.find(({ isMatch }) => isMatch)?.rule;
	if (denyRule !== undefined) {
		return { kind: "deny", reason: `The user's permission rule ${denyRule.text} blocks this call. Don't work around it.` };
	}

	if (mode === "plan" && isEdit(call)) {
		return { kind: "deny", reason: "Plan mode is active, so files can't be changed. Put the change in your plan instead." };
	}
	if (isEdit(call) && isInside(protectedPaths, getCallPaths(call, cwd))) {
		return { kind: "ask", cause: "protected-file" };
	}
	const askMatches = rules.ask.map((rule) => matchesCall(rule, call, cwd, ruleNames));
	if (askMatches.includes(true)) {
		return { kind: "ask", cause: "rule" };
	}
	if (askMatches.includes(undefined) || denyMatches.some(({ isMatch }) => isMatch === undefined)) {
		return { kind: "ask", cause: "unknown-command" };
	}

	if (mode === "auto") {
		return { kind: "allow" };
	}
	// Allow rules don't count in plan mode, because one such as `Bash(rm *)` would let it change files.
	const isAllowed = !isEdit(call) && (isReadOnlyCall(call) || (mode === "manual" && isAllowedByRules(rules.allow, call)));
	return isAllowed ? { kind: "allow" } : { kind: "ask", cause: "mode" };
}
