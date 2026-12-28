import { isReadOnly } from "./read-only-bash.ts";
import { type ShellCommand, splitCommandLine } from "./shell-command.ts";

// The functions here take the patterns of `Bash` rules: the text in the parentheses, or `EVERY_COMMAND`.

/** The pattern of `Bash(*)`, which means the same as `Bash`. */
export const EVERY_COMMAND = "*";

/** Programs that run the command in their arguments, but that Claude Code doesn't remove before matching. */
const EXEC_WRAPPERS = new Set(["flock", "ionice", "setsid", "watch"]);

/** Options of `find` that run commands, delete or write files, or read the paths to search from a file. */
const FIND_ACTION = /^-(exec|ok|delete|rm|fprint|fls|files0-from)/;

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
	let hasUnknownArguments = hasExpansions;
	while (true) {
		const candidate = text.slice(wordOffsets[start]);
		const candidateWords = words.slice(start);
		const isDangerous = hasDangerousArguments(candidateWords, hasUnknownArguments);
		if (patterns.some((pattern) => pattern === candidate || (!isDangerous && matchesPattern(pattern, candidate)))) {
			return true;
		}
		const wrapperCount = countWrapperWords(candidateWords);
		const wrapper = text.slice(wordOffsets[start], wordOffsets[start + wrapperCount]);
		// An expansion in a wrapper can turn into a different command.
		if (wrapperCount === 0 || /[$*?[]/.test(wrapper)) {
			return false;
		}
		// `xargs` adds arguments from its input.
		hasUnknownArguments ||= candidateWords[0] === "xargs";
		start += wrapperCount;
	}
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
