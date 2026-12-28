/** Returns a rule's name in the form that pi gives MCP tools, with its wildcards. */
function normalizeName(rule: string): string {
	return rule.replace(/[^A-Za-z0-9_*]/g, "_");
}

function matchesName(name: string, toolName: string): boolean {
	return new RegExp(`^${name.replaceAll("*", ".*")}$`).test(toolName);
}

/** The most characters that pi gives the name of a tool. */
const MAX_TOOL_NAME_LENGTH = 64;

/** What pi puts at the end of a longer name in place of the rest. */
const HASH_SUFFIX = /_[0-9a-f]{8}$/;

/**
 * Returns whether pi could have shortened a name to `toolName`. Names that differ only in the part cut off give the same
 * answer, because the hash can't be computed from a rule.
 */
// TODO: Delete this function and its constants once pi's `getAllTools` returns the original names of MCP tools.
function matchesShortenedName(name: string, toolName: string): boolean {
	const isShortened = toolName.length === MAX_TOOL_NAME_LENGTH && HASH_SUFFIX.test(toolName);
	return isShortened && name.length > MAX_TOOL_NAME_LENGTH && name.startsWith(toolName.replace(HASH_SUFFIX, ""));
}

/** Returns whether an allow rule covers an MCP tool. A wildcard counts only after the name of a server. */
export function isMcpToolAllowed(rule: string, toolName: string): boolean {
	const name = normalizeName(rule);
	if (name.includes("*")) {
		return /^mcp__[^*]+__/.test(name) && matchesName(name, toolName);
	}
	// `mcp__server` covers the tools of that server. If more than one `__` follows, the server can have a longer name.
	const rest = toolName.startsWith(`${name}__`) ? toolName.slice(name.length + 2) : undefined;
	return name === toolName || (rest !== undefined && /^mcp__./.test(name) && !rest.includes("__"));
}

/** Returns whether a deny or ask rule matches an MCP tool. */
export function matchesMcpTool(rule: string, toolName: string): boolean {
	const name = normalizeName(rule);
	return (
		matchesName(name, toolName) ||
		matchesShortenedName(name, toolName) ||
		(/^mcp__./.test(name) && matchesName(`${name}__*`, toolName))
	);
}
