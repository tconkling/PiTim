import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isValidPattern } from "./path-rules.ts";
import { parseRule, type PermissionRule, type PermissionRules, RULE_NAMES } from "./permissions.ts";

export interface LoadedRules {
	rules: PermissionRules;
	// Problems the user needs to know about, such as deny rules that have no effect.
	warnings: string[];
}

/** A Claude Code settings file. */
interface SettingsFile {
	path: string;
	// The directory that `/path` patterns in the file start from.
	patternDir: string;
	// Whether the file can come with a repository, so its allow rules need the user's trust.
	isFromRepository(): boolean;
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

/** Reads the permission rules that apply in a directory from Claude Code's settings files. */
export class RuleFiles {
	/** The settings files, whether they exist or not. */
	readonly paths: string[];
	/** Where Claude Code stores which projects the user trusts. */
	readonly trustFile = path.join(os.homedir(), ".claude.json");
	private readonly files: SettingsFile[];
	private readonly localFile: SettingsFile;
	private readonly isInRepository: boolean;
	// The directory that Claude Code stores the user's trust for.
	private readonly trustedDir: string;
	private loaded: { stamp: string; result: LoadedRules } | undefined;

	constructor(cwd: string) {
		const claudeDir = path.join(os.homedir(), ".claude");
		const root = findRepositoryRoot(cwd);
		// These are the cases in which Claude Code keeps the local file next to the project's file.
		const isLocalInCwd = root === undefined || root === os.homedir() || process.platform === "win32";
		const localDir = isLocalInCwd ? cwd : root;
		this.isInRepository = root !== undefined;
		this.trustedDir = root ?? cwd;
		this.localFile = {
			path: path.join(localDir, ".claude", "settings.local.json"),
			patternDir: cwd,
			isFromRepository: () => this.isInRepository && this.isSupplied(localDir),
		};
		this.files = [
			{ path: path.join(claudeDir, "settings.json"), patternDir: claudeDir, isFromRepository: () => false },
			{ path: path.join(cwd, ".claude", "settings.json"), patternDir: cwd, isFromRepository: () => true },
			this.localFile,
		];
		// In the home directory, the project's file is the user's own.
		this.files = this.files.filter((file, i) => this.files.findIndex((other) => other.path === file.path) === i);
		this.paths = this.files.map((file) => file.path);
	}

	/** Returns the current rules. Reads the files again if any of them has changed. */
	load(): LoadedRules {
		const stamp = [...this.paths, this.trustFile].map(getStamp).join();
		if (this.loaded?.stamp !== stamp) {
			this.loaded = { stamp, result: this.read() };
		}
		return this.loaded.result;
	}

	/** Returns whether allow rules can be saved for this project and would then apply. */
	canSaveRules(): boolean {
		return this.isInRepository && (!this.localFile.isFromRepository() || this.isTrusted());
	}

	/** Adds allow rules to the project's local settings file. Throws if the file isn't valid. */
	saveAllowRules(texts: string[]): void {
		const { path: filePath } = this.localFile;
		const { allow } = readLists(filePath);
		const source = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "{}\n";
		const settings = JSON.parse(source);
		settings.permissions = { ...settings.permissions, allow: [...allow, ...texts] };
		const indent = /^[ \t]+/m.exec(source)?.[0] ?? "  ";
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, JSON.stringify(settings, null, indent) + (source.endsWith("\n") ? "\n" : ""));
	}

	private read(): LoadedRules {
		const rules: PermissionRules = { allow: [], ask: [], deny: [] };
		const warnings: string[] = [];
		for (const file of this.files) {
			let lists: Record<keyof PermissionRules, string[]>;
			try {
				lists = readLists(file.path);
			} catch (e) {
				warnings.push(`None of the permission rules in ${file.path} apply: ${(e as Error).message}`);
				continue;
			}
			const parse = (text: string) => parseRule(text, file.patternDir);
			for (const kind of ["ask", "deny"] as const) {
				for (const text of lists[kind]) {
					const rule = parse(text);
					const problem = getProblem(text, rule);
					if (problem !== undefined) {
						warnings.push(`The ${kind} rule ${text} in ${file.path} has no effect in pi: ${problem}.`);
					} else {
						rules[kind].push(rule!);
					}
				}
			}
			// An allow rule that pi can't apply needs no warning, because the call asks.
			const allowRules = lists.allow.map(parse).filter((rule) => rule !== undefined);
			if (allowRules.length > 0 && (!file.isFromRepository() || this.isTrusted())) {
				rules.allow.push(...allowRules);
			}
		}
		return { rules, warnings };
	}

	/** Returns whether the user accepted Claude Code's trust dialog for this project. */
	private isTrusted(): boolean {
		try {
			return JSON.parse(fs.readFileSync(this.trustFile, "utf8")).projects?.[this.trustedDir]?.hasTrustDialogAccepted === true;
		} catch {
			return false;
		}
	}

	/** Returns whether the local settings file came with the repository instead of being the user's own. */
	private isSupplied(localDir: string): boolean {
		const claudeDir = path.join(localDir, ".claude");
		if (fs.lstatSync(claudeDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
			return true;
		}
		const trackedNames = runGit(localDir, "ls-files", "-z", "--", ":(icase).claude")?.split("\0").filter((name) => name !== "");
		if (trackedNames === undefined) {
			// If git fails, the file counts as supplied.
			return true;
		}
		// Files are compared instead of names, because the file system can open a file under a name that git doesn't track.
		// Git lists a submodule as its directory, without the files in it.
		const suppliedPaths = [claudeDir, path.join(claudeDir, "settings.local.json")];
		return trackedNames.some((name) => suppliedPaths.some((supplied) => isSameFile(supplied, path.join(localDir, name))));
	}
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

/** Returns the rules in a settings file, as written. Throws if the file isn't valid. */
function readLists(filePath: string): Record<keyof PermissionRules, string[]> {
	if (!fs.existsSync(filePath)) {
		return { allow: [], ask: [], deny: [] };
	}
	const permissions = JSON.parse(fs.readFileSync(filePath, "utf8"))?.permissions ?? {};
	const getList = (kind: keyof PermissionRules): string[] => {
		const list: unknown = permissions[kind] ?? [];
		if (!Array.isArray(list) || !list.every((text) => typeof text === "string")) {
			throw new Error(`permissions.${kind} isn't a list of strings`);
		}
		return list;
	};
	return { allow: getList("allow"), ask: getList("ask"), deny: getList("deny") };
}
