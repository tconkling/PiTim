/** One command of a command line, such as each side of a pipe. */
export interface ShellCommand {
	// As written, without comments, line continuations and redirections that write no file.
	text: string;
	// Without quotes and escapes. Variables stay as written.
	words: string[];
	// Where each word starts in `text`.
	wordOffsets: number[];
	// Whether the shell replaces a variable or an unquoted glob, which can turn a word into an option.
	hasExpansions: boolean;
}

// Redirections to `/dev/null` or between stdout and stderr.
const HARMLESS_REDIRECTION = /(?:[12]?>&[12]|[12&]?>>?[ \t]*\/dev\/null|<[ \t]*\/dev\/null)(?=$|[ \t\n;|&])/y;

// Only expansions that can't run a command. `${name:-default}` can contain a command substitution.
const VARIABLE = /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}|[?$\d])/y;

const SEPARATOR = /&&|\|\||\|&|[|&;\n]/y;

/** Separators that need a command after them. */
const CONNECTING_SEPARATORS = new Set(["&&", "||", "|", "|&"]);

/** Words that start or end a compound command, or that come before a command inside one. */
const CONTROL_WORDS = new Set([
	"!", "case", "coproc", "do", "done", "elif", "else", "esac", "fi", "for", "function", "if", "select", "then", "until", "while",
]);

/** Returns what `pattern`, a sticky expression, matches at `index`. */
function matchAt(pattern: RegExp, text: string, index: number): string | undefined {
	pattern.lastIndex = index;
	return pattern.exec(text)?.[0];
}

/**
 * Splits a command line into its commands. Returns undefined for syntax that could hide another command or a write:
 * substitutions, subshells, control flow, redirections to files, and anything incomplete.
 */
export function splitCommandLine(line: string): ShellCommand[] | undefined {
	const commands: ShellCommand[] = [];
	const startCommand = (): ShellCommand => ({ text: "", words: [], wordOffsets: [], hasExpansions: false });
	let command = startCommand();
	let word: string | undefined;
	let quote: string | undefined;
	let needsCommand = false;

	const endWord = () => {
		if (word !== undefined) {
			command.words.push(word);
			word = undefined;
		}
	};
	const endCommand = () => {
		commands.push({ ...command, text: command.text.replace(/[ \t]+$/, "") });
		command = startCommand();
	};

	let i = 0;
	while (i < line.length) {
		const char = line[i];
		const next = line[i + 1];
		// What this step reads from the line, and whether it belongs in the command's text.
		let source = char;
		let isKept = true;

		if (quote === "'") {
			if (char === "'") {
				quote = undefined;
			} else {
				word += char;
			}
		} else if (char === "\\") {
			if (next === undefined) {
				return undefined;
			}
			source = char + next;
			if (next === "\n") {
				isKept = false;
			} else {
				// Within double quotes a backslash is literal unless it escapes one of these.
				word = (word ?? "") + (quote !== undefined && !'"\\$`'.includes(next) ? "\\" : "") + next;
			}
		} else if (char === "`") {
			return undefined;
		} else if (char === "$") {
			const variable = matchAt(VARIABLE, line, i);
			if (variable !== undefined) {
				source = variable;
				command.hasExpansions = true;
			} else if (quote === undefined || next === undefined || !'" |)'.includes(next)) {
				// Before these characters in double quotes, as in `"end$"`, a dollar sign is literal.
				return undefined;
			}
			word = (word ?? "") + source;
		} else if (quote !== undefined) {
			if (char === quote) {
				quote = undefined;
			} else {
				word += char;
			}
		} else if (char === "'" || char === '"') {
			quote = char;
			word ??= "";
		} else if (word === undefined && matchAt(HARMLESS_REDIRECTION, line, i) !== undefined) {
			source = matchAt(HARMLESS_REDIRECTION, line, i)!;
			isKept = false;
		} else if (word === undefined && char === "#") {
			source = line.slice(i).split("\n", 1)[0];
			isKept = false;
		} else if ("<>(){}".includes(char)) {
			return undefined;
		} else if ("|&;\n".includes(char)) {
			endWord();
			source = matchAt(SEPARATOR, line, i)!;
			isKept = false;
			if (command.words.length > 0) {
				endCommand();
				needsCommand = CONNECTING_SEPARATORS.has(source);
			} else if (source !== "\n") {
				return undefined;
			}
		} else if (char === " " || char === "\t") {
			endWord();
			isKept = command.text !== "";
		} else {
			// Bash treats other whitespace, such as a non-breaking space, as part of a word.
			command.hasExpansions ||= "*?[".includes(char);
			word = (word ?? "") + char;
		}

		if (word !== undefined && command.wordOffsets.length === command.words.length) {
			command.wordOffsets.push(command.text.length);
		}
		if (isKept) {
			command.text += source;
		}
		i += source.length;
	}

	endWord();
	if (command.words.length > 0) {
		endCommand();
	} else if (needsCommand) {
		return undefined;
	}
	const hasControlFlow = commands.some(({ words }) => CONTROL_WORDS.has(words[0]));
	return quote !== undefined || hasControlFlow ? undefined : commands;
}
