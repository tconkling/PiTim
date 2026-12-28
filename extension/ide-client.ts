import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

/**
 * One kind of IDE plugin that pi can talk to: where its lock files live, which env var names the port of the window
 * that owns the current terminal, and which header carries the auth token.
 */
interface IdeFlavor {
	name: string;
	lockDir: string;
	portEnvVar: string;
	authHeader: string;
}

/**
 * A running IDE window found through its lock file.
 */
export interface IdeEndpoint {
	flavor: IdeFlavor;
	port: number;
	authToken: string;
	ideName: string;
	workspaceFolders: string[];
}

/**
 * Outcome of a diff review.
 */
export type ReviewVerdict =
	| { kind: "accepted"; contents: string }
	| { kind: "rejected" }
	| { kind: "closed"; detail: string };

// The pi plugin goes first so it wins once installed; the Claude Code plugin speaks the same tool protocol.
const FLAVORS: IdeFlavor[] = [
	{
		name: "pi",
		lockDir: path.join(os.homedir(), ".pi", "ide"),
		portEnvVar: "PI_IDE_PORT",
		authHeader: "X-Pi-Ide-Authorization",
	},
	{
		name: "claude",
		lockDir: path.join(os.homedir(), ".claude", "ide"),
		portEnvVar: "CLAUDE_CODE_SSE_PORT",
		authHeader: "X-Claude-Code-Ide-Authorization",
	},
];

const CONNECT_TIMEOUT_MS = 3000;

function isPidAlive(pid: unknown): boolean {
	if (typeof pid !== "number") {
		return true;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readLock(flavor: IdeFlavor, port: number): IdeEndpoint | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(path.join(flavor.lockDir, `${port}.lock`), "utf8"));
		if (raw.transport !== undefined && raw.transport !== "ws") {
			return undefined;
		}
		if (!isPidAlive(raw.pid) || typeof raw.authToken !== "string") {
			return undefined;
		}
		return {
			flavor,
			port,
			authToken: raw.authToken,
			ideName: raw.ideName ?? "IDE",
			workspaceFolders: Array.isArray(raw.workspaceFolders) ? raw.workspaceFolders : [],
		};
	} catch {
		return undefined;
	}
}

