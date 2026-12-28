import { isReadOnly } from "./read-only-bash.ts";
import { type ShellCommand, splitCommandLine } from "./shell-command.ts";

// The functions here take the patterns of `Bash` rules: the text in the parentheses, or `EVERY_COMMAND`.

/** The pattern of `Bash(*)`, which means the same as `Bash`. */
export const EVERY_COMMAND = "*";

/** Programs that run the command in their arguments, but that Claude Code doesn't remove before matching. */
const EXEC_WRAPPERS = new Set(["flock", "ionice", "setsid", "watch"]);

/** Options of `find` that run commands, delete or write files, or read the paths to search from a file. */
const FIND_ACTION = /^-(exec|ok|delete|rm|fprint|fls|files0-from)/;

/**
 * Programs whose first argument is a subcommand, with the subcommands that have one of their own. "*" stands for all of
 * them.
 */
const SUBCOMMANDS: Record<string, string[]> = {
	brew: ["services"],
	cargo: [],
	docker: ["compose", "container", "image", "network", "volume"],
	dotnet: ["tool"],
	gh: ["*"],
	git: ["remote", "stash", "submodule", "worktree"],
	go: ["mod"],
	npm: ["run", "run-script"],
	pnpm: ["run"],
	task: [],
	yarn: ["run"],
};

/** Subcommands that run any program, so a wildcard after them would allow everything. */
const EXEC_SUBCOMMANDS = new Set([
	"bisect",
	"difftool",
	"dlx",
	"exec",
	"explore",
	"filter-branch",
	"foreach",
	"node",
	"ruby",
	"run",
	"sh",
	"workspace",
	"x",
]);

/** The most rules that one answer saves. More are hard to check at a glance. */
const MAX_SAVED_RULES = 5;

const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;

