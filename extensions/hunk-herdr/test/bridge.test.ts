import assert from "node:assert/strict";
import { once } from "node:events";
import fs, { chmod, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { startHunkBridge, type HunkBridge } from "../bridge.ts";
import { MAIN_TIMEOUT_MS } from "../protocol.mjs";

function send(endpoint: string, request: unknown): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(endpoint);
		let input = "";
		socket.setEncoding("utf8");
		socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", (text) => {
			input += text;
			if (input.includes("\n")) socket.end();
		});
		socket.once("end", () => resolve(input.trim()));
		socket.once("error", reject);
	});
}

function connected(endpoint: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(endpoint);
		socket.once("connect", () => {
			socket.destroy();
			resolve();
		});
		socket.once("error", reject);
	});
}

async function pair() {
	const a: string[] = [];
	const b: string[] = [];
	const first: HunkBridge = await startHunkBridge("session-a", async (prompt) => { a.push(prompt); return true; });
	const second: HunkBridge = await startHunkBridge("session-b", async (prompt) => { b.push(prompt); return true; });
	return { first, second, a, b };
}

test("the bridge refuses a shared directory without publishing a socket or registration", async (t) => {
	const root = await mkdtemp("/tmp/hunk-root-");
	t.after(() => rm(root, { recursive: true, force: true }));
	await chmod(root, 0o755);
	await assert.rejects(startHunkBridge("main", async () => true, { cwd: root, name: () => "Main" }, root), /private directory/);
	assert.deepEqual(await readdir(root), []);
});

test("two live runtimes deliver only to the addressed source", async () => {
	const { first, second, a, b } = await pair();
	try {
		const reply = await send(first.endpoint, { type: "send", sessionId: "session-a", prompt: "review these notes" });
		assert.deepEqual(JSON.parse(reply), { status: "accepted" });
		assert.deepEqual(a, ["review these notes"]);
		assert.deepEqual(b, []);
	} finally {
		await first.close();
		await second.close();
	}
});

test("an endpoint rejects another runtime's session id without delivery", async () => {
	const { first, second, a, b } = await pair();
	try {
		const reply = await send(second.endpoint, { type: "send", sessionId: "session-a", prompt: "stale" });
		assert.deepEqual(JSON.parse(reply), { status: "mismatch" });
		assert.deepEqual(a, []);
		assert.deepEqual(b, []);
	} finally {
		await first.close();
		await second.close();
	}
});

test("a null payload is answered as an error instead of crashing the runtime", async () => {
	const delivered: string[] = [];
	const bridge = await startHunkBridge("session-a", async (prompt) => { delivered.push(prompt); return true; });
	try {
		assert.deepEqual(JSON.parse(await send(bridge.endpoint, null)), { status: "error" });
		assert.deepEqual(delivered, []);
		assert.deepEqual(JSON.parse(await send(bridge.endpoint, { type: "send", sessionId: "session-a", prompt: "still live" })), { status: "accepted" });
		assert.deepEqual(delivered, ["still live"]);
	} finally {
		await bridge.close();
	}
});

test("a failed Pi delivery is answered as an error without acknowledgement", async () => {
	const delivered: string[] = [];
	const bridge = await startHunkBridge("session-a", async (prompt) => {
		delivered.push(prompt);
		throw new Error("Pi is shutting down");
	});
	try {
		assert.deepEqual(JSON.parse(await send(bridge.endpoint, { type: "send", sessionId: "session-a", prompt: "notes" })), { status: "error" });
		assert.deepEqual(delivered, ["notes"]);
		assert.deepEqual(JSON.parse(await send(bridge.endpoint, { type: "send", sessionId: "session-a", prompt: "again" })), { status: "error" });
	} finally {
		await bridge.close();
	}
});

