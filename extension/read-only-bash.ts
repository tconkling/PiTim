/** Commands that only read, whatever their arguments are, once redirections and substitutions are ruled out. */
const READ_ONLY_COMMANDS = new Set([
	"basename", "cat", "cd", "cut", "df", "diff", "dirname", "du", "echo", "file", "grep", "head", "jq", "ls", "nl",
	"printf", "ps", "pwd", "realpath", "stat", "tail", "tr", "true", "uname", "wc", "which", "whoami",
]);

/** Subcommands of git that only read. */
const READ_ONLY_GIT = new Set(["blame", "describe", "diff", "log", "ls-files", "ls-tree", "merge-base", "rev-parse", "shortlog", "show", "status"]);

/**
 * Splits a command line into simple commands, each a list of unquoted words. Returns undefined for syntax that could
 * hide a write or another command: substitutions, redirections to files, subshells and background jobs.
 */
function parseCommands(line: string): string[][] | undefined {
	const text = line.trim().replace(/(^|\s)(?:2>&1|[12&]?>\s*\/dev\/null)(?=$|[\s;|&])/g, "$1");
	const commands: string[][] = [[]];
	let word: string | undefined;
	let quote: string | undefined;
	const endWord = () => {
		if (word !== undefined) {
			commands.at(-1)!.push(word);
			word = undefined;
		}
	};
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (quote === "'") {
			if (char === "'") quote = undefined;
			else word += char;
		} else if (char === "`" || char === "$") {
			return undefined;
		} else if (char === "\\") {
			i++;
			if (i >= text.length || text[i] === "\n") return undefined;
			// Within double quotes a backslash is literal unless it escapes one of these.
			word = (word ?? "") + (quote && !'"\\$`'.includes(text[i]) ? "\\" : "") + text[i];
		} else if (quote) {
			if (char === quote) quote = undefined;
			else word += char;
		} else if (char === "'" || char === '"') {
			quote = char;
			word ??= "";
		} else if ("<>(){}#".includes(char)) {
			return undefined;
		} else if (char === "|" || char === "&" || char === ";" || char === "\n") {
			endWord();
			if (char === "&" && text[i + 1] !== "&") return undefined;
			if ((char === "&" || char === "|") && text[i + 1] === char) i++;
			commands.push([]);
		} else if (/\s/.test(char)) {
			endWord();
		} else {
			word = (word ?? "") + char;
		}
	}
	if (quote) return undefined;
	endWord();
	return commands.filter((words) => words.length > 0);
}

function isReadOnly([command, ...args]: string[]): boolean {
	if (READ_ONLY_COMMANDS.has(command)) {
		return true;
	}
	switch (command) {
		case "find":
			return !args.some((arg) => /^-(exec|ok|delete|fprint|fls)/.test(arg));
		case "rg":
			return !args.some((arg) => /^--(pre|hostname-bin)(=|$)/.test(arg));
		case "sed":
			// Only printing line ranges: a sed script can also write files.
			return args[0] === "-n" && /^[\d,$]+p$/.test(args[1] ?? "") && args.slice(2).every((arg) => !arg.startsWith("-"));
		case "git": {
			const rest = args[0] === "-C" ? args.slice(2) : args[0] === "--no-pager" ? args.slice(1) : args;
			return READ_ONLY_GIT.has(rest[0]) && !rest.some((arg) => /^--(output|ext-diff)/.test(arg));
		}
		default:
			return false;
	}
}

/** Whether a command is known to only read. False means unknown, not that the command writes. */
export function isReadOnlyCommand(line: string): boolean {
	const commands = parseCommands(line);
	return commands !== undefined && commands.length > 0 && commands.every(isReadOnly);
}
