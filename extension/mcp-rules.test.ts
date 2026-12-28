import assert from "node:assert/strict";
import { test } from "node:test";
import { isMcpToolAllowed, matchesMcpTool } from "./mcp-rules.ts";

/** A rule can name one tool, a server, or tools of a server by wildcard. */
test("allow rules cover the tools they name", () => {
	for (const rule of ["mcp__github__get_issue", "mcp__github", "mcp__github__*", "mcp__github__get_*"]) {
		assert.equal(isMcpToolAllowed(rule, "mcp__github__get_issue"), true, rule);
	}
	for (const rule of ["mcp__github__get", "mcp__git", "mcp__gitlab__*", "mcp__github__list_*"]) {
		assert.equal(isMcpToolAllowed(rule, "mcp__github__get_issue"), false, rule);
	}
});

/** An allow rule has to name its server, so that it can't cover servers added later. */
test("allow rules with a wildcard before the tool name cover nothing", () => {
	for (const rule of ["*", "mcp__*", "mcp__git*", "mcp__*__get_issue"]) {
		assert.equal(isMcpToolAllowed(rule, "mcp__github__get_issue"), false, rule);
	}
});

/** `mcp__reports__v2__list` could belong to the server `reports` or `reports__v2`. */
test("a server's name covers a tool of a longer name only in deny and ask rules", () => {
	assert.equal(isMcpToolAllowed("mcp__reports", "mcp__reports__v2__list"), false);
	assert.equal(isMcpToolAllowed("mcp__reports__v2__*", "mcp__reports__v2__list"), true);
	assert.equal(matchesMcpTool("mcp__reports", "mcp__reports__v2__list"), true);
});

test("deny and ask rules can have a wildcard anywhere", () => {
	for (const rule of ["*", "mcp__*", "mcp__*__get_issue", "mcp__github", "mcp__github__get_issue"]) {
		assert.equal(matchesMcpTool(rule, "mcp__github__get_issue"), true, rule);
	}
	for (const rule of ["mcp__gitlab", "mcp__*__get", "mcp__git"]) {
		assert.equal(matchesMcpTool(rule, "mcp__github__get_issue"), false, rule);
	}
});

/** Claude Code keeps hyphens in the names of MCP tools, and pi replaces them. */
test("a rule with a hyphen matches pi's name for the tool", () => {
	assert.equal(isMcpToolAllowed("mcp__my-server__*", "mcp__my_server__list_all"), true);
	assert.equal(matchesMcpTool("mcp__my-server__list-all", "mcp__my_server__list_all"), true);
});

/** Pi cuts off a name over 64 characters and adds a hash. Only rules that restrict match without the part cut off. */
test("a deny or ask rule matches a tool whose name pi shortens", () => {
	const toolName = "mcp__claude_ai_Google_Calendar_Workspace__delete_all_ev_64981472";
	const rule = "mcp__claude_ai_Google_Calendar_Workspace__delete_all_events_in_a_calendar_range";
	assert.equal(matchesMcpTool(rule, toolName), true);
	assert.equal(isMcpToolAllowed(rule, toolName), false);
	assert.equal(matchesMcpTool("mcp__claude_ai_Google_Calendar_Workspace__create_all_events_in_a_calendar_range", toolName), false);
});
