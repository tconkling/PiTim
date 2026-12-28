/** Returns a rule's name in the form that pi gives MCP tools, with its wildcards. */
function normalizeName(rule: string): string {
	return rule.replace(/[^A-Za-z0-9_*]/g, "_");
}

function matchesName(name: string, toolName: string): boolean {
	return new RegExp(`^${name.replaceAll("*", ".*")}$`).test(toolName);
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
	return matchesName(name, toolName) || (/^mcp__./.test(name) && matchesName(`${name}__*`, toolName));
}
