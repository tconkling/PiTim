import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isValidPattern } from "./path-rules.ts";
import { parseRule, type PermissionRule, type PermissionRules, RULE_NAMES } from "./permissions.ts";

const RULE_FILE_NAME = "permissions.json";

const RULE_KINDS = ["allow", "ask", "deny"] as const satisfies (keyof PermissionRules)[];

/** Where a rule applies: in the repository that pi runs in, or everywhere. */
export type RuleScope = "repository" | "general";

export interface LoadedRules {
	rules: PermissionRules;
	// Problems the user needs to know about, such as deny rules that have no effect.
	warnings: string[];
}

/** The git repository that pi runs in. */
interface Repository {
	// In a worktree, that's the root of the main checkout.
	root: string;
	// The path of the repository's own rule file, whether it exists or not.
	ruleFile: string;
}

/** Returns what git prints, or undefined if it fails. */
function runGit(cwd: string, ...args: string[]): string | undefined {
	const { status, stdout } = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
	return status === 0 ? stdout.trim() : undefined;
}

/** Returns the closest directory with a `.git` entry, starting from `cwd` and going up. */
function findGitEntryDir(cwd: string): string | undefined {
	let directory = cwd;
	while (!fs.existsSync(path.join(directory, ".git"))) {
		const parent = path.dirname(directory);
		if (parent === directory) {
			return undefined;
		}
		directory = parent;
	}
	return directory;
}

