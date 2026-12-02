import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { writeChildSession } from "../../rpc-subagents/snapshot.mjs";
import { childTurn } from "../native.ts";
import { openReview } from "../review.ts";
import { startAnnotateServer } from "../server.ts";
import type { SnapshotItem } from "../snapshot.ts";

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((next) => {
		resolve = next;
	});
	return { promise, resolve };
}


test("manual replies recover a failed creation and keep child history after interruption", { timeout: 45000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "annotation-thread-"));
	let closeReview: (() => Promise<void>) | undefined;
	t.after(async () => {
		try {
			await closeReview?.();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	const requests: any[] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		requests.push(JSON.parse(Buffer.concat(chunks).toString()));
		if (requests.length === 2) return;
		if (requests.length === 4) {
			res.writeHead(401);
			res.end('{"error":{"message":"Unauthorized"}}');
			return;
		}
		const replyText = "result " + requests.length;
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const configureModel = (id: string) => writeFileSync(join(root, "models.json"), JSON.stringify({
		providers: { fixture: { api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "fixture", models: [{ id }] } },
	}));
	configureModel("local");

	const before = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => {
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
	});

	let canCapture = false;
	const ctx = {
		cwd: root,
		sessionManager: {
			getSessionFile: () => undefined,
			getBranch: () => {
				if (!canCapture) throw new Error("Fixture failed to capture the source");
				return [{ type: "message", id: "source", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "source context", timestamp: Date.now() } }];
			},
		},
	};
	const dir = join(root, "review");
	const open = () => {
		const review = openReview(dir, {
			items: () => [{ id: "source", text: "source context", label: "User", kind: "user" }],
			model: () => ({ provider: "fixture", id: "local" }),
			prepareDelivery: () => assert.fail("Unexpected delivery"),
			run: (...args) => childTurn(ctx as never, ...args),
			reportPersistenceError: assert.fail,
		});
		let closing: Promise<void> | undefined;
		const close = () => closing ??= review.close();
		closeReview = close;
		return { ...review, close };
	};
	let owner = open();
	assert.throws(open, /already has a review owner/);
	const wait = async (predicate: () => boolean) => {
		for (let i = 0; i < 300 && !predicate(); i++) await delay(40);
		assert.ok(predicate(), JSON.stringify(owner.request()));
	};
	const current = () => owner.request().notes[0] as { turns: { status: string; reply?: string }[] };
	const id = owner.request({ action: "save", anchor: { itemId: "source", start: 0, end: 6, quote: "source" }, text: "first" }).notes[0]!.id;
	owner.request({ action: "start", noteId: id });
	await wait(() => current().turns[0]?.status !== "running");
	assert.equal(current().turns[0]?.status, "failed");
	assert.equal(readdirSync(dir).some((name) => name.endsWith(".jsonl")), false);
	canCapture = true;
	const reply = (text: string, requestId?: string) => owner.request({ action: "reply", noteId: id, text, requestId });
	const session = join(dir, `${id}.jsonl`);
	writeFileSync(session, "unrelated child");
	assert.throws(() => reply("do not adopt this file"), /already in use/i);
	rmSync(session);
	const failedId = randomUUID();
	configureModel("different-local-model");
	reply("model unavailable", failedId);
	await wait(() => current().turns[1]?.status !== "running");
	assert.equal(current().turns[1]?.status, "failed");
	assert.equal(requests.length, 0);
	const header = () => JSON.parse(readFileSync(session, "utf8").split("\n")[0]!);
	const childId = header().id;
	canCapture = false;
	await owner.close();
	owner = open();
	const moved = `${session}.moved`;
	renameSync(session, moved);
	try {
		assert.deepEqual(reply("model unavailable", failedId), owner.request());
		assert.throws(() => reply("different text", failedId), /different text/i);
		assert.throws(() => reply("invalid ID", "bad"), /UUID/);
		assert.throws(() => reply("missing child before first successful reply"), /original child session is unavailable/i);
	} finally {
		renameSync(moved, session);
	}
	configureModel("local");
	reply("retry manually");
	await wait(() => current().turns[2]?.status !== "running");
	assert.equal(current().turns[2]?.reply, "result 1", JSON.stringify(current()));
	const userMessages = (index: number) => requests[index].messages.filter((message: any) => message.role === "user").map(({ content }: any) =>
		typeof content === "string" ? content : content.map((block: any) => block.text).join(""));
	assert.deepEqual(userMessages(0), ["source context", "source\n\nfirst\n\nretry manually"]);
	assert.deepEqual(requests[0].tools.map((tool: any) => tool.function.name).sort(), ["find", "grep", "ls", "read"]);
	const secondId = randomUUID();
	reply("second", secondId);
	assert.deepEqual(reply("second", secondId), owner.request());
	assert.throws(() => reply("duplicate"), /running/);
	await wait(() => requests.length === 2);
	await owner.close();
	owner = open();
	assert.equal(current().turns[3]?.status, "interrupted");
	assert.equal(current().turns[3]?.reply, undefined);
	reply("third");
	await wait(() => current().turns[4]?.status !== "running");
	assert.equal(current().turns[4]?.reply, "result 3", JSON.stringify(current()));
	assert.equal(header().id, childId);
	assert.deepEqual(userMessages(1), ["source context", "source\n\nfirst\n\nretry manually", "second"]);
	assert.match(JSON.stringify(requests[2].messages), /source context.*result 1.*third/);
	reply("fourth");
	await wait(() => current().turns[5]?.status !== "running");
	assert.equal(current().turns[5]?.status, "failed");
	assert.equal(current().turns[5]?.reply, undefined);
	const newId = owner.request({ action: "save", anchor: { itemId: "source", start: 0, end: 6, quote: "source" }, text: "clean question" }).noteId!;
	const startNew = { action: "start", noteId: newId, destination: "new" };
	owner.request(startNew);
	owner.request(startNew);
	const lastNewTurn = () => {
		const note = owner.request().notes.find(entry => entry.id === newId);
		assert.ok(note?.status === "thread" && note.destination === "new");
		return note.turns.at(-1)!;
	};
	await wait(() => lastNewTurn().status === "completed");
	assert.deepEqual(userMessages(4), ["source\n\nclean question"]);
	await owner.close();
	owner = open();
	assert.throws(() => owner.request({ ...startNew, destination: "fork" }), /different destination/i);
	const followNew = { action: "reply", noteId: newId, requestId: randomUUID(), text: "continue clean" };
	const newFile = join(dir, `${newId}.jsonl`);
	renameSync(newFile, `${newFile}.saved`);
	writeFileSync(newFile, readFileSync(session));
	assert.throws(() => owner.request(followNew), /original child session is unavailable/i);
	renameSync(`${newFile}.saved`, newFile);
	owner.request(followNew);
	await wait(() => lastNewTurn().status === "completed");
	owner.request(followNew);
	assert.deepEqual(userMessages(5), ["source\n\nclean question", "continue clean"]);
	assert.match(JSON.stringify(requests[5].messages), /result 5/);
	assert.equal(requests.length, 6);
	await owner.close();
	rmSync(session);
	canCapture = true;
	owner = open();
	try {
		assert.throws(() => reply("missing history"), /original child session is unavailable/i);
		assert.equal(existsSync(session), false);
	} finally {
		await owner.close();
	}
});

