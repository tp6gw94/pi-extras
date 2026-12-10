import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import annotation, { newSessionWithAnnotation } from "../index.ts";
import { SESSION_SWITCHED } from "../server.ts";

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((next) => {
		resolve = next;
	});
	return { promise, resolve };
}

type Handler = (args: string, ctx: any) => Promise<void>;
type Listener = (event: unknown, ctx: any) => unknown;
type Connection = { sessionId: string; port: number; token: string; file: string };
type TerminalTab = { name: string; folder: string; argv: string[]; mod?: unknown; props?: unknown };

interface Reply {
	status: number;
	body: string;
}

function call(port: number, sessionId: string, method: string, endpoint: string, token?: string, body?: unknown, origin?: string): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const headers: Record<string, string> = {};
		if (token) headers["x-annotate-token"] = token;
		if (body !== undefined) headers["content-type"] = "application/json";
		if (origin) headers.origin = origin;
		const req = httpRequest({ host: "127.0.0.1", port, method, path: `/${encodeURIComponent(sessionId)}/api/${endpoint}`, headers }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
		});
		req.on("error", reject);
		req.end(body === undefined ? undefined : JSON.stringify(body));
	});
}

function canListen(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const probe = createServer();
		probe.once("error", () => resolve(false));
		probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
	});
}

async function freePort(): Promise<number> {
	for (;;) {
		const port = 20000 + Math.floor(Math.random() * 1200) * 10;
		let free = true;
		for (let offset = 0; offset < 10 && free; offset++) free = await canListen(port + offset);
		if (free) return port;
	}
}

const msg = (id: string, role: string, content: unknown) => ({ type: "message", id, message: { role, content } });
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
});