/** Returns the root of the repository that contains `cwd`. In a worktree, that's the root of the main checkout. */
function findRepositoryRoot(cwd: string): string | undefined {
	const gitDir = runGit(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
	if (gitDir === undefined) {
		// Git also fails inside a repository, for example if it isn't installed or another user owns the repository.
		return findGitEntryDir(cwd);
	}
	// A submodule's git directory is inside that of the repository around it.
	return path.basename(gitDir) === ".git" ? path.dirname(gitDir) : runGit(cwd, "rev-parse", "--show-toplevel");
}

/** Returns why a deny or ask rule has no effect in pi, or undefined if it works. */
function getProblem(text: string, rule: PermissionRule | undefined): string | undefined {
	if (rule === undefined) {
		return "it isn't written as Tool or Tool(pattern)";
	}
	const { toolName, pattern } = rule;
	if (pattern === undefined) {
		const isKnown = Object.values(RULE_NAMES).some((names) => names.includes(toolName));
		// Claude Code's own tools start with a capital letter. Other names can belong to tools that load later.
		return /^[A-Z]/.test(toolName) && !toolName.includes("*") && !isKnown ? "pi has no such tool" : undefined;
	}
	switch (toolName) {
		case "Bash":
			return /^(command|description|run_in_background|timeout)\s*:(?!\*$)/.test(pattern) ? "rules for parameters aren't supported" : undefined;
		case "Edit":
		case "Read":
			if (pattern.startsWith("!")) {
				return "exceptions aren't supported";
			}
			return isValidPattern(pattern)
				? undefined
				: "its brackets aren't a valid character range. To match a name with brackets, write \\[ and \\]";
		case "Write":
			return `use ${text.trim().replace("Write", "Edit")} instead`;
		case "Glob":
		case "Grep":
		case "LS":
			return `use ${text.trim().replace(toolName, "Read")} instead`;
		default:
			return `patterns for ${toolName} aren't supported`;
	}
}

/** Reads the permission rules that apply in a directory: the general ones, and those of the repository around it. */
export class RuleFiles {
	/** The rule files, whether they exist or not. */
	readonly paths: string[];
	private readonly generalFile = path.join(getAgentDir(), RULE_FILE_NAME);
	private readonly repository: Repository | undefined;
	// The directory that path patterns start from. In a worktree, that's its own root, because pi changes the files there.
	private readonly patternDir: string;
	private loaded: { stamp: string; result: LoadedRules } | undefined;

	constructor(cwd: string) {
		const root = findRepositoryRoot(cwd);
		this.repository = root === undefined ? undefined : { root, ruleFile: path.join(root, CONFIG_DIR_NAME, RULE_FILE_NAME) };
		this.patternDir = findGitEntryDir(cwd) ?? cwd;
		this.paths = this.repository === undefined ? [this.generalFile] : [this.generalFile, this.repository.ruleFile];
	}

	/** Returns the current rules. Reads the files again if any of them has changed. */
	load(): LoadedRules {
		const stamp = this.paths.map(getStamp).join();
		if (this.loaded?.stamp !== stamp) {
			this.loaded = { stamp, result: this.read() };
		}
		return this.loaded.result;
	}

	/** Returns the name of the repository, or undefined if allow rules saved in its file wouldn't apply. */
	getSavableRepositoryName(): string | undefined {
		return this.repository === undefined || isSupplied(this.repository) ? undefined : path.basename(this.repository.root);
	}

	/** Adds allow rules to a file. Throws if the file isn't valid, or if there's no repository to save them for. */
	saveAllowRules(texts: string[], scope: RuleScope): void {
		const ruleFile = scope === "general" ? this.generalFile : this.repository!.ruleFile;
		const { allow } = readLists(ruleFile);
		const source = fs.existsSync(ruleFile) ? fs.readFileSync(ruleFile, "utf8") : "{}\n";
		const lists = { ...JSON.parse(source), allow: [...allow, ...texts] };
		const indent = /^[ \t]+/m.exec(source)?.[0] ?? "  ";
		fs.mkdirSync(path.dirname(ruleFile), { recursive: true });
		fs.writeFileSync(ruleFile, JSON.stringify(lists, null, indent) + (source.endsWith("\n") ? "\n" : ""));
	}

	private read(): LoadedRules {
		const rules: PermissionRules = { allow: [], ask: [], deny: [] };
		const warnings: string[] = [];
		for (const filePath of this.paths) {
			let lists: Record<keyof PermissionRules, string[]>;
			try {
				lists = readLists(filePath);
			} catch (e) {
				warnings.push(`None of the permission rules in ${filePath} apply: ${(e as Error).message}`);
				continue;
			}
			const parse = (text: string) => parseRule(text, this.patternDir);
			for (const kind of ["ask", "deny"] as const) {
				for (const text of lists[kind]) {
					const rule = parse(text);
					const problem = getProblem(text, rule);
					if (problem !== undefined) {
						warnings.push(`The ${kind} rule ${text} in ${filePath} has no effect in pi: ${problem}.`);
					} else {
						rules[kind].push(rule!);
					}
				}
			}
			// An allow rule that pi can't apply needs no warning, because the call asks.
			const allowRules = lists.allow.map(parse).filter((rule) => rule !== undefined);
			// A cloned repository could otherwise allow its own commands.
			const isIgnored = allowRules.length > 0 && filePath === this.repository?.ruleFile && isSupplied(this.repository);
			if (isIgnored) {
				warnings.push(`The allow rules in ${filePath} don't apply, because git tracks the file or can't tell whether it does.`);
			} else {
				rules.allow.push(...allowRules);
			}
		}
		return { rules, warnings };
	}

}

/** Returns whether a repository's rule file came with the repository instead of being the user's own. */
function isSupplied({ root, ruleFile }: Repository): boolean {
	const configDir = path.dirname(ruleFile);
	if (fs.lstatSync(configDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
		return true;
	}
	const trackedNames = runGit(root, "ls-files", "-z", "--", `:(icase)${CONFIG_DIR_NAME}`)?.split("\0").filter((name) => name !== "");
	if (trackedNames === undefined) {
		// If git fails, the file counts as supplied.
		return true;
	}
	// Files are compared instead of names, because the file system can open a file under a name that git doesn't track.
	// Git lists a submodule as its directory, without the files in it.
	const suppliedPaths = [configDir, ruleFile];
	return trackedNames.some((name) => suppliedPaths.some((supplied) => isSameFile(supplied, path.join(root, name))));
}

/** Returns whether two paths lead to the same existing file or directory. */
function isSameFile(a: string, b: string): boolean {
	const [statsA, statsB] = [a, b].map((filePath) => fs.statSync(filePath, { bigint: true, throwIfNoEntry: false }));
	return statsA !== undefined && statsB !== undefined && statsA.dev === statsB.dev && statsA.ino === statsB.ino;
}

/** Returns a string that changes when a file does. */
function getStamp(filePath: string): string {
	const stats = fs.statSync(filePath, { throwIfNoEntry: false });
	return stats === undefined ? "" : `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
}

/** Returns the rules in a rule file, as written. Throws if the file isn't valid. */
function readLists(filePath: string): Record<keyof PermissionRules, string[]> {
	if (!fs.existsSync(filePath)) {
		return { allow: [], ask: [], deny: [] };
	}
	const lists: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
	if (typeof lists !== "object" || lists === null || Array.isArray(lists)) {
		throw new Error("the file doesn't contain a JSON object");
	}
	const unknownKey = Object.keys(lists).find((key) => !(RULE_KINDS as readonly string[]).includes(key));
	if (unknownKey !== undefined) {
		throw new Error(`"${unknownKey}" isn't one of the lists ${RULE_KINDS.join(", ")}`);
	}
	const getList = (kind: keyof PermissionRules): string[] => {
		const list: unknown = (lists as Partial<Record<keyof PermissionRules, unknown>>)[kind] ?? [];
		if (!Array.isArray(list) || !list.every((text) => typeof text === "string")) {
			throw new Error(`${kind} isn't a list of strings`);
		}
		return list;
	};
	return { allow: getList("allow"), ask: getList("ask"), deny: getList("deny") };
}