test("fork tools read inherited entries across Main branch switches and only write unchanged anchors", { timeout: 45000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "annotation-fork-agent-"));
	const dir = join(root, "review");
	const requests: any[] = [];
	const provider = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		requests.push(body);
		const action = script[requests.length - 1] ?? { text: "unexpected" };
		action.before?.();
		res.writeHead(200, { "content-type": "text/event-stream" });
		const base = { id: `fixture-${requests.length}`, object: "chat.completion.chunk", created: 0, model: "local" };
		const chunk = (choices: unknown) => res.write(`data: ${JSON.stringify({ ...base, choices })}\n\n`);
		if (action.tool) {
			chunk([{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function", function: { name: action.tool, arguments: JSON.stringify(action.args) } }] }, finish_reason: null }]);
			chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
		} else {
			chunk([{ index: 0, delta: { role: "assistant", content: action.text }, finish_reason: null }]);
			chunk([{ index: 0, delta: {}, finish_reason: "stop" }]);
		}
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
	const address = provider.address();
	assert.ok(address && typeof address !== "string");
	writeFileSync(join(root, "models.json"), JSON.stringify({
		providers: { fixture: { api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "fixture", models: [{ id: "local" }] } },
	}));
	const before = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	const source: SnapshotItem = { id: "source", text: "source **context**", label: "You", kind: "user" };
	const inherited: SnapshotItem = { ...source, id: "inherited", text: "also inherited" };
	const late: SnapshotItem = { ...source, id: "late", text: "later context" };
	let items = [source, inherited];
	const server = await startAnnotateServer({ sessionId: "source", items, port: 0, isCurrent: () => true });
	const open = () => openReview(dir, {
		items: () => items,
		model: () => ({ provider: "fixture", id: "local" }),
		prepareDelivery: () => assert.fail("Unexpected delivery"),
		prepareSend: () => assert.fail("Unexpected Main send"),
		run: (file, model, create, prompt, signal, publication) => {
			const token = server.enableAgent("source", owner.agent({ kind: "fork", threadId: prompt.threadId! }));
			const getBranch = () => items.map(({ id, text }, i) => ({ type: "message", id, parentId: items[i - 1]?.id ?? null, timestamp: "2100-01-01T00:00:00.000Z", message: { role: "user", content: text, timestamp: Date.now() } }));
			return childTurn({ cwd: root, sessionManager: { getSessionFile: () => undefined, getBranch } } as never, file, model, create, prompt, signal, publication, {
				url: `http://127.0.0.1:${server.port}/source/api/agent`,
				token,
			}).finally(() => server.disableAgent(token));
		},
		reportPersistenceError: assert.fail,
	});
	t.after(async () => {
		await owner.close();
		server.close("end");
		provider.closeAllConnections();
		provider.close();
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
		rmSync(root, { recursive: true, force: true });
	});
	let owner = open();
	const anchor = { itemId: source.id, start: 0, end: source.text.length, quote: "source context", sourceText: source.text };
	const threadId = owner.request({ action: "save", anchor, text: "question" }).noteId!;
	const call = (args: Record<string, unknown>, before?: () => void) => ({ tool: "annotate_review", args, before });
	const add = { action: "add", itemId: source.id, line: 1, expectedText: source.text, text: "fork note" };
	const respond = { action: "reply", noteId: threadId, text: "fork reply" };
	const script: Array<{ tool?: string; args?: Record<string, unknown>; before?: () => void; text?: string }> = [
		call({ action: "list" }, () => { items = [late]; }),
		call({ action: "inspect", itemId: "inherited" }),
		call(add),
		call(respond),
		call(add, () => { items = [source, late]; }),
		call(respond),
		call({ action: "inspect", itemId: "late" }),
		{ text: "noted" },
	];
	owner.request({ action: "start", noteId: threadId });
	const turn = () => (owner.request().notes.find((note) => note.id === threadId) as { turns: Array<{ id: string; status: string; reply?: string }> } | undefined)?.turns.at(-1);
	const completedTurn = async () => {
		for (let i = 0; i < 300 && (!turn() || turn()?.status === "running"); i++) await delay(40);
		return turn()!;
	};
	const completed = await completedTurn();
	assert.deepEqual(completed, { id: completed.id, text: "question", status: "completed", reply: "noted" });
	const notes = owner.request().notes;
	assert.deepEqual(notes[1], {
		id: notes[1]!.id,
		status: "agent",
		anchor: { itemId: source.id, start: 0, end: source.text.length, quote: source.text },
		text: "fork note",
		author: { kind: "fork", threadId },
	});
	const reply = {
		id: notes[2]!.id,
		status: "agent",
		anchor,
		text: "fork reply",
		author: { kind: "fork", threadId },
		replyTo: threadId,
	};
	assert.deepEqual(notes[2], reply);
	assert.equal(notes.length, 3);
	assert.deepEqual(requests[0].tools.map((tool: { function: { name: string } }) => tool.function.name).sort(), ["annotate_review", "find", "grep", "ls", "read"]);
	const toolOutput = (index: number) => {
		const { content } = requests[index].messages.findLast((message: { role: string }) => message.role === "tool");
		return typeof content === "string" ? content : content.map((part: { text: string }) => part.text).join("");
	};
	const listed = JSON.parse(toolOutput(1));
	assert.deepEqual(listed.items.map((item: SnapshotItem) => item.id), ["source", "inherited"]);
	assert.deepEqual(listed.notes.map((note: { id: string }) => note.id), [threadId]);
	assert.deepEqual(JSON.parse(toolOutput(2)).lines, [{ line: 1, text: "also inherited" }]);
	assert.match(toolOutput(3), /Inspect the item again/);
	assert.match(toolOutput(4), /Inspect the source again/);
	assert.deepEqual(JSON.parse(toolOutput(5)), { action: "add", note: notes[1], noteId: notes[1]!.id });
	assert.deepEqual(JSON.parse(toolOutput(6)), { action: "reply", note: reply, noteId: reply.id });
	assert.match(toolOutput(7), /Select an item on the current review transcript/);

	await owner.close();
	owner = open();
	items = [source, { ...inherited, text: "rewritten in Main" }, late];
	const resumedAt = script.length;
	script.push(
		call({ action: "list" }),
		call({ action: "inspect", itemId: "inherited" }),
		call({ ...add, itemId: "inherited", expectedText: "rewritten in Main", text: "must not attach" }),
		call({ action: "inspect", itemId: "late" }),
		{ text: "resumed" },
	);
	owner.request({ action: "reply", noteId: threadId, text: "continue" });
	assert.equal((await completedTurn()).reply, "resumed");
	assert.deepEqual(JSON.parse(toolOutput(resumedAt + 1)).items.map((item: SnapshotItem) => item.id), ["source", "inherited"]);
	assert.deepEqual(JSON.parse(toolOutput(resumedAt + 2)).lines, [{ line: 1, text: "also inherited" }]);
	assert.match(toolOutput(resumedAt + 3), /Inspect the item again/);
	assert.match(toolOutput(resumedAt + 4), /Select an item on the current review transcript/);
	assert.deepEqual(owner.request().notes.slice(1), notes.slice(1));
});

for (const legacy of [false, true]) {
	test(`fork reads only proven source items with equal timestamps (legacy: ${legacy})`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "annotation-inherited-"));
		const timestamp = "2025-01-01T00:00:00.000Z";
		const ids = ["anchor", "other-branch", "shared", "child-only"];
		const entries = ids.map((id, i) => ({ type: "message", id, parentId: ids[i - 1] ?? null, timestamp, message: { role: "user", content: id } }));
		writeFileSync(join(dir, "thread.jsonl"), [{ type: "session", version: 3, id: "thread", cwd: dir, timestamp }, ...entries].map(entry => JSON.stringify(entry)).join("\n") + "\n");
		writeFileSync(join(dir, "notes.json"), JSON.stringify([{ id: "thread", status: "thread", anchor: { itemId: "anchor", start: 0, end: 6, quote: "anchor" },
			text: "question", turns: [], model: { provider: "fixture", id: "local" }, childCreated: true, ...(legacy ? {} : { inheritedEntryCount: 3 }) }]));
		const owner = openReview(dir, {
			items: () => ["shared", "later-main"].map(id => ({ id, text: id, label: "You", kind: "user" })),
			model: () => undefined, prepareDelivery: () => assert.fail(), run: assert.fail, reportPersistenceError: assert.fail,
		});
		t.after(async () => { await owner.close(); rmSync(dir, { recursive: true, force: true }); });
		const list = owner.agent({ kind: "fork", threadId: "thread" })({ action: "list" });
		assert.deepEqual(list.items?.map(item => item.id), legacy ? ["anchor", "shared"] : ["anchor", "other-branch", "shared"]);
	});
}

