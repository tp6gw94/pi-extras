import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { openHunkTab, resolveHunk, type CommandResult } from "../herdr.ts";
import extension from "../index.ts";

function fakeHerdr(spaces: unknown[]) {
	const calls: string[][] = [];
	const run = async (args: string[]): Promise<CommandResult> => {
		calls.push(args);
		if (args[0] === "ls") return { code: 0, stdout: JSON.stringify({ spaces }) };
		return { code: 0, stdout: JSON.stringify({ tab: "tab-9" }) };
	};
	return { calls, run };
}

const piArgv = ["/opt/pi install/node", "/opt/pi install/cli.js"] as const;
const herdr = "/opt/Herdr CLI/herdr-app";

const spaces = [
	{ id: "space-focused", tabs: [{ id: "t1", terminals: [{ terminal: "term-other" }] }] },
	{ id: "space-source", tabs: [{ id: "t2", terminals: [{ terminal: "term-source" }] }] },
];

test("opens the working diff as a tab in the source terminal's space", async () => {
	const { calls, run } = fakeHerdr(spaces);
	const tab = await openHunkTab({
		run,
		herdr,
		terminal: "term-source",
		cwd: "/work/tree",
		hunk: "/opt/homebrew/bin/hunk",
		endpoint: "/tmp/pi-hunk-x/pi.sock",
		sessionId: "session-a",
		extension: "/repo/extensions/hunk-herdr/hunk-extension.mjs",
		piArgv,
	});
	assert.equal(tab, "tab-9");
	const opened = JSON.parse(calls[1][2]);
	assert.equal(opened.space, "space-source");
	assert.equal(opened.folder, "/work/tree");
	assert.equal(opened.focus, true);
	assert.equal(opened.argv[0], process.execPath);
	assert.match(opened.argv[1], /\/lib\/herdr-review\.mjs$/);
	assert.equal(opened.argv[2], herdr);
	assert.deepEqual(opened.argv.slice(3), [
		"/usr/bin/env",
		"HUNK_PI_ENDPOINT=/tmp/pi-hunk-x/pi.sock",
		"HUNK_PI_SESSION=session-a",
		"HUNK_PI_HUNK=/opt/homebrew/bin/hunk",
		'HUNK_PI_ARGV=["/opt/pi install/node","/opt/pi install/cli.js"]',
		"/opt/homebrew/bin/hunk",
		"diff",
		"--extension",
		"/repo/extensions/hunk-herdr/hunk-extension.mjs",
		"--disable-extension",
		"send-to-pi",
	]);
});

test("finds the source space after malformed tabs and terminal entries", async () => {
	const { calls, run } = fakeHerdr([
		{ id: "space-malformed", tabs: [null, { terminals: {} }, { terminals: [null] }] },
		...spaces,
	]);
	const tab = await openHunkTab({ run, herdr, terminal: "term-source", cwd: "/work/tree", hunk: "/hunk", endpoint: "/tmp/x/pi.sock", sessionId: "s", extension: "/e.mjs", piArgv });
	assert.equal(tab, "tab-9");
	assert.equal(JSON.parse(calls[1][2]).space, "space-source");
});

test("fails instead of guessing a space when the source terminal is absent", async () => {
	const { calls, run } = fakeHerdr(spaces);
	await assert.rejects(
		openHunkTab({ run, herdr, terminal: "term-missing", cwd: "/work/tree", hunk: "/hunk", endpoint: "/tmp/x/pi.sock", sessionId: "s", extension: "/e.mjs", piArgv }),
		/Herdr cannot locate the source terminal/,
	);
	assert.equal(calls.length, 1);
});

test("fails instead of guessing a space without a Herdr terminal id", async () => {
	const { run } = fakeHerdr(spaces);
	await assert.rejects(
		openHunkTab({ run, herdr, terminal: "", cwd: "/work/tree", hunk: "/hunk", endpoint: "/tmp/x/pi.sock", sessionId: "s", extension: "/e.mjs", piArgv }),
		/Herdr cannot locate the source terminal/,
	);
});

test("resolves Hunk to the absolute executable on Pi's PATH", async () => {
	const calls: string[][] = [];
	const hunk = await resolveHunk(async (command, args) => {
		calls.push([command, ...args]);
		return { code: 0, stdout: "/opt/homebrew/bin/hunk\n" };
	});
	assert.equal(hunk, "/opt/homebrew/bin/hunk");
	assert.deepEqual(calls, [["/usr/bin/which", "hunk"]]);
});