function tempRoot(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

async function setup(options: {
	env?: NodeJS.ProcessEnv;
	hasUI?: boolean;
	mode?: "tui" | "rpc";
	editor?: string;
	sessionId?: string;
	annotationDir?: string;
	sendReceiptTimeoutMs?: number;
	beforeSend?: () => void;
	branch?: unknown[];
	exec?: (...args: any[]) => any;
	relativeHerdr?: boolean;
	newSession?: ExtensionCommandContext["newSession"];
} = {}) {
	const commands = new Map<string, Handler>();
	const listeners = new Map<string, Listener[]>();
	const notices: string[] = [];
	const userMessages: { message: unknown; delivery: unknown }[] = [];
	let emitDispatched: (event: unknown) => Promise<void>;
	const tabs: TerminalTab[] = [];
	const execCalls: string[][] = [];
	let editorText = options.editor ?? "";
	let stale = false;
	let sessionId = options.sessionId ?? "session-a";
	let branch = options.branch ?? [msg("u1", "user", "explain the cache"), msg("a1", "assistant", [{ type: "text", text: "The cache is LRU." }])];
	const guard = () => {
		if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
	};
	const herdr = options.relativeHerdr ? "/work/project/Herdr CLI/herdr-app" : "/opt/Herdr CLI/herdr-app";
	const exec = options.exec ?? (async (command: string, args: string[]) => {
		if (command === "/usr/bin/which") return { code: 0, stdout: `${options.relativeHerdr ? "Herdr CLI/herdr-app" : herdr}\n`, stderr: "", killed: false };
		assert.equal(command, herdr);
		execCalls.push(args);
		if (args[0] === "ls") return { code: 0, stdout: '{"spaces":[]}', stderr: "", killed: false };
		if (args[1] === "tab.new") {
			tabs.push(JSON.parse(args[2]!) as TerminalTab);
			return { code: 0, stdout: JSON.stringify({ tab: `tab-${tabs.length}`, terminal: `term-${tabs.length}` }), stderr: "", killed: false };
		}
		return { code: 0, stdout: "{}", stderr: "", killed: false };
	});
	const tools = new Map<string, any>();
	let activeTools = ["read", "bash", "edit", "write"];
	const pi = {
		registerCommand: (name: string, spec: { handler: Handler }) => commands.set(name, spec.handler),
		registerShortcut: () => {},
		registerTool: (definition: { name: string }) => tools.set(definition.name, definition),
		getActiveTools: () => [...activeTools],
		 setActiveTools: (names: string[]) => { activeTools = [...names]; },
		exec,
		on: (event: string, handler: Listener) => listeners.set(event, [...(listeners.get(event) ?? []), handler]),
		sendUserMessage: (message: unknown, delivery: unknown) => {
			options.beforeSend?.();
			emitDispatched = AsyncResource.bind(async (event: unknown) => {
				await Promise.resolve();
				for (const listener of listeners.get("message_end") ?? []) await listener(event, ctx);
			});
			userMessages.push({ message, delivery });
		},
	};
	const ctx = {
		newSession: options.newSession ?? (async () => ({ cancelled: false })),
		hasUI: options.hasUI ?? true,
		mode: options.mode,
		isIdle: () => true,
		hasPendingMessages: () => false,
		cwd: "/work/project",
		model: { provider: "fixture", id: "local" },
		sessionManager: {
			getBranch: () => {
				guard();
				return branch;
			},
			getSessionId: () => {
				guard();
				return sessionId;
			},
			getSessionFile: () => undefined,
			getLeafId: () => "leaf",
		},
		ui: {
			notify: (message: string) => {
				guard();
				notices.push(message);
			},
			pasteToEditor: () => {
				throw new Error("pasteToEditor must not be used");
			},
			setEditorText: (text: string) => {
				guard();
				editorText = text;
			},
			getEditorText: () => {
				guard();
				return editorText;
			},
			setStatus: () => {},
		},
	};
	const env = options.env ?? { PI_ANNOTATE_PORT: String(await freePort()) };
	const created = options.annotationDir === undefined;
	const annotationDir = options.annotationDir ?? mkdtempSync(join(tmpdir(), "native-annotation-"));
	if (created) cleanups.push(() => rmSync(annotationDir, { recursive: true, force: true }));
	annotation(pi as never, { env, refreshDelayMs: 0, longPollMs: 3000, annotationDir, sendReceiptTimeoutMs: options.sendReceiptTimeoutMs });
	const emit = async (event: string) => {
		for (const listener of listeners.get(event) ?? []) await listener({ type: event }, ctx);
		await delay(20);
	};
	const shutdown = () => emit("session_shutdown");
	cleanups.push(shutdown);
	const reviewDir = (id = sessionId) => join(annotationDir, "herdr", createHash("sha256").update(id).digest("hex"));
	const connection = (id = sessionId): Connection => {
		const file = join(reviewDir(id), "connection.json");
		return { ...JSON.parse(readFileSync(file, "utf8")), file };
	};
	return {
		ctx,
		env,
		commands,
		tools,
		activeTools: () => [...activeTools],
		setActiveTools: pi.setActiveTools,
		listeners,
		notices,
		userMessages,
		emitDispatched: (event: unknown) => emitDispatched(event),
		tabs,
		execCalls,
		annotationDir,
		emit,
		shutdown,
		connection,
		launch: (args = "") => commands.get("annotate-herdr")!(args, ctx),
		editor: () => editorText,
		branch: () => branch,
		setBranch: (next: unknown[]) => {
			branch = next;
		},
		makeStale: () => {
			stale = true;
		},
		switchSession: (id: string) => {
			sessionId = id;
		},
		reviewDir,
	};
}

describe("native command surface", () => {
	it("registers only /annotate-herdr", async () => {
		const t = await setup();
		assert.deepEqual([...t.commands.keys()], ["annotate-herdr"]);
	});

	it("refuses Herdr review over SSH or without a UI", async () => {
		for (const options of [{ env: { SSH_CONNECTION: "1 2 3 4" } }, { env: { SSH_TTY: "/dev/pts/1" } }]) {
			const t = await setup({ ...options, exec: async () => { throw new Error("Herdr must not run"); } });
			await t.launch();
			assert.match(t.notices.at(-1)!, /local Pi session/);
			assert.deepEqual(t.tabs, []);
		}
		const t = await setup({ hasUI: false, exec: async () => { throw new Error("Herdr must not run"); } });
		await t.launch();
		assert.deepEqual(t.tabs, []);
	});

	it("publishes an authenticated live source on interactive startup and revokes it at shutdown", async () => {
		const t = await setup({ mode: "tui" });
		await t.emit("session_start");
		const live = join(t.annotationDir, "live");
		const [file, ...others] = readdirSync(live);
		assert.ok(file);
		assert.deepEqual(others, []);
		const source = JSON.parse(readFileSync(join(live, file), "utf8"));
		assert.equal(statSync(join(live, file)).mode & 0o777, 0o600);
		assert.equal(source.cwd, "/work/project");
		assert.equal(source.sessionId, "session-a");
		assert.equal(t.execCalls.length, 0);
		assert.equal(t.activeTools().includes("annotate_review"), false);
		assert.equal((await call(source.port, source.sessionId, "GET", "snapshot", source.token)).status, 200);
		assert.equal((await call(source.port, source.sessionId, "GET", "review", source.token)).status, 200);
		assert.equal(t.activeTools().includes("annotate_review"), true);
		await t.shutdown();
		assert.deepEqual(readdirSync(live), []);
	});

	it("opens one terminal tab for concurrent calls and publishes the stable review connection", async () => {
		const t = await setup({ relativeHerdr: true });
		await Promise.all([t.launch(), t.launch()]);
		assert.equal(t.tabs.length, 1);
		const tab = t.tabs[0]!;
		assert.equal(tab.name, "Pi Annotation");
		assert.equal(tab.folder, "/work/project");
		assert.equal(tab.argv[0], process.execPath);
		assert.equal(tab.argv[2], "/work/project/Herdr CLI/herdr-app");
		assert.equal(tab.argv[3], process.execPath);
		assert.match(tab.argv[4]!, /\/bin\/pi-annotate\.mjs$/);
		assert.deepEqual(tab.argv.slice(5), ["--annotation-dir", t.annotationDir]);
		assert.equal(tab.mod, undefined);
		assert.equal(tab.props, undefined);
		assert.equal(t.execCalls.filter((args) => args[0] === "do").length, 1);
		const conn = t.connection();
		assert.equal(conn.sessionId, "session-a");
		assert.equal(conn.port, Number(t.env.PI_ANNOTATE_PORT));
		const dir = t.reviewDir();
		assert.equal(dirname(conn.file), dir);
		assert.equal(dir, join(t.annotationDir, "herdr", createHash("sha256").update("session-a").digest("hex")));
		assert.equal(statSync(conn.file).mode & 0o777, 0o600);
		assert.equal(statSync(dir).mode & 0o777, 0o700);
		const snapshot = await call(conn.port, conn.sessionId, "GET", "snapshot", conn.token);
		assert.equal(snapshot.status, 200);
		assert.deepEqual(JSON.parse(snapshot.body).items.map((item: { text: string }) => item.text), ["explain the cache", "The cache is LRU."]);
		const review = await call(conn.port, conn.sessionId, "GET", "review", conn.token);
		assert.equal(review.status, 200);
		assert.deepEqual(JSON.parse(review.body), { notes: [] });
		for (const endpoint of ["snapshot", "events?after=1", "review"]) {
			assert.equal((await call(conn.port, conn.sessionId, "GET", endpoint)).status, 403, endpoint);
		}
		assert.equal((await call(conn.port, conn.sessionId, "POST", "send", conn.token, { seq: 1, items: [{ quote: "x" }] })).status, 404);
	});

	it("replaces malformed cached tab data", async () => {
		const root = tempRoot("native-annotation-cache-");
		let opened = 0;
		const t = await setup({
			annotationDir: join(root, "annotation"),
			exec: async (command, args) => {
				if (command === "/usr/bin/which") return { code: 1, stdout: "", stderr: "", killed: false };
				if (args[0] === "ls") return { code: 0, stdout: '{"spaces":[]}', stderr: "", killed: false };
				assert.equal(args[1], "tab.new");
				return { code: 0, stdout: JSON.stringify({ tab: `tab-${++opened}`, terminal: `term-${opened}` }), stderr: "", killed: false };
			},
		});
		await t.launch();
		const cacheFile = join(t.reviewDir(), "tui-tab.json");
		const replacements = [
			["{", { tab: "tab-2", terminal: "term-2" }],
			['{"tab":"stale"}', { tab: "tab-3", terminal: "term-3" }],
		] as const;
		for (const [saved, replacement] of replacements) {
			writeFileSync(cacheFile, saved);
			await t.launch();
			assert.deepEqual(JSON.parse(readFileSync(cacheFile, "utf8")), replacement);
		}
	});

	it("opens a fresh review when a legacy cached tab only contains a user terminal", async () => {
		const legacy = { id: "tab-saved", terminals: [{ terminal: "term-user" }] };
		const opened = { tab: "tab-new", terminal: "term-review" };
		const selected: string[] = [];
		const t = await setup({
			exec: async (command, args) => {
				if (command === "/usr/bin/which") return { code: 1, stdout: "", stderr: "", killed: false };
				let data: unknown = {};
				if (args[0] === "ls") data = { spaces: [{ id: "space-1", tabs: [legacy] }] };
				if (args[1] === "tab.new") data = opened;
				if (args[1] === "pane.focus") selected.push(JSON.parse(args[2]).terminal);
				return { code: 0, stdout: JSON.stringify(data), stderr: "", killed: false };
			},
		});
		const dir = t.reviewDir();
		mkdirSync(dir, { recursive: true });
		const cache = join(dir, "tui-tab.json");
		writeFileSync(cache, JSON.stringify(legacy.id));
		await t.launch();
		assert.deepEqual(selected, []);
		assert.deepEqual(JSON.parse(readFileSync(cache, "utf8")), opened);
	});

	function movableReview() {
		const sibling = { terminal: "term-user" };
		const destination = { id: "tab-user", terminals: [sibling] };
		const source = { id: "space-1", tabs: [] as typeof destination[] };
		const spaces = [source, { id: "space-2", tabs: [destination] }];
		let opens = 0;
		let focused = sibling.terminal;
		let beforeFocus = () => {};
		const reply = (data: unknown) => ({ code: 0, stdout: JSON.stringify(data), stderr: "", killed: false });
		const exec = (command: string, args: string[]) => {
			if (command === "/usr/bin/which") return { ...reply(null), code: 1, stdout: "" };
			if (args[0] === "ls") return reply({ spaces });
			if (args[1] === "tab.new") {
				const tab = `tab-${++opens}`;
				const terminal = `term-${opens}`;
				source.tabs.push({ id: tab, terminals: [{ terminal }] });
				focused = terminal;
				return reply({ tab, terminal });
			}
			if (args[1] === "pane.focus") {
				beforeFocus();
				const { terminal } = JSON.parse(args[2]!);
				if (!spaces.some(space => space.tabs.some(tab => tab.terminals.some(slot => slot.terminal === terminal)))) {
					return reply({ error: "Terminal has no pane" });
				}
				focused = terminal;
				return reply({});
			}
			return reply({});
		};
		return {
			exec,
			opened: () => opens,
			focused: () => focused,
			move: () => {
				destination.terminals.push(...source.tabs.pop()!.terminals);
				focused = sibling.terminal;
			},
			quit: () => {
				for (const space of spaces) {
					for (const tab of space.tabs) tab.terminals = tab.terminals.filter(slot => slot.terminal !== "term-1");
					space.tabs = space.tabs.filter(tab => tab.terminals.length);
				}
				focused = sibling.terminal;
			},
			onFocus: (action: () => void) => { beforeFocus = action; },
		};
	}

	it("focuses the existing review after a move and opens a new one after it closes", async () => {
		const herdr = movableReview();
		const t = await setup({ exec: herdr.exec });
		await t.launch();
		const cache = join(t.reviewDir(), "tui-tab.json");
		herdr.move();
		await t.launch();
		assert.equal(herdr.opened(), 1);
		assert.equal(herdr.focused(), "term-1");
		assert.deepEqual(JSON.parse(readFileSync(cache, "utf8")), { tab: "tab-user", terminal: "term-1" });
		herdr.quit();
		await t.launch();
		assert.equal(herdr.opened(), 2);
		assert.equal(herdr.focused(), "term-2");
	});

	it("opens a fresh review if the old terminal quits just before focus", async () => {
		const herdr = movableReview();
		const t = await setup({ exec: herdr.exec });
		await t.launch();
		herdr.onFocus(herdr.quit);
		await t.launch();
		assert.equal(herdr.opened(), 2);
		assert.equal(herdr.focused(), "term-2");
		assert.deepEqual(JSON.parse(readFileSync(join(t.reviewDir(), "tui-tab.json"), "utf8")), { tab: "tab-2", terminal: "term-2" });
	});

	it("surfaces a focus failure without opening a duplicate while the review is live", async () => {
		const herdr = movableReview();
		const t = await setup({ exec: herdr.exec });
		await t.launch();
		const error = new Error("Herdr focus timed out");
		herdr.onFocus(() => { throw error; });
		await assert.rejects(t.launch(), error);
		assert.equal(herdr.opened(), 1);
	});

	it("reports malformed Herdr output as a command failure", async () => {
		for (const [operation, stdout, message] of [
			["ls", "not JSON", /malformed JSON/],
			["ls", "null", /malformed JSON/],
			["ls", '{"spaces":null}', /malformed space data/],
			["tab.new", "{}", /contains no tab ID/],
			["tab.new", '{"tab":"tab-1"}', /contains no terminal ID/],
		] as const) {
			const root = tempRoot("native-annotation-protocol-");
			const t = await setup({
				annotationDir: join(root, "annotation"),
				exec: async (_command, args) => {
					const out = args[0] === "ls" ? (operation === "ls" ? stdout : '{"spaces":[]}') : stdout;
					return { code: 0, stdout: out, stderr: "", killed: false };
				},
			});
			await assert.rejects(t.launch(), message);
		}
	});
});

describe("native review protocol", () => {
	it("activates the Main annotation tool only for a bound review and persists an immutable agent note", async () => {
		const root = tempRoot("native-annotation-agent-tool-");
		const t = await setup({ annotationDir: join(root, "annotation"), branch: [msg("u1", "user", "explain the cache")] });
		const tool = t.tools.get("annotate_review");
		assert.equal(tool.defaultActive, false);
		assert.equal(t.activeTools().includes("annotate_review"), false);
		await t.launch();
		const conn = t.connection();
		assert.equal(t.activeTools().includes("annotate_review"), true);
		t.setActiveTools(["read"]);
		await t.launch();
		assert.deepEqual(t.activeTools(), ["read", "annotate_review"]);
		const execute = (params: Record<string, unknown>) => tool.execute("call", params, undefined, undefined, t.ctx);
		const anchor = { itemId: "u1", start: 0, end: 17, quote: "explain the cache" };
		const pending = JSON.parse((await call(conn.port, conn.sessionId, "POST", "review", conn.token, { action: "save", anchor: { ...anchor, sourceText: anchor.quote }, text: "unsent draft" })).body).notes[0];
		const list = JSON.parse((await execute({ action: "list" })).content[0].text);
		assert.deepEqual(list.items.map((item: { id: string; lines: number }) => [item.id, item.lines]), [["u1", 1]]);
		assert.deepEqual(list.notes, []);
		const inspected = JSON.parse((await execute({ action: "inspect", itemId: "u1", offset: 1, limit: 1 })).content[0].text);
		assert.deepEqual(inspected.lines, [{ line: 1, text: "explain the cache" }]);
		const added = JSON.parse((await execute({ action: "add", itemId: "u1", line: 1, expectedText: "explain the cache", text: "main note" })).content[0].text);
		assert.deepEqual(added.note, { id: added.noteId, status: "agent", anchor, text: "main note", author: { kind: "main" } });
		assert.equal("notes" in added, false);
		const replied = JSON.parse((await execute({ action: "reply", noteId: added.noteId, text: "main reply" })).content[0].text);
		assert.deepEqual(replied.note, { id: replied.noteId, status: "agent", anchor, text: "main reply", author: { kind: "main" }, replyTo: added.noteId });
		const review = JSON.parse((await call(conn.port, conn.sessionId, "GET", "review", conn.token)).body);
		assert.deepEqual(review.notes, [pending, added.note, replied.note]);
		const after = JSON.parse((await execute({ action: "list" })).content[0].text);
		assert.deepEqual(after.notes.map((note: { id: string }) => note.id), [added.noteId, replied.noteId]);
		await assert.rejects(execute({ action: "add", itemId: "u1", line: 1, expectedText: "stale", text: "late" }), /source line changed/i);
		t.setBranch([msg("u1", "user", "explain the result")]);
		assert.deepEqual(JSON.parse((await call(conn.port, conn.sessionId, "GET", "review", conn.token)).body).notes, [pending]);
		assert.deepEqual(JSON.parse((await execute({ action: "list" })).content[0].text).notes, []);
		await assert.rejects(execute({ action: "reply", noteId: added.noteId, text: "late" }), /anchored source text changed/i);
		await t.shutdown();
		assert.equal(t.activeTools().includes("annotate_review"), false);
	});


	async function reviewSession(root: string, options: Parameters<typeof setup>[0] = {}) {
		const t = await setup({ ...options, annotationDir: join(root, "annotation") });
		await t.launch();
		const conn = t.connection();
		const request = (body?: unknown) => call(conn.port, conn.sessionId, body === undefined ? "GET" : "POST", "review", conn.token, body);
		return { t, conn, request, staged: join(dirname(conn.file), "notes.json.tmp") };
	}

	it("removes the Main annotation tool when another source replaces the review server", async () => {
		const original = await reviewSession(tempRoot("native-annotation-old-owner-"));
		const replacement = await reviewSession(tempRoot("native-annotation-new-owner-"), { sessionId: "session-b" });
		assert.deepEqual(original.t.activeTools(), ["read", "bash", "edit", "write"]);
		assert.deepEqual(replacement.t.activeTools(), ["read", "bash", "edit", "write", "annotate_review"]);
	});

	it("starts a thread after its source reopens a replaced server", async () => {
		const { t } = await reviewSession(tempRoot("native-annotation-reopen-"));
		await reviewSession(tempRoot("native-annotation-replacement-"), { sessionId: "session-b" });
		await t.launch();
		const conn = t.connection();
		const createId = randomUUID();
		const response = await call(conn.port, conn.sessionId, "POST", "review", conn.token, { action: "start", createId, text: "question" });
		assert.equal(response.status, 200, response.body);
		assert.equal(JSON.parse(response.body).noteId, createId);
		const file = join(dirname(conn.file), `${createId}.jsonl`);
		for (let i = 0; i < 100 && !existsSync(file); i++) await delay(10);
		assert.ok(existsSync(file), "reopened source did not publish its child session");
	});

	it("bounds model results while keeping full long-line anchors in Herdr", async () => {
		const huge = `${"minified".repeat(20000)} original tail`;
		const prefix = "earlier line\r\n".repeat(50000);
		const branch = (text: string) => [msg("a1", "assistant", `${prefix}${text}\r\nlast line\n`)];
		const { t, request } = await reviewSession(tempRoot("native-annotation-long-line-"), { branch: branch(huge) });
		const tool = t.tools.get("annotate_review");
		const execute = async (params: Record<string, unknown>) => {
			const result = await tool.execute("call", params, undefined, undefined, t.ctx);
			assert.ok(result.content[0].text.length < 5000);
			assert.ok(JSON.stringify(result.details).length < 5000);
			return JSON.parse(result.content[0].text);
		};
		const list = await execute({ action: "list" });
		assert.equal(list.items[0].lines, 50002);
		assert.deepEqual(list.items[0].preview, [{ line: 1, text: "earlier line" }, { line: 2, text: "earlier line" }]);
		const inspect = { action: "inspect", itemId: "a1", offset: 50001, limit: 1 };
		const page = await execute(inspect);
		assert.equal(page.item.lines, 50002);
		assert.equal(page.truncated, true);
		const [line] = page.lines;
		assert.equal(page.lines.length, 1);
		assert.equal(line.line, 50001);
		assert.ok(huge.startsWith(line.text.replace(/…$/, "")));
		assert.equal(line.lineVersion, createHash("sha256").update(huge).digest("hex"));
		assert.deepEqual((await execute({ ...inspect, offset: 50002 })).lines, [{ line: 50002, text: "last line" }]);
		const noteText = "n".repeat(4000);
		const add = { action: "add", itemId: "a1", line: 50001, text: noteText };
		await assert.rejects(execute(add), /expectedText or lineVersion.*required/i);
		await assert.rejects(execute({ ...add, expectedText: line.text }), /inspect the item again/i);
		t.setBranch(branch(`${huge} updated`));
		await assert.rejects(execute({ ...add, lineVersion: line.lineVersion }), /inspect the item again/i);
		t.setBranch(branch(huge));
		const verified = { ...add, lineVersion: line.lineVersion };
		await assert.rejects(execute({ ...verified, text: `${noteText}x` }), /4000 characters/i);
		const added = await execute(verified);
		await assert.rejects(execute({ action: "reply", noteId: added.noteId, text: `${noteText}x` }), /4000 characters/i);
		const replied = await execute({ action: "reply", noteId: added.noteId, text: "reply" });
		assert.equal(replied.note.replyTo, added.noteId);
		const last = await execute({ ...add, line: 50002, expectedText: "last line", text: "last note" });
		const earlier = await execute({ ...add, line: 50000, expectedText: "earlier line", text: "earlier note" });
		const listed = await execute({ action: "list" });
		assert.deepEqual(listed.notes.map((note: { id: string; anchor: { line: number } }) => [note.id, note.anchor.line]), [
			[added.noteId, 50001], [replied.noteId, 50001], [last.noteId, 50002], [earlier.noteId, 50000],
		]);
		const review = JSON.parse((await request()).body);
		const start = "earlier line\n".length * 50000;
		const anchor = { itemId: "a1", start, end: start + huge.length, quote: huge };
		const lastStart = anchor.end + 1;
		assert.deepEqual(review.notes.map((note: { anchor: unknown }) => note.anchor), [
			anchor,
			anchor,
			{ itemId: "a1", start: lastStart, end: lastStart + "last line".length, quote: "last line" },
			{ itemId: "a1", start: start - "earlier line\n".length, end: start - 1, quote: "earlier line" },
		]);
		assert.equal(review.notes[0].text, noteText);
	});

	it("pages independently to older Main transcript items and notes", async () => {
		const root = tempRoot("native-annotation-agent-pages-");
		const branch = Array.from({ length: 41 }, (_, i) => msg(`u${i + 1}`, "user", `source line ${i + 1}`));
		const { t } = await reviewSession(root, { branch });
		const tool = t.tools.get("annotate_review");
		const execute = async (params: Record<string, unknown>) =>
			JSON.parse((await tool.execute("call", params, undefined, undefined, t.ctx)).content[0].text);
		const noteIds = [];
		for (const { id, message } of branch) {
			const { noteId } = await execute({ action: "add", itemId: id, line: 1, expectedText: message.content, text: `note on ${id}` });
			noteIds.push(noteId);
		}

		const latest = await execute({ action: "list" });
		assert.deepEqual([latest.offset, latest.noteOffset, latest.totalItems, latest.totalNotes], [2, 2, 41, 41]);
		assert.deepEqual(latest.items.map((item: { id: string }) => item.id), branch.slice(1).map((item) => item.id));
		assert.deepEqual(latest.notes.map((note: { id: string }) => note.id), noteIds.slice(1));

		const olderItems = await execute({ action: "list", offset: 1 });
		assert.deepEqual([olderItems.offset, olderItems.noteOffset, olderItems.items[0].id, olderItems.notes[0].id], [1, 2, "u1", noteIds[1]]);
		const olderNotes = await execute({ action: "list", noteOffset: 1 });
		assert.deepEqual([olderNotes.offset, olderNotes.noteOffset, olderNotes.items[0].id, olderNotes.notes[0].id], [2, 1, "u2", noteIds[0]]);
	});

	it("batches one source message, waits for its user event, and replays its receipt after reopening", async () => {
		const root = tempRoot("native-annotation-send-");
		const branch = [msg("u1", "user", "Please **explain** the cache")];
		const { t, request } = await reviewSession(root, { branch });
		t.ctx.ui.setEditorText("unfinished editor draft");
		const anchor = { itemId: "u1", start: 0, end: 18, quote: "Please explain", sourceText: "Please **explain**" };
		const saved = await request({ action: "save", anchor, text: "why?" });
		assert.equal(saved.status, 200);
		const second = await request({ action: "save", anchor, text: "what invalidates it?" });
		assert.equal(second.status, 200);
		const { notes } = JSON.parse(second.body) as { notes: { id: string; anchor: typeof anchor; version: string }[] };
		assert.deepEqual(notes.map(note => note.anchor), [anchor, anchor]);
		const payload = { action: "send", requestId: randomUUID(), noteIds: notes.map(note => note.id), noteVersions: notes.map(note => note.version), text: "also this" };
		t.ctx.isIdle = () => false;
		assert.match((await request(payload)).body, /busy/i);
		assert.deepEqual(t.userMessages, []);
		t.ctx.isIdle = () => true;
		const sent = request(payload);
		for (let i = 0; i < 100 && !t.userMessages.length; i++) await delay(5);
		const message = "> Please explain\n\nwhy?\n\n> Please explain\n\nwhat invalidates it?\n\nalso this";
		assert.deepEqual(t.userMessages, [{ message, delivery: { expandPromptTemplates: false } }]);
		const listener = t.listeners.get("message_end")![0]!;
		await listener({ message: { role: "user", content: message } }, { sessionManager: { getSessionId: () => "other" } });
		await listener({ message: { role: "user", content: "different" } }, t.ctx);
		assert.deepEqual(JSON.parse((await request()).body).notes.map((note: { status: string }) => note.status), ["pending", "pending"]);
		assert.match((await request({ action: "check-send", requestId: payload.requestId })).body, /still in progress/i);
		assert.match((await request(payload)).body, /still in progress/i);
		for (const outcome of ["sent", "not-sent"]) {
			const refused = await request({ action: "resolve-send", requestId: payload.requestId, outcome });
			assert.equal(refused.status, 409);
			assert.match(refused.body, /still in progress/i);
		}
		await t.emitDispatched({ message: { role: "user", content: [{ type: "text", text: message }] } });
		const ack = JSON.parse((await sent).body);
		assert.equal(ack.sentRequestId, payload.requestId);
		assert.deepEqual(ack.notes.map((note: { status: string }) => note.status), ["sent", "sent"]);
		assert.equal(t.editor(), "unfinished editor draft");
		await t.shutdown();
		const reopened = await reviewSession(root, { branch });
		assert.deepEqual(JSON.parse((await reopened.request(payload)).body), ack);
		assert.equal((await reopened.request({ ...payload, text: "different" })).status, 409);
		assert.match((await reopened.request({ ...payload, noteVersions: ["another version", payload.noteVersions[1]] })).body, /already used/i);
		assert.deepEqual(reopened.t.userMessages, []);
	});

	for (const outcome of ["sent", "not-sent"] as const) {
		it(`resolves a persisted unknown receipt as ${outcome} without sending again`, async () => {
			const root = tempRoot("native-annotation-resolution-");
			const first = await reviewSession(root, { sendReceiptTimeoutMs: 5 });
			const save = { action: "save", anchor: { itemId: "u1", start: 0, end: 7, quote: "explain" }, text: "why?" };
			const { noteId, notes: [note] } = JSON.parse((await first.request(save)).body);
			const send = { action: "send", requestId: randomUUID(), noteIds: [noteId], noteVersions: [note.version], text: "" };
			const resolve = { action: "resolve-send", requestId: send.requestId, outcome };
			const check = { action: "check-send", requestId: send.requestId };
			const unknown = await first.request(send);
			assert.equal(unknown.status, 409);
			assert.match(unknown.body, /receipt unknown/i);
			assert.deepEqual(await first.request(check), unknown);
			assert.match((await first.request({ action: "delete", noteId })).body, /receipt unknown/i);
			await first.t.shutdown();
			const second = await reviewSession(root);
			assert.equal((await second.request({ ...resolve, outcome: undefined })).status, 409);
			const resolved = await second.request(resolve);
			assert.equal(resolved.status, 200);
			const ack = JSON.parse(resolved.body);
			assert.equal(ack[outcome === "sent" ? "sentRequestId" : "resolvedRequestId"], send.requestId);
			assert.equal(ack.notes[0].status, outcome === "sent" ? "sent" : "pending");
			await second.t.shutdown();
			const third = await reviewSession(root);
			assert.deepEqual(JSON.parse((await third.request(resolve)).body), ack);
			const replay = await third.request(send);
			if (outcome === "sent") {
				assert.deepEqual(JSON.parse(replay.body), ack);
				assert.deepEqual(await third.request(check), replay);
			} else {
				assert.equal(replay.status, 409);
				assert.match(replay.body, /was not sent/i);
				assert.deepEqual(await third.request(check), replay);
				const edit = { ...save, noteId, expectedText: save.text, text: "updated" };
				assert.equal((await third.request(edit)).status, 200);
			}
			assert.deepEqual(third.t.userMessages, []);
		});
	}

	it("blocks a new free-text send after restart until the prior receipt is reconciled", async () => {
		const root = tempRoot("native-annotation-free-text-lock-");
		const first = await reviewSession(root, { sendReceiptTimeoutMs: 5 });
		const send = { action: "send", requestId: randomUUID(), noteIds: [], noteVersions: [], text: "Send this once" };
		assert.match((await first.request(send)).body, /receipt unknown/i);
		assert.deepEqual(first.t.userMessages.map(({ message }) => message), [send.text]);
		await first.t.shutdown();

		const second = await reviewSession(root, { sendReceiptTimeoutMs: 1000 });
		const duplicate = { ...send, requestId: randomUUID() };
		const conflict = await second.request(duplicate);
		assert.equal(conflict.status, 409);
		assert.equal(JSON.parse(conflict.body).pendingSendRequestId, send.requestId);
		const absent = await second.request({ action: "check-send", requestId: duplicate.requestId });
		assert.equal(absent.status, 409);
		assert.equal(JSON.parse(absent.body).pendingSendRequestId, send.requestId);
		assert.deepEqual(second.t.userMessages, []);

		const resolved = await second.request({ action: "resolve-send", requestId: send.requestId, outcome: "sent" });
		assert.equal(JSON.parse(resolved.body).sentRequestId, send.requestId);
		await second.t.shutdown();
		const third = await reviewSession(root, { sendReceiptTimeoutMs: 1000 });
		const delayed = await third.request(duplicate);
		assert.equal(delayed.status, 409);
		assert.match(delayed.body, /was not sent/i);
		assert.deepEqual(third.t.userMessages, []);
		const newSend = { ...duplicate, requestId: randomUUID() };
		const next = third.request(newSend);
		for (let i = 0; i < 100 && !third.t.userMessages.length; i++) await delay(5);
		assert.deepEqual(third.t.userMessages.map(({ message }) => message), [send.text]);
		await third.t.emitDispatched({ message: { role: "user", content: send.text } });
		assert.equal(JSON.parse((await next).body).sentRequestId, newSend.requestId);
	});

	it("keeps a timed-out receipt unknown for identical independent text and confirms the actual dispatch", async () => {
		const root = tempRoot("native-annotation-late-");
		const { t, request } = await reviewSession(root, { sendReceiptTimeoutMs: 5 });
		const save = { action: "save", anchor: { itemId: "u1", start: 0, end: 7, quote: "explain" }, text: "why?" };
		const { noteId, notes: [note] } = JSON.parse((await request(save)).body);
		const payload = { action: "send", requestId: randomUUID(), noteIds: [noteId], noteVersions: [note.version], text: "late acceptance" };
		assert.match((await request(payload)).body, /receipt unknown/i);
		const event = { message: { role: "user", content: "> explain\n\nwhy?\n\nlate acceptance" } };
		await t.listeners.get("message_end")![0]!(event, t.ctx);
		assert.match((await request(payload)).body, /receipt unknown/i);
		assert.equal(JSON.parse((await request()).body).notes[0].status, "pending");
		await t.emitDispatched(event);
		const replay = await request(payload);
		assert.equal(replay.status, 200);
		assert.equal(JSON.parse(replay.body).sentRequestId, payload.requestId);
		assert.equal(JSON.parse(replay.body).notes[0].status, "sent");
		assert.equal(t.userMessages.length, 1);
	});

	it("rejects a not-sent resolution while a late source event is still possible", async () => {
		const root = tempRoot("native-annotation-live-uncertainty-");
		const { t, request } = await reviewSession(root, { sendReceiptTimeoutMs: 5 });
		const save = { action: "save", anchor: { itemId: "u1", start: 0, end: 7, quote: "explain" }, text: "why?" };
		const { noteId, notes: [note] } = JSON.parse((await request(save)).body);
		const payload = { action: "send", requestId: randomUUID(), noteIds: [noteId], noteVersions: [note.version], text: "" };
		const check = { action: "check-send", requestId: payload.requestId };
		const unknown = await request(payload);
		assert.equal(unknown.status, 409);
		assert.match(unknown.body, /may still deliver/i);
		assert.deepEqual(await request(check), unknown);
		assert.deepEqual(await request({ ...check, action: "resolve-send", outcome: "not-sent" }), unknown);
		assert.match((await request({ ...payload, requestId: randomUUID() })).body, /receipt unknown/i);
		await t.emitDispatched({ message: { role: "user", content: t.userMessages[0]!.message } });
		const acknowledged = await request(check);
		assert.equal(acknowledged.status, 200);
		assert.equal(JSON.parse(acknowledged.body).sentRequestId, payload.requestId);
		assert.equal(JSON.parse(acknowledged.body).notes[0].status, "sent");
		assert.match((await request({ ...payload, requestId: randomUUID() })).body, /only current pending notes/i);
		assert.equal(t.userMessages.length, 1);
	});

	it("allows confirming a live timed-out send after seeing it in Main Pi", async () => {
		const root = tempRoot("native-annotation-manual-sent-");
		const { t, request } = await reviewSession(root, { sendReceiptTimeoutMs: 5 });
		const payload = { action: "send", requestId: randomUUID(), noteIds: [], noteVersions: [], text: "Observed in Main Pi" };
		assert.match((await request(payload)).body, /may still deliver/i);
		const resolved = await request({ action: "resolve-send", requestId: payload.requestId, outcome: "sent" });
		assert.equal(resolved.status, 200);
		assert.equal(JSON.parse(resolved.body).sentRequestId, payload.requestId);
		assert.deepEqual(await request(payload), resolved);
		assert.equal(t.userMessages.length, 1);
	});

	it("retries saving a known receipt without dispatching or allowing abandonment", async () => {
		const root = tempRoot("native-annotation-receipt-write-");
		const { t, request, staged } = await reviewSession(root);
		const payload = { action: "send", requestId: randomUUID(), noteIds: [], noteVersions: [], text: "accepted" };
		const sent = request(payload);
		for (let i = 0; i < 100 && !t.userMessages.length; i++) await delay(5);
		assert.equal(t.userMessages.length, 1);
		mkdirSync(staged);
		await t.emitDispatched({ message: { role: "user", content: payload.text } });
		const failed = await sent;
		assert.equal(failed.status, 409);
		assert.match(failed.body, /accepted the message, but the receipt could not be saved/i);
		rmSync(staged, { recursive: true });
		assert.equal((await request({ action: "resolve-send", requestId: payload.requestId, outcome: "not-sent" })).status, 409);
		const replay = await request({ action: "check-send", requestId: payload.requestId });
		assert.equal(replay.status, 200);
		assert.equal(JSON.parse(replay.body).sentRequestId, payload.requestId);
		assert.equal(t.userMessages.length, 1);
	});

	it("releases notes after a synchronous dispatch failure without allowing the old request to send", async () => {
		const root = tempRoot("native-annotation-dispatch-failure-");
		let fail = true;
		const { t, request } = await reviewSession(root, { beforeSend: () => { if (fail) throw new Error("Dispatch refused"); } });
		const save = { action: "save", anchor: { itemId: "u1", start: 0, end: 7, quote: "explain" }, text: "why?" };
		const { noteId, notes: [note] } = JSON.parse((await request(save)).body);
		const payload = { action: "send", requestId: randomUUID(), noteIds: [noteId], noteVersions: [note.version], text: "" };
		assert.match((await request(payload)).body, /was not sent/i);
		fail = false;
		assert.match((await request(payload)).body, /was not sent/i);
		assert.deepEqual(t.userMessages, []);
		assert.equal((await request({ ...save, noteId, expectedText: save.text, text: "edit now" })).status, 200);
	});

	for (const changed of ["text", "quote", "range"] as const) {
		it(`rejects sending a note whose ${changed} changed in another review view without reserving it`, async () => {
			const { t, request } = await reviewSession(tempRoot("native-annotation-stale-send-"), { sendReceiptTimeoutMs: 5 });
			const anchor = { itemId: "u1", start: 0, end: 7, quote: "explain" };
			const save = { action: "save", anchor, text: "seen comment" };
			const { noteId, notes: [observed] } = JSON.parse((await request(save)).body);
			const send = { action: "send", requestId: randomUUID(), noteIds: [noteId], noteVersions: [observed.version], text: "main draft" };
			const edit = { ...save, noteId, expectedText: save.text };
			if (changed === "text") edit.text = "new comment";
			if (changed === "quote") edit.anchor = { ...anchor, quote: "different quote" };
			if (changed === "range") {
				t.setBranch([msg("u1", "user", "explain again: explain")]);
				edit.anchor = { ...anchor, start: 15, end: 22 };
			}
			const edited = await request(edit);
			assert.equal(edited.status, 200);

			const rejected = await request(send);
			assert.deepEqual(t.userMessages, []);
			assert.equal(rejected.status, 409);
			assert.match(rejected.body, /changed.*before sending/i);
			assert.match((await request({ action: "check-send", requestId: send.requestId })).body, /was not sent/i);
			assert.deepEqual(JSON.parse((await request()).body).notes, JSON.parse(edited.body).notes);
		});
	}

	it("rejects acting on a draft that changed after another view selected it", async () => {
		const { t, request } = await reviewSession(tempRoot("annotation-stale-draft-"));
		const anchor = { itemId: "u1", start: 0, end: 7, quote: "explain" };
		const { noteId, notes: [observed] } = JSON.parse((await request({ action: "save", anchor, text: "shown draft" })).body);
		const changed = await request({ action: "save", noteId, anchor, expectedText: "shown draft", text: "changed draft" });
		assert.equal(changed.status, 200);
		const actions = [
			{ action: "start", noteId, destination: "original", expectedVersion: observed.version },
			{ action: "delete", noteId, expectedVersion: observed.version },
			{ action: "deliver", noteIds: [noteId], noteVersions: [observed.version] },
		];
		for (const action of actions) assert.equal((await request(action)).status, 409);
		assert.deepEqual(t.userMessages, []);
		assert.equal(t.editor(), "");
		assert.deepEqual(JSON.parse((await request()).body).notes, JSON.parse(changed.body).notes);
	});

	it("checks a persisted legacy send by ID without dispatching", async () => {
		const root = tempRoot("native-annotation-legacy-send-");
		const first = await reviewSession(root);
		const { noteId } = JSON.parse((await first.request({ action: "save", anchor: { itemId: "u1", start: 0, end: 7, quote: "explain" }, text: "why?" })).body);
		const requestId = randomUUID();
		const noteIds = [noteId];
		const text = "old draft";
		const digest = createHash("sha256").update(JSON.stringify([noteIds, text])).digest("hex");
		const file = join(dirname(first.conn.file), "notes.json");
		await first.t.shutdown();
		const notes = JSON.parse(readFileSync(file, "utf8"));
		writeFileSync(file, JSON.stringify([...notes, { id: requestId, status: "receipt", confirmed: false, digest, noteIds }]));

		const { t, request } = await reviewSession(root);
		const checked = await request({ action: "check-send", requestId });
		assert.equal(checked.status, 409);
		assert.match(checked.body, /receipt unknown/i);
		assert.equal((await request({ action: "send", requestId, noteIds, text })).status, 409);
		assert.equal((await request({ action: "resolve-send", requestId, outcome: "not-sent" })).status, 200);
		assert.match((await request({ action: "check-send", requestId })).body, /was not sent/i);
		assert.deepEqual(t.userMessages, []);
	});

	it("rejects rewritten source anchors including legacy notes and sends a matching legacy quote", async () => {
		const { t, request } = await reviewSession(tempRoot("native-annotation-rewritten-"));
		const legacy = { itemId: "u1", start: 0, end: 7, quote: "explain" };
		const save = async (anchor: typeof legacy & { sourceText?: string }) => {
			const { noteId, notes } = JSON.parse((await request({ action: "save", anchor, text: "why?" })).body);
			return notes.find((note: { id: string }) => note.id === noteId);
		};
		const stale = await save({ ...legacy, sourceText: "explain" });
		const supported = await save(legacy);
		t.setBranch([msg("u1", "user", "rewrite the cache")]);
		const payload = { action: "send", requestId: randomUUID(), noteIds: [stale.id, supported.id], noteVersions: [stale.version, supported.version], text: "" };
		const rejected = await request(payload);
		assert.equal(rejected.status, 409);
		assert.match(rejected.body, /only current pending notes/i);
		assert.deepEqual(t.userMessages, []);
		const legacyOnly = { ...payload, noteIds: [supported.id], noteVersions: [supported.version] };
		assert.equal((await request(legacyOnly)).status, 409);
		assert.deepEqual(t.userMessages, []);
		t.setBranch([msg("u1", "user", "explain the cache")]);
		const sent = request(legacyOnly);
		for (let i = 0; i < 100 && !t.userMessages.length; i++) await delay(5);
		await t.emitDispatched({ message: { role: "user", content: "> explain\n\nwhy?" } });
		assert.deepEqual(JSON.parse((await sent).body).notes.map(({ id, status }: { id: string; status: string }) => [id, status]), [[stale.id, "pending"], [supported.id, "sent"]]);
	});

	it("rejects stale and unguarded updates without replacing a newer pending note", async () => {
		const root = tempRoot("native-annotation-save-");
		const { request } = await reviewSession(root);
		const original = { action: "save", anchor: { itemId: "u1", start: 0, end: 7, quote: "explain" }, text: "first" };
		const initial = await request(original);
		assert.equal(initial.status, 200);
		const { noteId } = JSON.parse(initial.body);
		const edit = { ...original, noteId, expectedText: "first", text: "second" };
		const accepted = await request(edit);
		assert.equal(accepted.status, 200);
		assert.equal(JSON.parse(accepted.body).noteId, noteId);
		for (const expectedText of ["first", undefined]) {
			const rejected = await request({ ...edit, expectedText, text: "stale draft" });
			assert.equal(rejected.status, 409);
			assert.match(rejected.body, /note changed/i);
		}
		assert.deepEqual(JSON.parse((await request()).body).notes, JSON.parse(accepted.body).notes);
		const next = await request({ ...edit, expectedText: "second", text: "third" });
		assert.equal(next.status, 200);
		const { notes: [{ version, ...note }], noteId: savedId } = JSON.parse(next.body);
		assert.equal(savedId, noteId);
		assert.notEqual(version, JSON.parse(accepted.body).notes[0].version);
		assert.deepEqual(note, { id: noteId, status: "pending", anchor: original.anchor, text: "third" });
	});

	it("acknowledges a create replay after reconnect without rewriting, duplicating, or restoring a deleted note", async () => {
		const root = tempRoot("native-annotation-replay-");
		const first = await reviewSession(root);
		const createId = randomUUID();
		const anchor = { itemId: "u1", start: 0, end: 7, quote: "explain" };
		const create = { action: "save", createId, anchor, text: "first" };
		assert.equal((await first.request({ ...create, createId: "../not-a-uuid" })).status, 409);
		assert.equal((await first.request(create)).status, 200);
		const edit = { action: "save", noteId: createId, expectedText: "first", anchor, text: "updated" };
		const edited = await first.request(edit);
		assert.equal(edited.status, 200);
		await first.t.shutdown();
		const reopened = await reviewSession(root);
		const branch = reopened.t.branch();
		mkdirSync(reopened.staged);
		const replay = await reopened.request(create);
		assert.equal(replay.status, 200);
		assert.deepEqual(JSON.parse(replay.body), JSON.parse(edited.body));
		reopened.t.setBranch([]);
		const offBranch = await reopened.request(create);
		assert.equal(offBranch.status, 200);
		assert.deepEqual(JSON.parse(offBranch.body), { notes: [], noteId: createId });
		reopened.t.setBranch(branch);
		rmSync(reopened.staged, { recursive: true });
		assert.equal((await reopened.request({ action: "delete", noteId: createId })).status, 200);
		const deleted = await reopened.request(create);
		assert.equal(deleted.status, 200);
		assert.deepEqual(JSON.parse(deleted.body), { notes: [], noteId: createId });
	});

	it("appends only current pending notes using rendered quotes and reports delivery failures", async () => {
		const root = tempRoot("native-annotation-");
		const t = await setup({ annotationDir: join(root, "annotation"), editor: "draft", branch: [msg("u1", "user", "Please **explain** the cache")] });
		await t.launch();
		const conn = t.connection();
		const post = (body: unknown) => call(conn.port, conn.sessionId, "POST", "review", conn.token, body);
		const item = JSON.parse((await call(conn.port, conn.sessionId, "GET", "snapshot", conn.token)).body).items[0];
		assert.equal((await call(conn.port, conn.sessionId, "GET", "review", "wrong")).status, 403);
		assert.equal((await call(conn.port, conn.sessionId, "POST", "send", conn.token, { seq: 1, delivery: "agent", items: [{ quote: "x" }] })).status, 404);
		const saved = await post({ action: "save", anchor: { itemId: item.id, start: 0, end: 18, quote: "Please explain" }, text: "why?" });
		assert.equal(saved.status, 200);
		const id = JSON.parse(saved.body).notes[0].id;
		assert.equal(JSON.parse(saved.body).noteId, id);
		const cloned = JSON.parse((await post({ action: "save", anchor: { itemId: item.id, start: 0, end: 18, quote: "Please explain" }, text: "clone" })).body);
		assert.equal(cloned.noteId, cloned.notes.find((note: { text: string }) => note.text === "clone").id);
		const edited = JSON.parse((await post({ action: "save", noteId: id, expectedText: "why?", anchor: { itemId: item.id, start: 0, end: 18, quote: "Please explain" }, text: "why?" })).body);
		assert.equal(edited.noteId, id);
		const branch = t.branch();
		t.setBranch([]);
		assert.equal((await post({ action: "deliver", noteIds: [id] })).status, 409);
		t.setBranch(branch);
		const notesFile = join(dirname(conn.file), "notes.json");
		mkdirSync(`${notesFile}.tmp`);
		const originalNotify = t.ctx.ui.notify;
		t.ctx.ui.notify = () => { throw new Error("notification failed"); };
		const failed = await post({ action: "deliver", noteIds: [id] });
		t.ctx.ui.notify = originalNotify;
		assert.equal(failed.status, 409);
		assert.equal(t.editor(), "draft");
		assert.match(failed.body, /could not save/i);
		assert.deepEqual(JSON.parse((await call(conn.port, conn.sessionId, "GET", "review", conn.token)).body).notes.map(({ version: _version, ...note }: { version?: string }) => note), JSON.parse(readFileSync(notesFile, "utf8")));
		rmSync(`${notesFile}.tmp`, { recursive: true });
		const setEditorText = t.ctx.ui.setEditorText;
		t.ctx.ui.setEditorText = (text) => {
			assert.equal(JSON.parse(readFileSync(notesFile, "utf8"))[0].status, "appended");
			setEditorText(text);
		};
		const notify = t.ctx.ui.notify;
		t.ctx.ui.notify = (message) => {
			if (message.startsWith("annotate: appended")) throw new Error("notification failed");
			notify(message);
		};
		assert.equal((await post({ action: "deliver", noteIds: [id] })).status, 200);
		assert.match(t.editor(), /^draft[\s\S]*> Please explain[\s\S]*why\?/);
		assert.equal((await post({ action: "deliver", noteIds: [id] })).status, 409);
		const draft = t.editor();
		t.ctx.ui.setEditorText = () => { throw new Error("editor write failed"); };
		const rejected = await post({ action: "deliver", noteIds: [cloned.noteId] });
		assert.equal(rejected.status, 409);
		assert.match(rejected.body, /batch was consumed/i);
		assert.equal(t.editor(), draft);
		assert.equal((await post({ action: "deliver", noteIds: [cloned.noteId] })).status, 409);
		assert.equal(JSON.parse(readFileSync(notesFile, "utf8"))[1].status, "appended");
		assert.deepEqual(t.userMessages, []);
	});

	it("requires the native capability, same origin, and a current session", async () => {
		const t = await setup();
		await t.launch();
		const conn = t.connection();
		assert.equal((await call(conn.port, conn.sessionId, "GET", "review")).status, 403);
		assert.equal((await call(conn.port, conn.sessionId, "GET", "review", "wrong")).status, 403);
		assert.equal((await call(conn.port, conn.sessionId, "GET", "review", conn.token, undefined, "http://evil.example")).status, 403);
		assert.equal((await call(conn.port, "other-session", "GET", "review", conn.token)).status, 403);
		assert.equal((await call(conn.port, conn.sessionId, "GET", "review", conn.token, undefined, `http://127.0.0.1:${conn.port}`)).status, 200);
		assert.equal((await call(conn.port, conn.sessionId, "GET", "snapshot", conn.token)).status, 200);
	});

	it("keeps review notes and releases the owner lock when the session shuts down", async () => {
		const root = tempRoot("native-annotation-persist-");
		const first = await setup({ annotationDir: join(root, "annotation") });
		await first.launch();
		const conn = first.connection();
		const saved = await call(conn.port, conn.sessionId, "POST", "review", conn.token, { action: "save", anchor: { itemId: "u1", start: 0, end: 7, quote: "explain" }, text: "keep me" });
		assert.equal(saved.status, 200);
		await first.shutdown();
		const second = await setup({ annotationDir: join(root, "annotation") });
		await second.launch();
		const next = second.connection();
		const review = await call(next.port, next.sessionId, "GET", "review", next.token);
		assert.equal(review.status, 200);
		assert.deepEqual(JSON.parse(review.body).notes, JSON.parse(saved.body).notes);
	});
});

describe("native live updates", () => {
	it("pushes appended messages and branch resets after message_end and session_tree", async () => {
		const t = await setup();
		await t.launch();
		const conn = t.connection();
		const poll = call(conn.port, conn.sessionId, "GET", "events?after=1", conn.token);
		await delay(50);
		t.setBranch([...t.branch(), msg("a2", "assistant", [{ type: "text", text: "Second reply" }])]);
		await t.emit("message_end");
		const appended = await poll;
		assert.equal(appended.status, 200);
		assert.deepEqual(JSON.parse(appended.body), { version: 2, reset: false, items: [{ id: "a2", kind: "assistant", label: "Assistant", text: "Second reply" }] });
		const reset = call(conn.port, conn.sessionId, "GET", "events?after=2", conn.token);
		await delay(50);
		t.setBranch([msg("u2", "user", "new branch")]);
		await t.emit("session_tree");
		assert.deepEqual(JSON.parse((await reset).body), { version: 3, reset: true, items: [{ id: "u2", kind: "user", label: "You", text: "new branch" }] });
	});
});

describe("native handoff", () => {
	async function connect(source: Awaited<ReturnType<typeof setup>>, id: string): Promise<Connection> {
		await source.launch();
		return source.connection(id);
	}

	it("keeps native review data and capabilities bound to the original source", async () => {
		const root = tempRoot("annotation-handoff-");
		const annotationDir = join(root, "annotation");
		let original: Awaited<ReturnType<typeof setup>>;
		let replacement: Awaited<ReturnType<typeof setup>>;
		original = await setup({
			annotationDir,
			newSession: async () => {
				await original.shutdown();
				original.makeStale();
				replacement = await setup({ annotationDir, sessionId: "session-b" });
				await replacement.emit("session_start");
				return { cancelled: false };
			},
		});
		const old = await connect(original, "session-a");
		assert.equal((await call(old.port, old.sessionId, "POST", "review", old.token, { action: "save", anchor: { itemId: "u1", start: 0, end: 7, quote: "explain" }, text: "keep this in A" })).status, 200);
		await newSessionWithAnnotation(original.ctx as never);
		const next = await connect(replacement!, "session-b");
		assert.equal(next.port, old.port);
		assert.notEqual(old.file, next.file);
		assert.equal((await call(next.port, next.sessionId, "GET", "review", old.token)).status, 403);
		const review = await call(next.port, next.sessionId, "GET", "review", next.token);
		assert.equal(review.status, 200);
		assert.deepEqual(JSON.parse(review.body), { notes: [] });
		assert.equal(JSON.parse((await call(next.port, next.sessionId, "GET", "snapshot", next.token)).body).sessionId, "session-b");
		assert.equal(JSON.parse(readFileSync(join(original.reviewDir("session-a"), "notes.json"), "utf8"))[0].text, "keep this in A");
	});

	it("unparks the same server when the replacement is cancelled", async () => {
		const t = await setup({ newSession: async () => ({ cancelled: true }) });
		await t.launch();
		const conn = t.connection();
		assert.deepEqual(await newSessionWithAnnotation(t.ctx as never, { parentSession: "/parent.jsonl" }), { cancelled: true });
		assert.equal((await call(conn.port, conn.sessionId, "GET", "snapshot", conn.token)).status, 200);
		assert.deepEqual(JSON.parse((await call(conn.port, conn.sessionId, "GET", "review", conn.token)).body), { notes: [] });
		assert.equal(t.connection().token, conn.token);
	});

	it("closes a parked server when the replacement has no annotation instance", async () => {
		let releaseSource!: () => Promise<void>;
		const t = await setup({
			newSession: async () => {
				await releaseSource();
				return { cancelled: false };
			},
		});
		releaseSource = t.shutdown;
		await t.launch();
		const conn = t.connection();
		await newSessionWithAnnotation(t.ctx as never);
		await assert.rejects(call(conn.port, conn.sessionId, "GET", "snapshot", conn.token));
		assert.equal(await canListen(conn.port), true);
	});

	it("closes the parked server when the replacement throws", async () => {
		let releaseSource!: () => Promise<void>;
		const t = await setup({
			newSession: async () => {
				await releaseSource();
				throw new Error("replacement failed");
			},
		});
		releaseSource = t.shutdown;
		await t.launch();
		const conn = t.connection();
		await assert.rejects(newSessionWithAnnotation(t.ctx as never), /replacement failed/);
		await assert.rejects(call(conn.port, conn.sessionId, "GET", "snapshot", conn.token));
		assert.equal(await canListen(conn.port), true);
	});

	it("passes through newSession when no annotation server runs", async () => {
		const calls: unknown[] = [];
		const t = await setup({
			newSession: async (options) => {
				calls.push(options);
				return { cancelled: false };
			},
		});
		assert.deepEqual(await newSessionWithAnnotation(t.ctx as never, { parentSession: "/parent.jsonl" }), { cancelled: false });
		assert.deepEqual(calls, [{ parentSession: "/parent.jsonl" }]);
		assert.deepEqual(t.tabs, []);
	});

	it("does not follow a plain new session into a replacement instance", async () => {
		let releaseSource!: () => Promise<void>;
		let replacement: Awaited<ReturnType<typeof setup>>;
		const t = await setup({
			newSession: async () => {
				await releaseSource();
				t.makeStale();
				replacement = await setup({ annotationDir: t.annotationDir, sessionId: "session-b" });
				await replacement.emit("session_start");
				return { cancelled: false };
			},
		});
		releaseSource = t.shutdown;
		await t.launch();
		const conn = t.connection();
		await t.ctx.newSession({});
		await assert.rejects(call(conn.port, conn.sessionId, "GET", "snapshot", conn.token));
		assert.deepEqual(replacement!.tabs, []);
		assert.deepEqual(replacement!.notices, []);
	});

	it("does not launch a tab when shutdown aborts an in-flight command", async () => {
		let releaseSource!: () => Promise<void>;
		const started = deferred<void>();
		const opened: TerminalTab[] = [];
		const t = await setup({
			exec: async (command: string, args: string[], options: { signal?: AbortSignal }) => {
				if (command === "/usr/bin/which") return { code: 1, stdout: "", stderr: "", killed: false };
				if (args[0] === "ls") {
					started.resolve();
					await delay(80);
					options?.signal?.throwIfAborted();
					return { code: 0, stdout: '{"spaces":[]}', stderr: "", killed: false };
				}
				opened.push(JSON.parse(args[2]!) as TerminalTab);
				return { code: 0, stdout: '{"tab":"tab-1","terminal":"term-1"}', stderr: "", killed: false };
			},
			newSession: async () => {
				await releaseSource();
				return { cancelled: false };
			},
		});
		releaseSource = t.shutdown;
		const launch = t.launch();
		await started.promise;
		await newSessionWithAnnotation(t.ctx as never);
		await launch;
		assert.deepEqual(opened, []);
		assert.equal(await canListen(Number(t.env.PI_ANNOTATE_PORT)), true);
	});
});
