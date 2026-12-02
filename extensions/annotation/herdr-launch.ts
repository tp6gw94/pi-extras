import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Space = { id: string; tabs: { id: string; terminals?: { terminal: string }[] }[] };

export async function launchTab(pi: ExtensionAPI, cwd: string, annotationDir: string, signal: AbortSignal, terminal?: string, tab?: string) {
	const command = async (...args: string[]): Promise<Record<string, unknown>> => {
		signal.throwIfAborted();
		const result = await pi.exec("herdr-app", args, { timeout: 15000, signal });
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

	const listed = (await command("ls")).spaces;
	if (!Array.isArray(listed) || listed.some((space) => !space || typeof space.id !== "string" || (!space.id.includes("/") && !Array.isArray(space.tabs)))) {
		throw new Error("Herdr ls returned malformed space data.");
	}
	const spaces: Space[] = listed.filter((space) => !space.id.includes("/"));
	const existing = tab && spaces.find((space) => space.tabs.some((entry) => entry.id === tab));
	if (existing && tab) {
		await command("do", "space.select", JSON.stringify({ id: existing.id }));
		await command("do", "tab.select", JSON.stringify({ id: tab }));
		return tab;
	}

	const holdsTerminal = (space: Space) => space.tabs.some((entry) => entry.terminals?.some((slot) => slot.terminal === terminal));
	const space = terminal && spaces.find(holdsTerminal)?.id;
	if (terminal && !space) throw new Error("Herdr cannot locate the source terminal.");
	const bin = fileURLToPath(new URL("./bin/pi-annotate.mjs", import.meta.url));
	const argv = [process.execPath, bin, "--annotation-dir", annotationDir];
	const opened = await command("do", "tab.new", JSON.stringify({ name: "Pi Annotation", space, folder: cwd, argv, focus: true }));
	if (typeof opened.tab !== "string" || !opened.tab.trim()) throw new Error("Herdr tab.new response contains no tab ID.");
	return opened.tab;
}