for (const failure of ["retired staged file", "publication collision", "retired stage with existing destination", "failed intent reset"]) {
	test(`missing child after ${failure}`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "annotation-link-"));
		const ctx = { cwd: dir, sessionManager: { getSessionFile: () => undefined, getBranch: () => [] } };
		const diagnostics: string[] = [];
		const open = () => openReview(dir, {
			items: () => [{ id: "source", text: "source", label: "User", kind: "user" }],
			model: () => ({ provider: "fixture", id: "local" }),
			prepareDelivery: () => assert.fail("Unexpected delivery"),
			run: (file, model, create, prompt, signal, publication) => childTurn(ctx as never, file, model, create, prompt, signal, {
				...publication,
				recordIntent(count) {
					publication.recordIntent(count);
					if (failure === "publication collision" || failure === "retired stage with existing destination") writeFileSync(file, "existing");
					if (failure !== "publication collision") rmSync(join(dir, readdirSync(dir).find(name => name.endsWith(".tmp"))!));
					if (failure === "failed intent reset") mkdirSync(join(dir, "notes.json.tmp"));
				},
			}),
			reportPersistenceError: message => diagnostics.push(message),
		});
		let owner = open();
		t.after(async () => { await owner.close(); rmSync(dir, { recursive: true, force: true }); });
		const save = { action: "save", anchor: { itemId: "source", start: 0, end: 6, quote: "source" }, text: "comment" };
		const id = owner.request(save).notes[0]!.id;
		owner.request({ action: "start", noteId: id });
		owner.request({ ...save, text: "other note" });
		const turnStatus = () => {
			const note = owner.request().notes[0]!;
			return note.status === "thread" && note.turns[0]!.status;
		};
		for (let i = 0; i < 100 && turnStatus() === "running"; i++) await delay(10);
		assert.equal(turnStatus(), "failed");
		await owner.close();
		if (failure === "publication collision" || failure === "retired stage with existing destination") rmSync(join(dir, `${id}.jsonl`));
		if (failure === "failed intent reset") {
			assert.match(diagnostics.join("\n"), /could not save.*EISDIR/i);
			rmSync(join(dir, "notes.json.tmp"), { recursive: true });
		}
		owner = open();
		assert.equal(owner.request().notes[1]?.text, "other note");
		const retry = () => owner.request({ action: "reply", noteId: id, text: "retry" });
		if (failure !== "retired staged file") assert.throws(retry, /original child session is unavailable/i);
		else assert.doesNotThrow(retry);
	});
}

