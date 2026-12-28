import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Follows the symlinks in a path. Parts at the end that don't exist stay as they are. */
function getRealPath(filePath: string): string {
	try {
		// The native version also returns the letter case on disk.
		return fs.realpathSync.native(filePath);
	} catch {
		const parent = path.dirname(filePath);
		return parent === filePath ? filePath : path.join(getRealPath(parent), path.basename(filePath));
	}
}

/** Returns the absolute paths that a tool's `path` argument means: as requested, and with symlinks resolved. */
export function getToolPaths(requested: string, cwd: string): string[] {
	// As in pi's own tools.
	let expanded = requested.replace(/^~(?=$|\/)/, os.homedir());
	if (expanded.startsWith("file://")) {
		expanded = fileURLToPath(expanded);
	}
	const absolute = path.resolve(cwd, expanded);
	return [...new Set([absolute, getRealPath(absolute)])];
}

/** Returns a path or pattern in the form in which they're compared. Spellings that can open the same file have the same form. */
function getComparableForm(text: string): string {
	// File systems on macOS and Windows ignore case. If a file doesn't exist as requested, pi's tools also try other
	// apostrophes, spaces and forms of accented letters.
	return text
		.normalize("NFC")
		.replace(/\u2019/g, "'")
		.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ")
		.toLowerCase();
}

/** Returns the comparable path from a directory to a file in it, with slashes, or undefined if it isn't in there. */
function getInnerPath(directory: string, filePath: string): string | undefined {
	const relative = path.relative(getComparableForm(directory), getComparableForm(filePath)).split(path.sep).join("/");
	return relative === ".." || relative.startsWith("../") || path.isAbsolute(relative) ? undefined : relative;
}

/** Returns whether any of a file's paths is one of `locations` or inside one. */
export function isInside(locations: readonly string[], filePaths: string[]): boolean {
	return locations
		.flatMap((location) => [location, getRealPath(location)])
		.some((location) => filePaths.some((filePath) => getInnerPath(location, filePath) !== undefined));
}

/** Returns the source of a regular expression for one part of a pattern between slashes. */
function getSegmentSource(segment: string): string {
	const tokens = segment.match(/\\.|\[!?[^\]]+\]|[^]/g) ?? [];
	const sources = tokens.map((token) => {
		if (token === "*") {
			return "[^/]*";
		}
		if (token === "?") {
			return "[^/]";
		}
		if (token.length > 2) {
			return token.replace(/^\[!/, "[^").replace(/\\/g, "\\\\");
		}
		return token.at(-1)!.replace(/[\\^$.*+?()[\]{}|/]/, "\\$&");
	});
	// A name has at least one character, also where the segment is `*`.
	return `(?=[^/])${sources.join("")}`;
}

/** Returns an expression for a gitignore pattern. It also matches everything below a directory that the pattern matches. */
function getExpression(segments: string[], isAnchored: boolean): RegExp {
	let source = isAnchored ? "" : "(?:.*/)?";
	segments.forEach((segment, i) => {
		const isLast = i === segments.length - 1;
		if (segment !== "**") {
			source += getSegmentSource(segment) + (isLast ? "" : "/");
		} else if (!isLast) {
			source += "(?:.*/)?";
		} else {
			// `dir/**` also matches the directory itself, so that listing or searching it is covered.
			source = i === 0 ? ".*" : source.replace(/\/$/, "");
		}
	});
	return new RegExp(`^${source}(?:/.*)?$`, "s");
}

/** Returns whether a pattern can be matched. One with a range in the wrong order, such as `[z-a]`, can't. */
export function isValidPattern(pattern: string): boolean {
	try {
		getExpression(getComparableForm(pattern).split("/"), true);
		return true;
	} catch {
		return false;
	}
}

/**
 * Returns whether the pattern of a deny or ask rule for `Read` or `Edit` matches any of a file's paths. Patterns other than
 * `//path` and `~/path` start from `patternDir`.
 */
export function matchesPath(pattern: string, filePaths: string[], patternDir: string): boolean {
	let base = patternDir;
	let isAnchored = true;
	let glob: string;
	if (pattern.startsWith("//")) {
		base = "/";
		glob = pattern.slice(2);
	} else if (pattern === "~" || pattern.startsWith("~/")) {
		base = os.homedir();
		glob = pattern.slice(2);
	} else if (pattern.startsWith("/")) {
		glob = pattern.slice(1);
	} else {
		glob = pattern.replace(/^\.(\/|$)/, "");
		// A name matches at any depth, and so does one directory followed by `/**`.
		isAnchored = /\/./.test(glob.replace(/^[^/]+\/\*\*$/, ""));
	}
	if (glob === "") {
		// The pattern is only the start of a path, such as `~/`, and stands for everything in that directory.
		glob = "**";
	}
	const segments = glob.replace(/\/$/, "").split("/").filter((segment, i, all) => segment !== "**" || all[i - 1] !== "**");
	// Moves the plain directories at the start to the base, because one of them can be a symlink.
	while (isAnchored && segments.length > 1 && !/[*?[\\]/.test(segments[0])) {
		base = path.join(base, segments.shift()!);
	}
	const expression = getExpression(segments.map(getComparableForm), isAnchored);
	return [base, getRealPath(base)].some((root) =>
		filePaths.some((filePath) => {
			const innerPath = getInnerPath(root, filePath);
			return innerPath !== undefined && expression.test(innerPath);
		}),
	);
}
