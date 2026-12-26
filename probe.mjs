// Probe the Claude Code JetBrains plugin's MCP server.
// node probe.mjs list                      -- initialize and list tools
// node probe.mjs diff <file> <newContents> -- call openDiff and wait for a verdict
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const dir = path.join(os.homedir(), ".claude", "ide");
const lockName = fs.readdirSync(dir).find((f) => f.endsWith(".lock"));
const port = Number(lockName.replace(".lock", ""));
const lock = JSON.parse(fs.readFileSync(path.join(dir, lockName), "utf8"));
console.error(`port ${port}, ide ${lock.ideName}, folders ${lock.workspaceFolders}`);

const ws = new WebSocket(`ws://127.0.0.1:${port}/`, "mcp", {
	headers: { "X-Claude-Code-Ide-Authorization": lock.authToken },
});
let nextId = 1;
const pending = new Map();
ws.on("message", (raw) => {
	const msg = JSON.parse(raw.toString());
	if (msg.id !== undefined && pending.has(msg.id)) {
		pending.get(msg.id)(msg);
		pending.delete(msg.id);
	} else if (msg.method === "ping" && msg.id !== undefined) {
		ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
	} else {
		console.error("<< notification", JSON.stringify(msg).slice(0, 300));
	}
});
ws.on("close", (code, reason) => console.error("closed", code, reason.toString()));
ws.on("error", (e) => console.error("error", e.message));

function request(method, params) {
	const id = nextId++;
	ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
	return new Promise((resolve) => pending.set(id, resolve));
}

await new Promise((r) => ws.once("open", r));
const init = await request("initialize", {
	protocolVersion: "2025-03-26",
	capabilities: {},
	clientInfo: { name: "pi-probe", version: "0.0.1" },
});
console.log("initialize:", JSON.stringify(init.result ?? init.error));
ws.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));

const [mode, file, contents] = process.argv.slice(2);
if (mode === "list") {
	const tools = await request("tools/list", {});
	for (const t of tools.result.tools) {
		console.log(`- ${t.name}: ${t.description}\n  ${JSON.stringify(t.inputSchema)}`);
	}
} else if (mode === "diff") {
	const abs = path.resolve(file);
	console.error("waiting for accept/reject in the IDE...");
	const res = await request("tools/call", {
		name: "openDiff",
		arguments: {
			old_file_path: abs,
			new_file_path: abs,
			new_file_contents: contents,
			tab_name: `pi probe: ${path.basename(abs)}`,
		},
	});
	console.log("openDiff:", JSON.stringify(res.result ?? res.error, null, 2));
}
ws.close();