test("an interrupted publication cannot replace missing child history after reopening", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "annotation-interrupted-link-"));
	const result = deferred<string>();
	const open = () => openReview(dir, {
		items: () => [{ id: "source", text: "source", label: "User", kind: "user" }],
		model: () => ({ provider: "fixture", id: "local" }),
		prepareDelivery: () => assert.fail("Unexpected delivery"),
		run: async (_file, _model, _create, _prompt, _signal, publication) => {
			publication.recordIntent(0);
			return result.promise;
		},
		reportPersistenceError: assert.fail,
	});
	const owner = open();
	const id = owner.request({ action: "save", anchor: { itemId: "source", start: 0, end: 6, quote: "source" }, text: "comment" }).notes[0]!.id;
	owner.request({ action: "start", noteId: id });
	const closing = owner.close();
	result.resolve("late");
	await closing;
	const reopened = open();
	t.after(async () => { await reopened.close(); rmSync(dir, { recursive: true, force: true }); });
	assert.throws(() => reopened.request({ action: "reply", noteId: id, text: "retry" }), /original child session is unavailable/i);
	assert.equal(existsSync(join(dir, `${id}.jsonl`)), false);
});

test("a failed publication-intent write does not expose the child session", { timeout: 5000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "annotation-publication-"));
	const blocker = join(dir, "notes.json.tmp");
	const persistenceError = deferred<string>();
	const ctx = {
		cwd: dir,
		sessionManager: {
			getSessionFile: () => undefined,
			getBranch: () => {
				mkdirSync(blocker);
				return [];
			},
		},
	};
	const owner = openReview(dir, {
		items: () => [{ id: "source", text: "source", label: "User", kind: "user" }],
		model: () => ({ provider: "fixture", id: "local" }),
		prepareDelivery: () => assert.fail("Unexpected delivery"),
		run: (...args) => childTurn(ctx as never, ...args),
		reportPersistenceError: persistenceError.resolve,
	});
	t.after(async () => {
		rmSync(blocker, { recursive: true, force: true });
		await owner.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const id = owner.request({ action: "save", anchor: { itemId: "source", start: 0, end: 6, quote: "source" }, text: "comment" }).notes[0]!.id;
	owner.request({ action: "start", noteId: id });
	assert.match(await persistenceError.promise, /could not save.*EISDIR/i);
	assert.equal(existsSync(join(dir, `${id}.jsonl`)), false);
});

test("a corrupt review lock database is not reported as another review owner", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "annotation-lock-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "owner.sqlite"), "not a database".repeat(100));
	assert.throws(() => openReview(dir, {
		items: () => [],
		model: () => undefined,
		prepareDelivery: () => assert.fail("Unexpected delivery"),
		run: async () => assert.fail("Unexpected turn"),
		reportPersistenceError: assert.fail,
	}), /file is not a database/);
});

