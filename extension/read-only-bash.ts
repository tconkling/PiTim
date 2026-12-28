import { type ShellCommand, splitCommandLine } from "./shell-command.ts";

/** Commands that only read, whatever their arguments are, once redirections and substitutions are ruled out. */
const READ_ONLY_COMMANDS = new Set([
	"basename", "cat", "cd", "cut", "df", "diff", "dirname", "du", "echo", "grep", "head", "jq", "ls", "nl", "ps",
	"pwd", "realpath", "stat", "tail", "tr", "true", "uname", "wc", "which", "whoami",
]);

/** Subcommands of git that only read. */
const READ_ONLY_GIT = new Set(["blame", "describe", "diff", "log", "ls-files", "ls-tree", "merge-base", "rev-parse", "shortlog", "show", "status"]);

/** Whether one command is known to only read. */
export function isReadOnly({ words: [command, ...args], hasExpansions }: ShellCommand): boolean {
	if (READ_ONLY_COMMANDS.has(command)) {
		return true;
	}
	// The commands below can write with some options, and an expansion can turn into such an option.
	if (hasExpansions) {
		return false;
	}
	switch (command) {
		case "file":
			// `--compile` writes a file. It can be shortened.
			return !args.some((arg) => /^(-[^-]*C|--c)/.test(arg));
		case "find":
			return !args.some((arg) => /^-(exec|ok|delete|rm|fprint|fls)/.test(arg));
		case "printf":
			// `-v` sets a variable, such as `PATH`.
			return !args.some((arg) => arg.startsWith("-v"));
		case "rg":
			return !args.some((arg) => /^--(pre|hostname-bin)(=|$)/.test(arg));
		case "sed":
			// Only printing line ranges: a sed script can also write files.
			return args[0] === "-n" && /^[\d,$]+p$/.test(args[1] ?? "") && args.slice(2).every((arg) => !arg.startsWith("-"));
		case "git": {
			const rest = args[0] === "-C" ? args.slice(2) : args[0] === "--no-pager" ? args.slice(1) : args;
			return READ_ONLY_GIT.has(rest[0]) && !rest.some((arg) => /^--(output|ext)/.test(arg));
		}
		default:
			return false;
	}
}

/** Whether a command is known to only read. False means unknown, not that the command writes. */
export function isReadOnlyCommand(line: string): boolean {
	const commands = splitCommandLine(line);
	return commands !== undefined && commands.length > 0 && commands.every(isReadOnly);
}
