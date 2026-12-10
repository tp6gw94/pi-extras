import { reviewArgv } from "../../lib/herdr-review.mjs";

export type CommandResult = { code: number; stdout: string };
export type Run = (args: string[]) => Promise<CommandResult>;
type Exec = (command: string, args: string[]) => Promise<CommandResult>;
type Space = { id: string; tabs: { id: string; terminals?: { terminal: string }[] }[] };
type Json = Record<string, unknown>;

async function resolveExecutable(exec: Exec, name: string): Promise<string | undefined> {
	const result = await exec("/usr/bin/which", [name]);
	const path = result.code === 0 ? result.stdout.trim() : "";
	if (path.startsWith("/")) return path;
}

export async function resolveHunk(exec: Exec): Promise<string> {
	const path = await resolveExecutable(exec, "hunk");
	if (!path) throw new Error("Hunk is not on Pi's PATH. Install Hunk or start Pi from a shell that has it.");
	return path;
}

export async function resolveHerdr(exec: Exec, fallback: string): Promise<string> {
	return (await resolveExecutable(exec, "herdr-app")) ?? fallback;
}

type PiArgv = readonly [node: string, cli: string];

export function hunkArgv(hunk: string, endpoint: string, sessionId: string, extension: string, piArgv: PiArgv): string[] {
	return [
		"/usr/bin/env",
		`HUNK_PI_ENDPOINT=${endpoint}`,
		`HUNK_PI_SESSION=${sessionId}`,
		`HUNK_PI_HUNK=${hunk}`,
		`HUNK_PI_ARGV=${JSON.stringify(piArgv)}`,
		hunk,
		"diff",
		"--extension",
		extension,
		"--disable-extension",
		"send-to-pi",
	];
}

export async function openHunkTab(options: {
	run: Run;
	herdr: string;
	terminal: string;
	cwd: string;
	hunk: string;
	endpoint: string;
	sessionId: string;
	extension: string;
	piArgv: PiArgv;
	name?: string;
}): Promise<string> {
	const { run, herdr, terminal, cwd, hunk, endpoint, sessionId, extension, piArgv, name = "Hunk" } = options;
	return openHerdrTab({ run, terminal, cwd, name, argv: reviewArgv(herdr, hunkArgv(hunk, endpoint, sessionId, extension, piArgv)) });
}

export async function openHerdrTab({ run, terminal, cwd, argv, name, reuseTab }: {
	run: Run; terminal: string; cwd: string; argv: string[]; name: string; reuseTab?: string;
}): Promise<string> {
	const command = async (...args: string[]): Promise<Json> => {
		const result = await run(args);
		if (result.code !== 0) throw new Error("Herdr command failed.");
		const malformed = new Error(`Herdr ${args.slice(0, 2).join(" ")} returned malformed JSON output.`);
		let value: unknown;
		try {
			value = JSON.parse(result.stdout);
		} catch {
			throw malformed;
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed;
		if ((value as Json).error) throw new Error("Herdr rejected the command.");
		return value as Json;
	};

	const listed = (await command("ls")).spaces;
	if (!Array.isArray(listed) || listed.some((space) => !space || typeof space.id !== "string" || (!space.id.includes("/") && !Array.isArray(space.tabs)))) {
		throw new Error("Herdr ls returned malformed space data.");
	}
	const spaces: Space[] = listed.filter((space) => !space.id.includes("/"));
	const space = spaces.find((entry) => entry.tabs.some((tab) =>
		Array.isArray(tab?.terminals) && tab.terminals.some((slot) => slot?.terminal === terminal)));
	if (!space) throw new Error("Herdr cannot locate the source terminal.");
	if (reuseTab && spaces.some((entry) => entry.tabs.some((tab) => tab?.id === reuseTab && tab.terminals?.length))) {
		await command("do", "tab.select", JSON.stringify({ id: reuseTab }));
		return reuseTab;
	}

	const opened = await command("do", "tab.new", JSON.stringify({ name, space: space.id, folder: cwd, argv, focus: true }));
	if (typeof opened.tab !== "string" || !opened.tab.trim()) throw new Error("Herdr tab.new response contains no tab ID.");
	return opened.tab;
}