test("unanchored threads own separate children across branches and copy only completed exchanges", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "annotation-unanchored-"));
	let branch = "first";
	const incomplete = deferred<string>();
	const owner = openReview(dir, {
		items: () => [{ id: branch, text: branch, label: "User", kind: "user" }],
		model: () => ({ provider: "fixture", id: "local" }),
		prepareDelivery: () => assert.fail("Unexpected delivery"),
		run: async (file, _model, create, prompt) => {
			if (create) {
				const timestamp = new Date().toISOString();
				const header = { type: "session", version: 3, id: randomUUID(), cwd: dir, timestamp };
				const entry = { type: "message", id: "root", parentId: null, timestamp, message: { role: "user", content: prompt.original, timestamp: Date.parse(timestamp) } };
				writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
			}
			return prompt.reply === "still running" ? incomplete.promise : `answer to ${prompt.reply ?? prompt.original}`;
		},
		reportPersistenceError() {},
	});
	t.after(async () => {
		incomplete.resolve("late");
		await owner.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const ids = [randomUUID(), randomUUID()];
	for (const [i, id] of ids.entries()) {
		const start = { action: "start", createId: id, text: `question ${i}` };
		assert.equal(owner.request(start).noteId, id);
		assert.equal(owner.request(start).noteId, id);
		const [, entry] = readFileSync(join(dir, `${id}.jsonl`), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
		assert.equal(entry.message.content, start.text);
	}
	await delay(0);
	branch = "second";
	assert.deepEqual(owner.request().notes.map(n => [n.id, n.anchor]), ids.map(id => [id, null]));
	owner.request({ action: "reply", noteId: ids[0], text: "follow up", requestId: randomUUID() });
	await delay(0);
	owner.request({ action: "reply", noteId: ids[0], text: "still running", requestId: randomUUID() });
	const before = structuredClone(owner.request().notes);
	const payload = { action: "copy", noteId: ids[0], createId: randomUUID() };
	const result = owner.request(payload);
	assert.deepEqual(result.notes.slice(0, 2), before);
	const copied = result.notes[2]!;
	assert.ok("version" in copied);
	const { version: _version, ...note } = copied;
	assert.deepEqual(note, { id: payload.createId, status: "pending", anchor: null, text: "question 0\n\nanswer to question 0\n\nfollow up\n\nanswer to follow up" });
	assert.deepEqual(owner.request(payload), result);
});

test("copy keeps unchanged Markdown anchors and falls back to the rendered quote when the source cannot be verified", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "annotation-copy-"));
	let branch = "source";
	let sourceText = "The **answer**";
	const owner = openReview(dir, {
		items: () => [{ id: branch, text: sourceText, label: "Assistant", kind: "assistant" }],
		model: () => ({ provider: "fixture", id: "local" }),
		prepareDelivery: () => assert.fail("Unexpected delivery"),
		run: async () => "42",
		reportPersistenceError() {},
	});
	t.after(async () => {
		await owner.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const legacy = { itemId: branch, start: 0, end: sourceText.length, quote: "The answer" };
	const verified = { ...legacy, sourceText };
	const start = (anchor: typeof legacy & { sourceText?: string }) => {
		const { noteId } = owner.request({ action: "save", anchor, text: "meaning?" });
		owner.request({ action: "start", noteId });
		return noteId;
	};
	const verifiedId = start(verified);
	const legacyId = start(legacy);
	await delay(0);
	const copy = (noteId = verifiedId) => owner.request({ action: "copy", noteId, createId: randomUUID() }).notes.at(-1);
	const fallback = { anchor: null, text: "The answer\n\nmeaning?\n\n42" };
	const content = (note: ReturnType<typeof copy>) => ({ anchor: note?.anchor, text: note?.text });
	assert.deepEqual(content(copy()), { anchor: verified, text: "meaning?\n\n42" });
	assert.deepEqual(content(copy(legacyId)), fallback);
	sourceText = "The **result**";
	assert.deepEqual(content(copy()), fallback);
	assert.throws(() => owner.request({ action: "save", anchor: verified, text: "stale selection" }), /source text changed/i);
	branch = "other";
	assert.deepEqual(content(copy()), fallback);
});

test("unconfirmed batches remain pending but cannot be resent on reopening", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "annotation-receipt-"));
	const messages: string[] = [];
	const open = () => openReview(dir, {
		items: () => [{ id: "source", text: "text", label: "User", kind: "user" }],
		model: () => undefined,
		prepareDelivery: () => assert.fail("Unexpected delivery"),
		prepareSend: (message) => async () => {
			messages.push(message);
			throw new Error("Source stopped");
		},
		run: async () => assert.fail("Unexpected thread"),
		reportPersistenceError() {},
	});
	let owner = open();
	t.after(async () => {
		await owner.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const noteId = owner.request({ action: "save", anchor: { itemId: "source", start: 0, end: 4, quote: "text" }, text: "why" }).noteId;
	const note = owner.request().notes[0]!;
	const payload = { action: "send", requestId: randomUUID(), noteIds: [noteId], noteVersions: ["version" in note ? note.version : undefined], text: "" };
	await assert.rejects(owner.handle(payload), /receipt unknown/i);
	await owner.close();
	owner = open();
	await assert.rejects(owner.handle(payload), /receipt unknown/i);
	await assert.rejects(owner.handle({ ...payload, requestId: randomUUID() }), /receipt unknown/i);
	assert.equal(owner.request().notes[0]?.status, "pending");
	assert.deepEqual(messages, ["> text\n\nwhy"]);
});

