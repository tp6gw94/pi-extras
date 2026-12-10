import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { reviewArgv } from "../../lib/herdr-review.mjs";

type Space = { id: string; tabs: { id: string; terminals?: { terminal: string }[] }[] };
export type ReviewTab = { tab: string; terminal: string };

export function parseReviewTab(saved: unknown): ReviewTab | undefined {
	if (saved && typeof saved === "object" && "tab" in saved && "terminal" in saved &&
		typeof saved.tab === "string" && typeof saved.terminal === "string" && saved.tab && saved.terminal) {
		return { tab: saved.tab, terminal: saved.terminal };
	}
}

export async function launchTab(pi: ExtensionAPI, cwd: string, annotationDir: string, signal: AbortSignal, terminal?: string, cachedTab?: ReviewTab) {
	signal.throwIfAborted();
	const lookup = await pi.exec("/usr/bin/which", ["herdr-app"], { cwd, timeout: 15000, signal });
	const found = lookup.stdout.trim();
	const herdr = lookup.code === 0 && found ? resolve(cwd, found) : "herdr-app";
	const command = async (...args: string[]): Promise<Record<string, unknown>> => {
		signal.throwIfAborted();
		const result = await pi.exec(herdr, args, { timeout: 15000, signal });
		signal.throwIfAborted();
		if (result.code !== 0) throw new Error("Herdr command failed.");
		const malformed = new Error(`Herdr ${args.slice(0, 2).join(" ")} returned malformed JSON output.`);
		let value;
		try {
			value = JSON.parse(result.stdout);
		} catch {
			throw malformed;
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed;
		if (value.error) throw new Error("Herdr rejected the command.");
		return value;
	};

	const listSpaces = async (): Promise<Space[]> => {
		const listed = (await command("ls")).spaces;
		if (!Array.isArray(listed) || listed.some((space) => !space || typeof space.id !== "string" || (!space.id.includes("/") && !Array.isArray(space.tabs)))) {
			throw new Error("Herdr ls returned malformed space data.");
		}
		return listed.filter((space) => !space.id.includes("/"));
	};
	const findTab = (tabs: Space["tabs"], id: string) => tabs.find((tab) => tab.terminals?.some((slot) => slot.terminal === id));
	let spaces = await listSpaces();
	if (cachedTab) {
		const reviewTerminal = cachedTab.terminal;
		const findReview = () => findTab(spaces.flatMap((space) => space.tabs), reviewTerminal);
		const existing = findReview();
		if (existing) {
			try {
				await command("do", "pane.focus", JSON.stringify({ terminal: reviewTerminal }));
				return { tab: existing.id, terminal: reviewTerminal };
			} catch (error) {
				spaces = await listSpaces();
				if (findReview()) throw error;
			}
		}
	}

	const space = terminal && spaces.find((space) => findTab(space.tabs, terminal))?.id;
	if (terminal && !space) throw new Error("Herdr cannot locate the source terminal.");
	const bin = fileURLToPath(new URL("./bin/pi-annotate.mjs", import.meta.url));
	const argv = reviewArgv(herdr, [process.execPath, bin, "--annotation-dir", annotationDir]);
	const opened = await command("do", "tab.new", JSON.stringify({ name: "Pi Annotation", space, folder: cwd, argv, focus: true }));
	if (typeof opened.tab !== "string" || !opened.tab.trim()) throw new Error("Herdr tab.new response contains no tab ID.");
	if (typeof opened.terminal !== "string" || !opened.terminal.trim()) throw new Error("Herdr tab.new response contains no terminal ID.");
	return { tab: opened.tab, terminal: opened.terminal };
}