function contains(folder: string, file: string): boolean {
	const rel = path.relative(folder, file);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Finds the IDE window to review edits to `filePath`: the window that owns this terminal if it has the file, else the
 * window whose workspace folder holds the file most specifically.
 */
export function findIde(filePath: string): IdeEndpoint | undefined {
	for (const flavor of FLAVORS) {
		const envPort = Number(process.env[flavor.portEnvVar]);
		if (envPort > 0) {
			const endpoint = readLock(flavor, envPort);
			if (endpoint && endpoint.workspaceFolders.some((f) => contains(f, filePath))) {
				return endpoint;
			}
		}
	}
	let best: { endpoint: IdeEndpoint; depth: number } | undefined;
	for (const flavor of FLAVORS) {
		let names: string[];
		try {
			names = fs.readdirSync(flavor.lockDir);
		} catch {
			continue;
		}
		for (const name of names) {
			const port = Number(name.replace(/\.lock$/, ""));
			if (!name.endsWith(".lock") || !(port > 0)) {
				continue;
			}
			const endpoint = readLock(flavor, port);
			if (!endpoint) {
				continue;
			}
			for (const folder of endpoint.workspaceFolders) {
				const depth = path.resolve(folder).length;
				if (contains(folder, filePath) && (!best || depth > best.depth)) {
					best = { endpoint, depth };
				}
			}
		}
	}
	return best?.endpoint;
}

/**
 * MCP client over one WebSocket connection to an IDE.
 */
class IdeConnection {
	private ws: WebSocket;
	private nextId = 1;
	private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
	private closedError: Error | undefined;

	private constructor(ws: WebSocket) {
		this.ws = ws;
		ws.on("message", (raw) => this.handleMessage(raw.toString()));
		ws.on("close", () => this.failAll(new Error("IDE connection closed")));
		ws.on("error", (e) => this.failAll(e));
	}

	static async open(endpoint: IdeEndpoint): Promise<IdeConnection> {
		const ws = new WebSocket(`ws://127.0.0.1:${endpoint.port}/`, "mcp", {
			headers: { [endpoint.flavor.authHeader]: endpoint.authToken },
			handshakeTimeout: CONNECT_TIMEOUT_MS,
		});
		await new Promise<void>((resolve, reject) => {
			ws.once("open", () => resolve());
			ws.once("error", reject);
		});
		const conn = new IdeConnection(ws);
		await conn.request("initialize", {
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "pi-jetbrains-diff", version: "0.1.0" },
		});
		conn.notify("notifications/initialized", {});
		return conn;
	}

	request(method: string, params: unknown): Promise<any> {
		if (this.closedError) {
			return Promise.reject(this.closedError);
		}
		const id = this.nextId++;
		this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
		return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
	}

	notify(method: string, params: unknown): void {
		this.ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
	}

	close(): void {
		this.ws.close();
	}

	private handleMessage(text: string): void {
		let msg: any;
		try {
			msg = JSON.parse(text);
		} catch {
			return;
		}
		if (msg.method !== undefined) {
			// The server pings while a diff waits, and gives up on a client that doesn't answer.
			if (msg.id !== undefined) {
				const reply = msg.method === "ping"
					? { jsonrpc: "2.0", id: msg.id, result: {} }
					: { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
				this.ws.send(JSON.stringify(reply));
			}
			return;
		}
		const waiter = this.pending.get(msg.id);
		if (!waiter) {
			return;
		}
		this.pending.delete(msg.id);
		if (msg.error) {
			waiter.reject(new Error(msg.error.message ?? "IDE request failed"));
		} else {
			waiter.resolve(msg.result);
		}
	}

	private failAll(error: Error): void {
		this.closedError ??= error;
		for (const waiter of this.pending.values()) {
			waiter.reject(error);
		}
		this.pending.clear();
	}
}

/**
 * A diff open in the IDE. [verdict] settles when the user answers in the IDE or through [answer].
 */
export interface IdeReview {
	verdict: Promise<ReviewVerdict>;
	/**
	 * Answers the diff from pi. With the pi plugin an accepted diff still returns what the IDE holds, including edits
	 * made there; with the Claude Code plugin the tab is closed and an accept returns `proposed`.
	 */
	answer(accept: boolean): Promise<void>;
}

function verdictFrom(result: any, proposed: string): ReviewVerdict {
	const texts: string[] = (result?.content ?? []).map((c: any) => (typeof c?.text === "string" ? c.text : ""));
	if (result?.isError) {
		throw new Error(`IDE could not show the diff: ${texts.join(" ")}`);
	}
	if (texts[0] === "FILE_SAVED") {
		return { kind: "accepted", contents: texts[1] ?? proposed };
	}
	if (texts[0] === "DIFF_REJECTED") {
		return { kind: "rejected" };
	}
	return { kind: "closed", detail: texts.join(" ").slice(0, 200) };
}

/**
 * Shows `proposed` against the file on disk in the IDE's diff viewer. The verdict comes from the IDE or from
 * [IdeReview.answer]. Closes the tab and rejects with "Operation aborted" when `signal` fires.
 */
export async function openReview(endpoint: IdeEndpoint, filePath: string, proposed: string, tabName: string, signal: AbortSignal | undefined): Promise<IdeReview> {
	const conn = await IdeConnection.open(endpoint);
	let canResolve = false;
	try {
		const tools = await conn.request("tools/list", {});
		canResolve = (tools?.tools ?? []).some((t: any) => t?.name === "resolve_diff");
	} catch {
		// An IDE without tools/list still has openDiff and close_tab.
	}
	const closeTab = () => conn.request("tools/call", { name: "close_tab", arguments: { tab_name: tabName } }).catch(() => {});
	const onAbort = () => {
		closeTab().finally(() => conn.close());
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	let answered: ((v: ReviewVerdict) => void) | undefined;
	const answeredInPi = new Promise<ReviewVerdict>((resolve) => (answered = resolve));
	const diff = conn
		.request("tools/call", {
			name: "openDiff",
			arguments: { old_file_path: filePath, new_file_path: filePath, new_file_contents: proposed, tab_name: tabName },
		})
		.then((result) => verdictFrom(result, proposed));
	const aborted = new Promise<never>((_, reject) => {
		if (signal?.aborted) {
			onAbort();
			reject(new Error("Operation aborted"));
		}
		signal?.addEventListener("abort", () => reject(new Error("Operation aborted")), { once: true });
	});
	let settled = false;
	const verdict = Promise.race([diff, answeredInPi, aborted]).finally(() => {
		settled = true;
		signal?.removeEventListener("abort", onAbort);
		if (!signal?.aborted) {
			conn.close();
		}
	});
	// Callers may never await the losing promises.
	diff.catch(() => {});
	aborted.catch(() => {});

	return {
		verdict,
		async answer(accept: boolean) {
			if (canResolve) {
				try {
					const result = await conn.request("tools/call", { name: "resolve_diff", arguments: { tab_name: tabName, verdict: accept ? "accept" : "reject" } });
					if (result?.content?.[0]?.text === "RESOLVED") {
						return; // openDiff answers with the verdict
					}
				} catch {
					// The connection closes once openDiff has answered, possibly before resolve_diff's reply arrives.
				}
			}
			if (settled) {
				return;
			}
			answered!(accept ? { kind: "accepted", contents: proposed } : { kind: "rejected" });
			await closeTab();
		},
	};
}