test("failed request writes preserve persisted notes and allow a retry", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "annotation-requests-"));
	const owner = openReview(dir, {
		items: () => [{ id: "source", text: "source", label: "User", kind: "user" }],
		model: () => ({ provider: "fixture", id: "local" }),
		prepareDelivery: () => assert.fail("Unexpected delivery"),
		run: async (file, _model, create, prompt, _signal, publication) => {
			if (create) {
				publication.recordIntent(0);
				writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: randomUUID(), cwd: dir, timestamp: new Date().toISOString() }) + "\n");
			}
			return prompt.reply ?? prompt.original;
		},
		reportPersistenceError() {},
	});
	t.after(async () => {
		await owner.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const save = { action: "save", anchor: { itemId: "source", start: 0, end: 6, quote: "source" }, text: "comment" };
	const id = owner.request(save).notes[0]!.id;
	const file = join(dir, "notes.json");
	const staged = `${file}.tmp`;
	const failsWithoutChangingNotes = (action: unknown) => {
		const before = structuredClone(owner.request());
		const disk = readFileSync(file, "utf8");
		mkdirSync(staged);
		try {
			assert.throws(() => owner.request(action), /could not save/i);
			assert.deepEqual(owner.request(), before);
			assert.equal(readFileSync(file, "utf8"), disk);
		} finally {
			rmSync(staged, { recursive: true });
		}
	};
	failsWithoutChangingNotes({ ...save, text: "new" });
	failsWithoutChangingNotes({ ...save, noteId: id, expectedText: save.text, text: "edit" });
	failsWithoutChangingNotes({ action: "delete", noteId: id });
	const start = { action: "start", noteId: id };
	failsWithoutChangingNotes(start);
	owner.request(start);
	await delay(0);
	const reply = { action: "reply", noteId: id, text: "follow-up", requestId: randomUUID() };
	failsWithoutChangingNotes(reply);
	owner.request(reply);
	await delay(0);
	assert.deepEqual(owner.request(reply), owner.request());
	const distinct = { ...reply, requestId: randomUUID() };
	owner.request(distinct);
	await delay(0);
	const note = owner.request().notes[0]!;
	assert.equal(note.status, "thread");
	assert.deepEqual(note.turns.slice(1).map(turn => turn.id), [reply.requestId, distinct.requestId]);
	assert.deepEqual(note.turns.map((turn) => turn.status === "completed" && turn.reply), ["source\n\ncomment", "follow-up", "follow-up"]);
});

for (const phase of ["completion", "shutdown"]) {
	test(`review reports a filesystem write failure during ${phase} and releases ownership`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "annotation-persist-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const diagnostics: string[] = [];
		const result = deferred<string>();
		const open = () => openReview(dir, {
			items: () => [{ id: "source", text: "source", label: "User", kind: "user" }],
			model: () => ({ provider: "fixture", id: "local" }),
			prepareDelivery: () => assert.fail("Unexpected delivery"),
			run: () => result.promise,
			reportPersistenceError: (message) => diagnostics.push(message),
		});
		const owner = open();
		const id = owner.request({ action: "save", anchor: { itemId: "source", start: 0, end: 6, quote: "source" }, text: "comment" }).notes[0]!.id;
		owner.request({ action: "start", noteId: id });
		const staged = join(dir, "notes.json.tmp");
		mkdirSync(staged);
		result.resolve("unpersisted reply");
		if (phase === "completion") {
			await delay(0);
			const note = owner.request().notes[0]!;
			assert.equal(note.status, "thread");
			const turn = note.turns[0]!;
			assert.equal(turn.status, "failed");
			assert.match(turn.error, /could not save/i);
		}
		await owner.close();
		assert.match(diagnostics.join("\n"), /could not save.*EISDIR/i);
		rmSync(staged, { recursive: true });
		const reopened = open();
		const note = reopened.request().notes[0]!;
		assert.equal(note.status, "thread");
		assert.equal(note.turns[0]!.status, "interrupted");
		await reopened.close();
	});
}

test("original threads persist before sending and resume only on explicit replies", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "annotation-original-"));
	const source = { id: "source", text: "quoted source", label: "You", kind: "user" as const };
	const messages: string[] = [];
	const paths: string[] = [];
	let busy = true;
	const open = () => openReview(dir, {
		items: () => [source],
		model: () => ({ provider: "fixture", id: "child" }),
		prepareDelivery: () => assert.fail(),
		prepareSend: assert.fail,
		prepareOriginal: prompt => {
			if (busy) throw new Error("source busy");
			return async signal => {
				const saved = JSON.parse(readFileSync(join(dir, "notes.json"), "utf8")).find((n: { id: string }) => n.id === prompt.threadId);
				assert.equal(saved.destination, "original");
				assert.equal(saved.turns.at(-1).status, "running");
				assert.equal("model" in saved, false);
				messages.push(prompt.reply ?? prompt.original);
				if (!prompt.reply) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
				return `answer to ${prompt.reply ?? prompt.original}`;
			};
		},
		run: async (file, _model, _create, prompt) => { paths.push(file); return `${prompt.destination} answer`; },
		reportPersistenceError() {},
	});
	let owner = open();
	t.after(async () => { await owner.close(); rmSync(dir, { recursive: true, force: true }); });
	const save = () => owner.request({ action: "save", anchor: { itemId: "source", start: 0, end: 6, quote: "quoted" }, text: "question" }).noteId!;
	const id = save();
	const start = { action: "start", noteId: id, destination: "original" };
	assert.throws(() => owner.request(start), /source busy/);
	busy = false;
	mkdirSync(join(dir, "notes.json.tmp"));
	assert.throws(() => owner.request(start), /could not save/i);
	rmSync(join(dir, "notes.json.tmp"), { recursive: true });
	assert.deepEqual(messages, []);
	assert.equal(owner.request().notes[0]?.status, "pending");
	owner.request(start);
	owner.request(start);
	const second = save();
	assert.throws(() => owner.request({ ...start, noteId: second }), /running/);
	owner.request({ action: "start", noteId: second, destination: "new" });
	assert.deepEqual(paths, [join(dir, `${second}.jsonl`)]);
	await owner.close();
	owner = open();
	owner.request(start);
	assert.deepEqual(messages, ["quoted\n\nquestion"]);
	assert.throws(() => owner.request({ ...start, destination: "new" }), /different destination/i);
	const reply = { action: "reply", noteId: id, text: "more", requestId: randomUUID() };
	owner.request(reply);
	await delay(0);
	await owner.close();
	owner = open();
	owner.request(reply);
	const thread = owner.request().notes[0];
	assert.ok(thread?.status === "thread" && thread.destination === "original");
	assert.equal(thread.turns[0]?.status, "interrupted");
	assert.deepEqual(thread.turns[1], { id: reply.requestId, text: "more", status: "completed", reply: "answer to more" });
	assert.deepEqual(messages, ["quoted\n\nquestion", "more"]);
	assert.equal(existsSync(join(dir, `${id}.jsonl`)), false);
});