/** Returns whether a pattern matches a command. `*` matches any text. */
function matchesPattern(pattern: string, text: string): boolean {
	const glob = pattern.replace(/:\*$/, " *");
	// ` *` at the end also matches the command without arguments, if there's no other wildcard.
	const hasOptionalArguments = glob.endsWith(" *") && glob.indexOf("*") === glob.length - 1;
	const toSource = (part: string) => part.split("*").map((literal) => literal.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join(".*");
	const source = hasOptionalArguments ? `${toSource(glob.slice(0, -2))}(?: .*)?` : toSource(glob);
	return new RegExp(`^${source}$`, "s").test(text);
}

/** Returns how many of the words are a wrapper such as `timeout 30`, which runs the command after it. */
function countWrapperWords(words: string[]): number {
	let count = 0;
	switch (words[0]) {
		case "builtin":
		case "noglob":
		case "nohup":
		case "xargs":
			count = 1;
			break;
		case "command":
		case "time":
			count = words[1] === "-p" ? 2 : 1;
			break;
		case "nice":
			if (words[1] === "-n") {
				count = 3;
			} else {
				count = /^(-n?-?\d+|--adjustment=.*)$/.test(words[1] ?? "") ? 2 : 1;
			}
			break;
		case "stdbuf":
			count = 1;
			while (words[count]?.startsWith("-")) {
				count += /^(-[ioe]|--(input|output|error))$/.test(words[count]) ? 2 : 1;
			}
			break;
		case "timeout":
			count = 1;
			while (words[count]?.startsWith("-")) {
				count += /^(-[ks]|--(kill-after|signal))$/.test(words[count]) ? 2 : 1;
			}
			// The duration.
			count++;
			break;
	}
	// An option here is one this function doesn't know, or a query such as `command -v`, which runs nothing.
	const isCommandNext = words[count] !== undefined && !words[count].startsWith("-");
	return isCommandNext ? count : 0;
}

/** Whether a command can run another command or delete files through its arguments. */
function hasDangerousArguments(words: string[], hasUnknownArguments: boolean): boolean {
	return EXEC_WRAPPERS.has(words[0]) || (words[0] === "find" && (hasUnknownArguments || words.some((word) => FIND_ACTION.test(word))));
}

/** Returns whether an allow rule covers a command, with or without its wrappers. */
function isCommandAllowed(patterns: readonly string[], { text, words, wordOffsets, hasExpansions }: ShellCommand): boolean {
	let start = 0;
	// `xargs` adds arguments from its input, so only a rule for any arguments covers the command after it.
	let isBehindXargs = false;
	while (true) {
		const candidate = text.slice(wordOffsets[start]);
		const candidateWords = words.slice(start);
		const isDangerous = hasDangerousArguments(candidateWords, hasExpansions || isBehindXargs);
		const usablePatterns = isBehindXargs ? patterns.filter((pattern) => pattern.endsWith("*")) : patterns;
		if (usablePatterns.some((pattern) => pattern === candidate || (!isDangerous && matchesPattern(pattern, candidate)))) {
			return true;
		}
		const wrapperCount = countWrapperWords(candidateWords);
		const wrapper = text.slice(wordOffsets[start], wordOffsets[start + wrapperCount]);
		// An expansion in a wrapper can turn into a different command.
		if (wrapperCount === 0 || /[$*?[]/.test(wrapper)) {
			return false;
		}
		isBehindXargs ||= candidateWords[0] === "xargs";
		start += wrapperCount;
	}
}

/** Returns the pattern to save for a command: its subcommand with any arguments, or else exactly this command. */
function getPatternToSave({ text, words, wordOffsets }: ShellCommand): string {
	let start = 0;
	for (let count = countWrapperWords(words); count > 0; count = countWrapperWords(words.slice(start))) {
		start += count;
	}
	const [program, subcommand, nested] = words.slice(start);
	const isName = (word: string | undefined) => word !== undefined && /^[a-z][\w:.-]*$/i.test(word);
	const withNested = Object.hasOwn(SUBCOMMANDS, program) ? SUBCOMMANDS[program] : undefined;
	if (withNested === undefined || !isName(subcommand)) {
		return text.slice(wordOffsets[start]);
	}
	const needsNested = withNested.includes(subcommand) || withNested.includes("*");
	const lastWord = needsNested ? nested : subcommand;
	if (!isName(lastWord) || EXEC_SUBCOMMANDS.has(lastWord)) {
		return text.slice(wordOffsets[start]);
	}
	const end = wordOffsets[start + (needsNested ? 3 : 2)];
	return `${text.slice(wordOffsets[start], end).trimEnd()} *`;
}

/**
 * Returns the patterns that, added to the allow rules, would cover a command line. Returns undefined if no set of rules
 * covers it without also covering something unexpected.
 */
export function getPatternsToSave(patterns: readonly string[], line: string): string[] | undefined {
	const commands = splitCommandLine(line)?.filter((command) => !isReadOnly(command) && !isCommandAllowed(patterns, command));
	// An asterisk in a command would become a wildcard in the rule. Other control characters would hide part of the rule.
	if (commands === undefined || commands.some(({ text }) => /[*\p{Cc}]/u.test(text))) {
		return undefined;
	}
	// An exact rule for `xargs` doesn't show the arguments it adds from its input.
	if (commands.some((command) => command.words.includes("xargs") && !getPatternToSave(command).endsWith("*"))) {
		return undefined;
	}
	const saved = [...new Set(commands.map(getPatternToSave))];
	const isCovered = saved.length > 0 && saved.length <= MAX_SAVED_RULES && isLineAllowed([...patterns, ...saved], line);
	return isCovered ? saved : undefined;
}

/** Returns the forms of a command that deny and ask rules match: without wrappers, assignments, quotes and escapes. */
function getForms({ text, words, wordOffsets }: ShellCommand): string[] {
	const forms: string[] = [];
	let start = 0;
	while (start < words.length) {
		forms.push(text.slice(wordOffsets[start]), words.slice(start).join(" "));
		const skipped = ASSIGNMENT.test(words[start]) ? 1 : countWrapperWords(words.slice(start));
		if (skipped === 0) {
			break;
		}
		start += skipped;
	}
	return forms;
}

/**
 * Returns whether allow rules cover a command line: one equals the whole line, or each command matches one or is known to
 * be read-only.
 */
export function isLineAllowed(patterns: readonly string[], line: string): boolean {
	if (patterns.includes(EVERY_COMMAND) || patterns.includes(line.trim())) {
		return true;
	}
	const commands = splitCommandLine(line);
	return (
		commands !== undefined &&
		commands.length > 0 &&
		commands.every((command) => isReadOnly(command) || isCommandAllowed(patterns, command))
	);
}

/**
 * Returns whether a deny or ask rule matches any command of a line. Returns undefined if there are rules but the line can't
 * be split, so a match can't be ruled out.
 */
export function matchesAnyCommand(patterns: readonly string[], line: string): boolean | undefined {
	if (patterns.length === 0) {
		return false;
	}
	const commands = splitCommandLine(line);
	const forms = [line.trim(), ...(commands ?? []).flatMap(getForms)];
	if (patterns.some((pattern) => forms.some((form) => matchesPattern(pattern, form)))) {
		return true;
	}
	return commands === undefined ? undefined : false;
}