test("reports a missing Hunk installation instead of guessing", async () => {
	await assert.rejects(resolveHunk(async () => ({ code: 1, stdout: "" })), /Hunk is not on Pi's PATH/);
});

function piCommand(t: TestContext, exec: ExtensionAPI["exec"], sendUserMessage: ExtensionAPI["sendUserMessage"] = () => {}, main?: { cwd: string; registry: string }) {
	const terminal = process.env.HC_TERMINAL_ID;
	process.env.HC_TERMINAL_ID = "term-source";
	t.after(() => {
		if (terminal === undefined) delete process.env.HC_TERMINAL_ID;
		else process.env.HC_TERMINAL_ID = terminal;
	});
	let handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	let shutdown: () => Promise<void>;
	let messageEnd: (event: MessageEndEvent, ctx: ExtensionCommandContext) => Promise<void>;
	const notifications: string[] = [];
	extension({
		exec,
		sendUserMessage,
		registerCommand: (_name, command) => { handler = command.handler; },
		on: (event: string, listener: typeof shutdown | typeof messageEnd) => {
			if (event === "session_shutdown") shutdown = listener as typeof shutdown;
			if (event === "message_end") messageEnd = listener as typeof messageEnd;
		},
	} as ExtensionAPI, main?.registry);
	const ctx = {
		cwd: main?.cwd ?? "/work/tree",
		mode: main && "tui",
		sessionManager: { getSessionId: () => "session-a" },
		ui: { notify: (message: string) => notifications.push(message) },
	} as unknown as ExtensionCommandContext;
	t.after(() => shutdown());
	return {
		run: () => handler("", ctx), shutdown: () => shutdown(), notifications,
		endUserMessage: (text: string) => messageEnd?.({
			type: "message_end", message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
		}, ctx),
	};
}

const result = (stdout: string, code = 0) => ({ stdout, code, stderr: "", killed: false });
const installedHerdr = join(homedir(), ".local", "bin", "herdr-app");

async function openMain(t: TestContext, submit: ExtensionAPI["sendUserMessage"], main?: { cwd: string; registry: string }) {
	let endpoint = "";
	let sessionId = "";
	const pi = piCommand(t, async (command, args) => {
		if (command === "/usr/bin/which") return result(`/pi/bin/${args[0]}\n`);
		if (args[0] === "ls") return result(JSON.stringify({ spaces }));
		const prefix = "HUNK_PI_ENDPOINT=";
		const { argv }: { argv: string[] } = JSON.parse(args[2]);
		endpoint = argv.find((arg) => arg.startsWith(prefix))!.slice(prefix.length);
		sessionId = argv.find((arg) => arg.startsWith("HUNK_PI_SESSION="))!.slice("HUNK_PI_SESSION=".length);
		return result('{"tab":"tab-1"}');
	}, submit, main);
	await pi.run();
	assert.ok(endpoint);
	return {
		...pi,
		send: (prompt: string) => new Promise<string | undefined>((resolve, reject) => {
			const socket = connect(endpoint, () => socket.write(`${JSON.stringify({ type: "send", sessionId, prompt })}\n`));
			socket.setEncoding("utf8");
			let input = "";
			socket.on("data", (text) => { input += text; });
			socket.once("error", reject);
			socket.once("end", () => resolve(input ? JSON.parse(input).status : undefined));
		}),
	};
}

test("Main does not acknowledge synchronous submission or an unrelated Pi message", { timeout: 8000 }, async (t) => {
	let submit!: () => void;
	const submitted = new Promise<void>((resolve) => { submit = resolve; });
	const pi = await openMain(t, (prompt) => {
		if (prompt === "review notes") submit();
		else void pi.endUserMessage(String(prompt));
	});
	const answer = pi.send("review notes");
	await submitted;
	await pi.endUserMessage("review notes with an extra suffix");
	assert.notEqual(await answer, "accepted");
	assert.equal(await pi.send("new review notes"), "accepted");
});

test("Main acknowledges the exact Hunk user message and does not replace a pending receipt", { timeout: 3000 }, async (t) => {
	let submit!: () => void;
	const submitted = new Promise<void>((resolve) => { submit = resolve; });
	const deliveries: Parameters<ExtensionAPI["sendUserMessage"]>[] = [];
	const pi = await openMain(t, (...args) => { deliveries.push(args); submit(); });
	const answer = pi.send("review notes");
	await submitted;
	assert.notEqual(await pi.send("review notes"), "accepted");
	await pi.endUserMessage("review notes");
	assert.equal(await answer, "accepted");
	assert.deepEqual(deliveries, [["review notes", { deliverAs: "followUp" }]]);
});

test("the original launch endpoint refuses notes after the checkout is recreated", { timeout: 3000 }, async (t) => {
	const root = await mkdtemp("/tmp/hunk-launch-");
	t.after(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "checkout");
	await mkdir(cwd);
	const deliveries: string[] = [];
	const pi = await openMain(t, (prompt) => {
		deliveries.push(prompt as string);
		void pi.endUserMessage(prompt as string);
	}, { cwd, registry: join(root, "registry") });
	assert.equal(await pi.send("notes while the checkout is live"), "accepted");
	await rename(cwd, `${cwd}.old`);
	await mkdir(cwd);
	assert.equal(await pi.send("notes for the old checkout"), "mismatch");
	assert.deepEqual(deliveries, ["notes while the checkout is live"]);
});

test("shutdown closes a pending Main request without acknowledging it", { timeout: 3000 }, async (t) => {
	let submit!: () => void;
	const submitted = new Promise<void>((resolve) => { submit = resolve; });
	const pi = await openMain(t, () => submit());
	const answer = pi.send("review notes");
	await submitted;
	await pi.shutdown();
	await pi.endUserMessage("review notes");
	assert.equal(await answer, undefined);
});

test("opens through the installed Herdr app when lookup fails without stderr", async (t) => {
	const opened: { argv: string[] }[] = [];
	const pi = piCommand(t, async (command, args) => {
		if (command === "/usr/bin/which" && args[0] === "hunk") return result("/pi/bin/hunk\n");
		if (command !== installedHerdr) return result("", 1);
		if (args[0] === "ls") return result(JSON.stringify({ spaces }));
		opened.push(JSON.parse(args[2]));
		return result('{"tab":"tab-installed"}');
	});
	await pi.run();
	assert.equal(opened.length, 1);
	const [{ argv }] = opened;
	assert.equal(argv[2], installedHerdr);
	assert.ok(argv.includes(`HUNK_PI_ARGV=${JSON.stringify([process.execPath, process.argv[1]])}`));
	assert.match(pi.notifications[0], /opened in Herdr tab tab-installed/);
});

test("does not retry a resolved Herdr executable's command error as a missing executable", async (t) => {
	const opened: unknown[] = [];
	const pi = piCommand(t, async (command, args) => {
		if (command === "/usr/bin/which") return result(`/pi/bin/${args[0]}\n`);
		if (command !== installedHerdr) return { ...result("", 1), stderr: "The Herdr workspace returned ENOENT." };
		if (args[0] === "ls") return result(JSON.stringify({ spaces }));
		opened.push(JSON.parse(args[2]));
		return result('{"tab":"unexpected-fallback"}');
	});
	await pi.run();
	assert.deepEqual(opened, []);
	assert.match(pi.notifications[0], /Herdr command failed/);
});

test("session shutdown revokes its endpoint and prevents tab creation after a slow Herdr ls", { timeout: 3000 }, async (t) => {
	let lsStarted!: () => void;
	let release!: () => void;
	const listed = new Promise<void>((resolve) => { lsStarted = resolve; });
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	const opened: { argv: string[] }[] = [];
	let slow = false;
	const pi = piCommand(t, async (command, args) => {
		if (command === "/usr/bin/which") return result(`/pi/bin/${args[0]}\n`);
		assert.ok(["herdr-app", "/pi/bin/herdr-app"].includes(command));
		if (args[0] === "ls") {
			if (slow) {
				lsStarted();
				await blocked;
			}
			return result(JSON.stringify({ spaces }));
		}
		opened.push(JSON.parse(args[2]));
		return result('{"tab":"tab-1"}');
	});
	await pi.run();
	const endpoint = opened[0].argv.find((arg) => arg.startsWith("HUNK_PI_ENDPOINT="))!.slice("HUNK_PI_ENDPOINT=".length);
	slow = true;
	const opening = pi.run();
	await listed;
	await pi.shutdown();
	release();
	await opening;
	assert.equal(opened.length, 1);
	await assert.rejects(new Promise<void>((resolve, reject) => {
		const socket = connect(endpoint, () => { socket.destroy(); resolve(); });
		socket.once("error", reject);
	}), { code: "ENOENT" });
});

test("shutdown during tab.new revokes Main without reporting success or closing the tab", { timeout: 3000 }, async (t) => {
	let dispatched!: (endpoint: string) => void;
	let release!: () => void;
	const started = new Promise<string>((resolve) => { dispatched = resolve; });
	const response = new Promise<void>((resolve) => { release = resolve; });
	const actions: string[] = [];
	const pi = piCommand(t, async (command, args) => {
		if (command === "/usr/bin/which") return result(`/pi/bin/${args[0]}\n`);
		if (args[0] === "ls") return result(JSON.stringify({ spaces }));
		actions.push(args[1]);
		if (args[1] !== "tab.new") return result("{}");
		const { argv }: { argv: string[] } = JSON.parse(args[2]);
		const prefix = "HUNK_PI_ENDPOINT=";
		dispatched(argv.find((arg) => arg.startsWith(prefix))!.slice(prefix.length));
		await response;
		return result('{"tab":"tab-delayed"}');
	});

	const opening = pi.run();
	const endpoint = await started;
	await pi.shutdown();
	release();
	await opening;

	assert.ok(!pi.notifications.some((message) => message.includes("opened in Herdr tab")), JSON.stringify(pi.notifications));
	assert.deepEqual(actions, ["tab.new"]);
	await assert.rejects(new Promise<void>((resolve, reject) => {
		const socket = connect(endpoint, () => { socket.destroy(); resolve(); });
		socket.once("error", reject);
	}), { code: "ENOENT" });
});