test("legacy threads reopen as fork and keep their recorded model and child path", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "annotation-legacy-route-"));
	const model = { provider: "fixture", id: "old-model" };
	const child = join(dir, "root.jsonl");
	writeFileSync(child, JSON.stringify({ type: "session", version: 3, id: "legacy-child", cwd: dir, timestamp: new Date().toISOString() }) + "\n");
	writeFileSync(join(dir, "notes.json"), JSON.stringify([{ id: "root", status: "thread", text: "question", anchor: null, turns: [], model, childCreated: true }]));
	const owner = openReview(dir, {
		items: () => [], model: assert.fail, prepareDelivery: () => assert.fail(),
		run: async (file, selected, create, prompt) => JSON.stringify([file, selected, create, prompt.destination]),
		reportPersistenceError: assert.fail,
	});
	t.after(async () => { await owner.close(); rmSync(dir, { recursive: true, force: true }); });
	const legacy = owner.request().notes[0];
	assert.ok(legacy?.status === "thread" && legacy.destination === "fork");
	assert.throws(() => owner.request({ action: "start", noteId: "root", destination: "original" }), /different destination/);
	owner.request({ action: "reply", noteId: "root", text: "next", requestId: randomUUID() });
	await delay(0);
	const note = owner.request().notes[0];
	assert.ok(note?.status === "thread" && note.turns[0]?.status === "completed");
	assert.deepEqual(JSON.parse(note.turns[0].reply), [child, model, false, "fork"]);
});

test("a resumed legacy Fork rejects a different child at the same path after reopening", { timeout: 30000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "annotation-legacy-child-"));
	const dir = join(root, "review");
	const noteId = randomUUID();
	const child = join(dir, `${noteId}.jsonl`);
	const parentSession = join(root, "main.jsonl");
	const model = { provider: "fixture", id: "local" };
	const deliveries: string[][] = [];
	const provider = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		const { messages } = JSON.parse(Buffer.concat(chunks).toString());
		deliveries.push(messages.filter((message: { role: string }) => message.role === "user").map(({ content }: { content: string | { text: string }[] }) =>
			typeof content === "string" ? content : content.map(({ text }) => text).join("")));
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "fixture answer" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
	});
	const before = process.env.PI_CODING_AGENT_DIR;
	let owner: ReturnType<typeof openReview> | undefined;
	t.after(async () => {
		await owner?.close();
		provider.closeAllConnections();
		provider.close();
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = before;
		rmSync(root, { recursive: true, force: true });
	});
	await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
	const address = provider.address();
	assert.ok(address && typeof address !== "string");
	writeFileSync(join(root, "models.json"), JSON.stringify({
		providers: { fixture: { api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "fixture", models: [{ id: model.id }] } },
	}));
	process.env.PI_CODING_AGENT_DIR = root;

	const entry = (id: string, parentId: string | null, content: string) => ({
		type: "message", id, parentId, timestamp: "2025-01-02T00:00:00.000Z",
		message: { role: "user", content, timestamp: Date.parse("2025-01-02T00:00:00.000Z") },
	});
	const source = entry("source", null, "Main context");
	const now = Date.parse("2025-01-01T00:00:00.000Z");
	await writeChildSession(parentSession, { cwd: root, template: { entries: [source], parentSession: undefined }, now });
	const seedChild = (text: string) => writeChildSession(child, {
		cwd: root, template: { parentSession, entries: [source, entry("question", source.id, text)] }, now,
	});
	await seedChild("original question");
	writeFileSync(join(dir, "notes.json"), JSON.stringify([{
		id: noteId, status: "thread", text: "original question", anchor: null, model, childCreated: true,
		turns: [{ id: randomUUID(), text: "original question", status: "completed", reply: "previous answer" }],
	}]));
	const ctx = { cwd: root, sessionManager: { getSessionFile: () => parentSession, getBranch: () => [source] } };
	const open = () => openReview(dir, {
		items: () => [], model: assert.fail, prepareDelivery: () => assert.fail(),
		run: (...args) => childTurn(ctx as never, ...args),
		reportPersistenceError: assert.fail,
	});
	const waitForTurn = async (review: ReturnType<typeof openReview>, requestId: string) => {
		const turn = () => {
			const note = review.request().notes[0];
			assert.ok(note?.status === "thread" && note.destination === "fork");
			return note.turns.find(turn => turn.id === requestId);
		};
		for (let i = 0; i < 300 && turn()?.status === "running"; i++) await delay(40);
		return turn();
	};
	owner = open();
	const first = { action: "reply", noteId, requestId: randomUUID(), text: "first follow-up" };
	await owner.handle(first);
	assert.deepEqual(await waitForTurn(owner, first.requestId), {
		id: first.requestId, text: first.text, status: "completed", reply: "fixture answer",
	});
	const expectedDeliveries = [["Main context", "original question", first.text]];
	assert.deepEqual(deliveries, expectedDeliveries);

	await owner.close();
	owner = open();
	renameSync(child, `${child}.original`);
	await seedChild("different child history");
	const second = { ...first, requestId: randomUUID(), text: "second follow-up" };
	const reopened = owner;
	const denial = await reopened.handle(second).then(async () => {
		await waitForTurn(reopened, second.requestId);
		return undefined;
	}, (error: Error) => error.message);
	assert.deepEqual({ denial, deliveries }, { denial: "The original child session is unavailable.", deliveries: expectedDeliveries });
});

