import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { type WebSocket, WebSocketServer } from "ws";

/** A diff that `MockIde` was asked to show. Assign `contents` to edit the right side. */
export interface MockDiff {
	tabName: string;
	contents: string;
	accept(): void;
	reject(): void;
}

/**
 * An IDE window with the plugin installed: it writes a lock file, and serves `openDiff`, `close_tab` and
 * `resolve_diff`.
 */
export class MockIde {
	readonly closedTabs: string[] = [];
	private readonly server: WebSocketServer;
	private readonly lockFile: string;
	private readonly openDiffs = new Map<string, MockDiff>();
	private readonly unclaimedDiffs: MockDiff[] = [];
	private readonly diffWaiters: ((diff: MockDiff) => void)[] = [];
	private frozen = false;

	private constructor(server: WebSocketServer, lockDir: string, workspaceFolder: string) {
		this.server = server;
		const { port } = server.address() as AddressInfo;
		this.lockFile = path.join(lockDir, `${port}.lock`);
		fs.mkdirSync(lockDir, { recursive: true });
		fs.writeFileSync(
			this.lockFile,
			JSON.stringify({ workspaceFolders: [workspaceFolder], pid: process.pid, ideName: "Mock IDE", transport: "ws", authToken: "token" }),
		);
		server.on("connection", (socket) => socket.on("message", (data) => this.handleMessage(socket, JSON.parse(data.toString()))));
	}

	static async start(lockDir: string, workspaceFolder: string): Promise<MockIde> {
		const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		await new Promise((resolve) => server.once("listening", resolve));
		return new MockIde(server, lockDir, workspaceFolder);
	}

	/** Returns the next diff the extension opens, waiting for it if necessary. */
	nextDiff(): Promise<MockDiff> {
		const diff = this.unclaimedDiffs.shift();
		return diff ? Promise.resolve(diff) : new Promise((resolve) => this.diffWaiters.push(resolve));
	}

	/** Drops every connection without a verdict, as when the IDE crashes. */
	crash(): void {
		for (const socket of this.server.clients) {
			socket.terminate();
		}
	}

	/** Stops answering without disconnecting, as when the IDE's UI thread is stuck. */
	freeze(): void {
		this.frozen = true;
	}

	/** Refuses new connections while the lock file still exists, as after the IDE was killed. */
	refuseConnections(): void {
		this.server.close();
	}

	stop(): void {
		fs.rmSync(this.lockFile, { force: true });
		this.crash();
		this.server.close();
	}

	private handleMessage(socket: WebSocket, message: { id?: number; method: string; params: any }): void {
		if (this.frozen) {
			return;
		}
		const { id, method, params } = message;
		const sendResult = (result: object) => socket.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
		const sendTexts = (...texts: string[]) => sendResult({ content: texts.map((text) => ({ type: "text", text })) });

		if (method === "initialize") {
			sendResult({});
		} else if (method === "tools/call") {
			const tabName: string = params.arguments.tab_name;
			switch (params.name) {
				case "openDiff":
					this.showDiff({
						tabName,
						// IntelliJ documents hold LF line breaks only.
						contents: params.arguments.new_file_contents.replace(/\r\n?/g, "\n"),
						accept() {
							sendTexts("FILE_SAVED", this.contents);
						},
						reject: () => sendTexts("DIFF_REJECTED"),
					});
					break;
				case "resolve_diff": {
					const diff = this.openDiffs.get(tabName)!;
					sendTexts("RESOLVED");
					params.arguments.verdict === "accept" ? diff.accept() : diff.reject();
					break;
				}
				case "close_tab":
					this.closedTabs.push(tabName);
					sendTexts("OK");
					break;
			}
		}
	}

	private showDiff(diff: MockDiff): void {
		this.openDiffs.set(diff.tabName, diff);
		const waiter = this.diffWaiters.shift();
		if (waiter) {
			waiter(diff);
		} else {
			this.unclaimedDiffs.push(diff);
		}
	}
}
