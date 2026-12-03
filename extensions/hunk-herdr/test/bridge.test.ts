import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { test } from "node:test";
import { startHunkBridge, type HunkBridge } from "../bridge.ts";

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

test("a closed runtime stops accepting while the other keeps working", async () => {
	const { first, second, b } = await pair();
	await first.close();
	await assert.rejects(connected(first.endpoint), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
	const reply = await send(second.endpoint, { type: "send", sessionId: "session-b", prompt: "new origin" });
	assert.deepEqual(JSON.parse(reply), { status: "accepted" });
	assert.deepEqual(b, ["new origin"]);
	await second.close();
});