test("an RPC child exit after prompt acceptance fails the turn and allows a reply", { timeout: 10000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "annotation-rpc-exit-"));
	const dir = join(root, "review");
	const path = process.env.PATH;
	process.env.PATH = `${root}:${path}`;
	const model = { provider: "fixture", id: "local" };
	writeFileSync(join(root, "node"), `#!${process.execPath}
const { createInterface } = require("node:readline");
const sessionFile = process.argv[process.argv.indexOf("--session") + 1];
const send = (value, callback) => process.stdout.write(JSON.stringify(value) + "\\n", callback);
createInterface({ input: process.stdin }).on("line", (line) => {
	const { type, id, message } = JSON.parse(line);
	const data = type === "prompt" ? { disposition: "started" } : { sessionFile, sessionId: JSON.parse(require("node:fs").readFileSync(sessionFile, "utf8").split("\\n")[0]).id, model: ${JSON.stringify(model)} };
	if (type === "prompt" && !message.endsWith("try again")) {
		send({ type: "response", id, success: true, data }, () => process.exit(1));
		return;
	}
	send({ type: "response", id, success: true, data });
	if (type === "prompt") {
		send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "recovered" }] } });
		send({ type: "agent_settled", aborted: false });
	}
});
`, { mode: 0o700 });
	const ctx = { cwd: root, sessionManager: { getSessionFile: () => undefined, getBranch: () => [] } };
	const owner = openReview(dir, {
		items: () => [{ id: "source", text: "source", label: "User", kind: "user" }],
		model: () => model,
		prepareDelivery: () => assert.fail("Unexpected delivery"),
		run: (...args) => childTurn(ctx as never, ...args),
		reportPersistenceError: assert.fail,
	});
	t.after(async () => {
		await owner.close();
		process.env.PATH = path;
		rmSync(root, { recursive: true, force: true });
	});
	const id = owner.request({ action: "save", anchor: { itemId: "source", start: 0, end: 6, quote: "source" }, text: "comment" }).notes[0]!.id;
	const waitForTurn = async (index: number) => {
		const turn = () => (owner.request().notes[0] as { turns: { status: string; reply?: string }[] }).turns[index];
		for (let i = 0; i < 100 && turn()?.status === "running"; i++) await delay(40);
		return turn();
	};
	owner.request({ action: "start", noteId: id });
	assert.equal((await waitForTurn(0))?.status, "failed");
	owner.request({ action: "reply", noteId: id, text: "try again" });
	const retry = await waitForTurn(1);
	assert.equal(retry?.status, "completed");
	assert.equal(retry.reply, "recovered");
});

for (const command of ["get_state", "prompt"]) {
	test(`abort stops the child while RPC ${command} is unanswered`, { timeout: 5000 }, async (t) => {
		const root = mkdtempSync(join(tmpdir(), "annotation-rpc-"));
		const file = join(root, "child.jsonl");
		const blocked = join(root, "blocked");
		const path = process.env.PATH;
		process.env.PATH = `${root}:${path}`;
		t.after(() => {
			process.env.PATH = path;
			rmSync(root, { recursive: true, force: true });
		});
		writeFileSync(file, "");
		writeFileSync(join(root, "node"), `#!${process.execPath}
const { writeFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
createInterface({ input: process.stdin }).on("line", (line) => {
	const { type, id } = JSON.parse(line);
	if (type === ${JSON.stringify(command)}) {
		writeFileSync(${JSON.stringify(blocked)}, String(process.pid));
		return;
	}
	const data = { sessionFile: ${JSON.stringify(file)}, model: { provider: "fixture", id: "local" } };
	console.log(JSON.stringify({ type: "response", id, success: true, data }));
});
`, { mode: 0o700 });
		const controller = new AbortController();
		const turn = childTurn({ cwd: root } as never, file, { provider: "fixture", id: "local" }, false, { original: "run" }, controller.signal, { recordIntent: () => assert.fail(), clearUnpublishedIntent: assert.fail });
		const settled = assert.rejects(turn, { name: "AbortError" });
		for (let i = 0; i < 60 && !existsSync(blocked); i++) await delay(20);
		controller.abort();
		const pid = Number(readFileSync(blocked, "utf8"));
		await settled;
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	});
}
