import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	createEditToolDefinition,
	createWriteToolDefinition,
	type EditOperations,
	type ExtensionAPI,
	type ExtensionContext,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { createTwoFilesPatch } from "diff";
import { findIde, reviewInIde } from "./ide-client.ts";

const STATUS_KEY = "ide-diff";

/**
 * What happened to one tool call's write, filled in by its operations and read after the tool returns.
 */
interface WriteOutcome {
	// Absolute path written; absent when the tool never reached writeFile.
	filePath?: string;
	// Contents the tool proposed.
	proposed?: string;
	// Contents written after review; differs from `proposed` when the user edited the diff.
	written?: string;
}

function normalizeEol(text: string): string {
	return text.replace(/\r\n/g, "\n");
}

/**
 * Puts back the BOM and CRLF endings of `proposed` that the IDE's LF-only document dropped from `returned`.
 */
function restoreEncoding(returned: string, proposed: string): string {
	const strip = (s: string) => normalizeEol(s.replace(/^\uFEFF/, ""));
	if (strip(returned) === strip(proposed)) {
		return proposed;
	}
	let result = returned;
	if (proposed.startsWith("\uFEFF") && !result.startsWith("\uFEFF")) {
		result = "\uFEFF" + result;
	}
	if (proposed.includes("\r\n") && !result.includes("\r\n")) {
		result = result.replace(/\n/g, "\r\n");
	}
	return result;
}

export default function (pi: ExtensionAPI) {
	let enabled = true;

	const plainWrite = async (filePath: string, content: string) => {
		await mkdir(path.dirname(filePath), { recursive: true });
		await writeFile(filePath, content, "utf-8");
	};

	function makeWriter(toolCallId: string, signal: AbortSignal | undefined, ctx: ExtensionContext, outcome: WriteOutcome) {
		return async (filePath: string, content: string) => {
			outcome.filePath = filePath;
			outcome.proposed = content;
			const ide = enabled ? findIde(filePath) : undefined;
			if (!ide) {
				await plainWrite(filePath, content);
				outcome.written = content;
				return;
			}
			const tabName = `[pi] ${path.basename(filePath)} (${toolCallId.slice(-4)})`;
			ctx.ui.setStatus(STATUS_KEY, `awaiting review in ${ide.ideName}: ${path.basename(filePath)}`);
			try {
				let verdict;
				try {
					// IntelliJ documents hold LF text only; restoreEncoding puts the BOM and CRLF back on accept.
					const shown = normalizeEol(content.replace(/^\uFEFF/, ""));
					verdict = await reviewInIde(ide, filePath, shown, tabName, signal);
				} catch (e) {
					if (signal?.aborted) {
						throw e;
					}
					ctx.ui.notify(`IDE review failed (${(e as Error).message}); writing ${path.basename(filePath)} directly`, "warning");
					await plainWrite(filePath, content);
					outcome.written = content;
					return;
				}
				if (verdict.kind === "rejected") {
					throw new Error("The user rejected this change in the IDE diff viewer. The file is unchanged.");
				}
				if (verdict.kind === "closed") {
					throw new Error(`The user closed the IDE diff without accepting it (${verdict.detail}). The file is unchanged.`);
				}
				const final = restoreEncoding(verdict.contents, content);
				await plainWrite(filePath, final);
				outcome.written = final;
			} finally {
				ctx.ui.setStatus(STATUS_KEY, undefined);
			}
		};
	}

	function userEditNote(outcome: WriteOutcome): string | undefined {
		if (outcome.written === undefined || outcome.proposed === undefined || outcome.filePath === undefined) {
			return undefined;
		}
		const before = normalizeEol(outcome.proposed);
		const after = normalizeEol(outcome.written);
		if (before === after) {
			return undefined;
		}
		const name = path.basename(outcome.filePath);
		const patch = createTwoFilesPatch(`${name} (proposed)`, `${name} (accepted)`, before, after, undefined, undefined, { context: 2 });
		return `The user edited your change in the IDE before accepting it. This patch takes your proposal to what is now on disk:\n${patch}`;
	}

	const cwd = process.cwd();
	const baseEdit = createEditToolDefinition(cwd);
	const baseWrite = createWriteToolDefinition(cwd);

	pi.registerTool({
		...baseEdit,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const outcome: WriteOutcome = {};
			const operations: EditOperations = {
				readFile: (p) => readFile(p),
				access: (p) => access(p),
				writeFile: makeWriter(toolCallId, signal, ctx, outcome),
			};
			const result = await createEditToolDefinition(cwd, { operations }).execute(toolCallId, params, signal, onUpdate, ctx);
			const note = userEditNote(outcome);
			return note ? { ...result, content: [...result.content, { type: "text", text: note }] } : result;
		},
	});

	pi.registerTool({
		...baseWrite,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const outcome: WriteOutcome = {};
			const operations: WriteOperations = {
				// The writer creates directories after the user accepts, so a rejected new file leaves none behind.
				mkdir: async () => {},
				writeFile: makeWriter(toolCallId, signal, ctx, outcome),
			};
			const result = await createWriteToolDefinition(cwd, { operations }).execute(toolCallId, params, signal, onUpdate, ctx);
			const note = userEditNote(outcome);
			return note ? { ...result, content: [...result.content, { type: "text", text: note }] } : result;
		},
	});

	pi.registerCommand("ide-diff", {
		description: "Review edits in the IDE diff viewer: on, off, or show status",
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "on" || arg === "off") {
				enabled = arg === "on";
			}
			const ide = findIde(ctx.cwd);
			const where = ide ? `${ide.ideName} on port ${ide.port} (${ide.flavor.name} plugin)` : "no IDE found for this directory";
			ctx.ui.notify(`IDE diff review ${enabled ? "on" : "off"}: ${where}`, "info");
		},
	});
}
