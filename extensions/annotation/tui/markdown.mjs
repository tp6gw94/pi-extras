import { safeText } from "./source.mjs";

const ESC = "\u001b[";
const paint = (code, text) => `${ESC}${code}m${text}${ESC}0m`;

export function plainRow(line) {
	return safeText(line).replaceAll("\n", " ");
}

function inline(line) {
	const pattern = /`[^`]+`|\*\*(?!\s)[^*]+(?<!\s)\*\*|\*(?!\s)[^*]+(?<!\s)\*|(?<![\p{L}\p{M}\p{N}_])(__?)(?!\s)[^_]+(?<!\s)\1(?![\p{L}\p{M}\p{N}_])/gu;
	let output = "";
	let cursor = 0;
	for (const match of line.matchAll(pattern)) {
		const token = match[0];
		output += line.slice(cursor, match.index);
		if (token.startsWith("`")) output += `\`${paint("36", token.slice(1, -1))}\``;
		else if (token.startsWith("**") || token.startsWith("__")) output += `${token.slice(0, 2)}${paint("1", token.slice(2, -2))}${token.slice(-2)}`;
		else output += `${token[0]}${paint("3", token.slice(1, -1))}${token[0]}`;
		cursor = match.index + token.length;
	}
	return output + line.slice(cursor);
}

export function markdownTextLines(text) {
	let fence;
	return String(text ?? "").split("\n").map((row) => {
		const line = plainRow(row);
		const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
		const delimiter = match?.[1];
		const tail = match ? line.slice(match[0].length) : "";
		if (fence) {
			if (delimiter?.startsWith(fence) && /^ *$/.test(tail)) fence = undefined;
			return line === "" ? "" : paint("2", line);
		}
		if (delimiter && (delimiter[0] === "~" || !tail.includes("`"))) {
			fence = delimiter;
			return paint("2", line);
		}
		if (/^\s{0,3}#{1,6}\s/.test(line)) return paint("1;36", line);
		return inline(line);
	});
}
