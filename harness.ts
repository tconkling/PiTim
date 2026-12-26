// Drives the overridden edit/write tools the way pi does, against the live IDE.
import fs from "node:fs";
import ext from "./extension/index.ts";

const tools: Record<string, any> = {};
ext({ registerTool: (t: any) => (tools[t.name] = t), registerCommand: () => {} } as any);
const ctx: any = {
	cwd: "/Users/tim/export/the_hunt/TheHuntGame",
	ui: { setStatus: (k: string, v: string) => console.log(`[status] ${v ?? "(cleared)"}`), notify: (m: string, l: string) => console.log(`[notify ${l}] ${m}`) },
};
const dir = "/Users/tim/export/the_hunt/TheHuntGame/Temp/pi-harness";
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

async function run(label: string, fn: () => Promise<any>) {
	console.log(`\n=== ${label}`);
	try {
		const r = await fn();
		console.log("result:", r.content.map((c: any) => c.text).join("\n"));
	} catch (e) {
		console.log("threw:", (e as Error).message);
	}
}

const crlf = `${dir}/Crlf.cs`;
fs.writeFileSync(crlf, "\uFEFFclass A\r\n{\r\n    int x;\r\n}\r\n");
await run("1 CRLF+BOM edit: type a line, then accept", () =>
	tools.edit.execute("call_0001", { path: crlf, edits: [{ oldText: "int x;", newText: "int x = 1;" }] }, undefined, undefined, ctx));
console.log("on disk:", JSON.stringify(fs.readFileSync(crlf, "utf8")));

await run("2 new file via write: accept", () =>
	tools.write.execute("call_0002", { path: `${dir}/sub/New.txt`, content: "brand new\n" }, undefined, undefined, ctx));
console.log("exists:", fs.existsSync(`${dir}/sub/New.txt`), fs.existsSync(`${dir}/sub/New.txt`) ? JSON.stringify(fs.readFileSync(`${dir}/sub/New.txt`, "utf8")) : "");

await run("3 edit: close the tab without choosing", () =>
	tools.edit.execute("call_0003", { path: crlf, edits: [{ oldText: "class A", newText: "class B" }] }, undefined, undefined, ctx));
console.log("on disk:", JSON.stringify(fs.readFileSync(crlf, "utf8")));