test("a client that closes during the folder check does not submit a prompt", async (t) => {
	const root = await mkdtemp("/tmp/hunk-root-");
	const delivered: string[] = [];
	const bridge = await startHunkBridge("main", async (prompt) => { delivered.push(prompt); return true; }, { cwd: root, name: () => "Main" }, root);
	const fileStat = await fs.stat(root, { bigint: true });
	let checked!: () => void;
	let release!: () => void;
	const checking = new Promise<void>((resolve) => { checked = resolve; });
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	const stat = t.mock.method(fs, "stat", async () => {
		stat.mock.restore();
		syncBuiltinESMExports();
		checked();
		await blocked;
		return fileStat;
	});
	syncBuiltinESMExports();
	const request = { type: "send", sessionId: "main", prompt: "disconnected" };
	const socket = createConnection(bridge.endpoint);
	try {
		await once(socket, "connect");
		socket.write(`${JSON.stringify(request)}\n`);
		await checking;
		const closed = once(socket, "close");
		socket.end();
		await closed;
		release();
		assert.deepEqual(JSON.parse(await send(bridge.endpoint, { ...request, prompt: "connected" })), { status: "accepted" });
		assert.deepEqual(delivered, ["connected"]);
	} finally {
		stat.mock.restore();
		syncBuiltinESMExports();
		release();
		socket.destroy();
		await bridge.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("a receipt timeout is an error rather than a definite rejection", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let submit!: (prompt: string) => void;
	const submitted = new Promise<string>((resolve) => { submit = resolve; });
	const bridge = await startHunkBridge("main", async (prompt, signal) => new Promise<boolean>((resolve) => {
		signal.addEventListener("abort", () => resolve(false), { once: true });
		submit(prompt);
	}));
	t.after(bridge.close);
	const reply = send(bridge.endpoint, { type: "send", sessionId: "main", prompt: "notes" });
	assert.equal(await submitted, "notes");
	t.mock.timers.tick(MAIN_TIMEOUT_MS);
	assert.deepEqual(JSON.parse(await reply), { status: "error" });
});

test("the bridge counts UTF-8 bytes and the terminating newline against its frame limit", async (t) => {
	const delivered: string[] = [];
	const bridge = await startHunkBridge("session-a", async (prompt) => { delivered.push(prompt); return true; });
	t.after(bridge.close);
	const request = { type: "send", sessionId: "session-a", prompt: "" };
	const padding = 4 * 1024 * 1024 - Buffer.byteLength(`${JSON.stringify(request)}\n`);
	const prompt = "界".repeat(Math.floor(padding / 3)) + "x".repeat(padding % 3);
	assert.equal(await send(bridge.endpoint, { ...request, prompt: `${prompt}x` }), "");
	assert.deepEqual(delivered, []);
	assert.deepEqual(JSON.parse(await send(bridge.endpoint, { ...request, prompt })), { status: "accepted" });
	assert.deepEqual(delivered, [prompt]);
});

test("registry removal failure still disconnects pending clients and removes the socket directory", { timeout: 3000 }, async (t) => {
	const registry = await mkdtemp("/tmp/hunk-registry-");
	t.after(() => rm(registry, { recursive: true, force: true }));
	let submitted!: () => void;
	const pending = new Promise<void>((resolve) => { submitted = resolve; });
	const bridge = await startHunkBridge("main", async (_prompt, signal) => {
		return new Promise<boolean>((resolve) => {
			signal.addEventListener("abort", () => resolve(false), { once: true });
			submitted();
		});
	}, { cwd: registry, name: () => "Main" }, registry);
	const socketDir = dirname(bridge.endpoint);
	const record = join(registry, `${basename(socketDir)}.json`);
	await rm(record);
	await mkdir(record);
	const receipt = send(bridge.endpoint, { type: "send", sessionId: "main", prompt: "notes" });
	await pending;
	await assert.rejects(bridge.close(), { code: "ERR_FS_EISDIR" });
	await assert.rejects(lstat(socketDir), { code: "ENOENT" });
	assert.equal(await receipt, "");
});

test("a closed runtime stops accepting while the other keeps working", async () => {
	const { first, second, b } = await pair();
	await first.close();
	await assert.rejects(connected(first.endpoint), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
	const reply = await send(second.endpoint, { type: "send", sessionId: "session-b", prompt: "new origin" });
	assert.deepEqual(JSON.parse(reply), { status: "accepted" });
	assert.deepEqual(b, ["new origin"]);
	await second.close();
});
