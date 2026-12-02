import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createOriginalDelivery } from "../original.ts";
import { openReview, ReviewError, type ThreadPrompt } from "../review.ts";
import { startAnnotateServer } from "../server.ts";
import { createReviewClient } from "../tui/source.mjs";

function source(acceptanceTimeoutMs = 1000) {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
	const sent: { text: string; expandPromptTemplates: boolean; run: ReturnType<typeof AsyncLocalStorage.snapshot> }[] = [];
	const state = { id: "source", idle: true, queued: false, current: true };
	const ctx = {
		sessionManager: { getSessionId: () => state.id },
		isIdle: () => state.idle,
		hasPendingMessages: () => state.queued,
	} as ExtensionContext;
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => handlers.set(event, handler),
		sendUserMessage: (text: string, { expandPromptTemplates }: { expandPromptTemplates: boolean }) => {
			sent.push({ text, expandPromptTemplates, run: AsyncLocalStorage.snapshot() });
		},
	} as unknown as ExtensionAPI;
	const delivery = createOriginalDelivery(pi, { acceptanceTimeoutMs });
	const emit = (name: string, event: unknown) => handlers.get(name)?.(event, ctx);
	const unscoped = {
		user: (text: string) => emit("message_end", { message: { role: "user", content: [{ type: "text", text }] } }),
		assistant: (text: string, stopReason = "stop") => emit("message_end", { message: { role: "assistant", stopReason, content: [{ type: "text", text }] } }),
		settle: (aborted = false) => emit("agent_settled", { aborted }),
	};
	return {
		state, sent, unscoped, hasPending: delivery.hasPending,
		prepare: (reply?: string) => delivery.prepare(ctx, { original: "> quoted source\n\nExplain $1 here", reply }, () => state.current),
		prepareOriginal: (prompt: ThreadPrompt, onReceiptDelay: (delayed: boolean) => void) => delivery.prepare(ctx, prompt, () => state.current, onReceiptDelay),
		turn(i = 0) {
			const { run, text } = sent[i]!;
			return {
				user: (value = text) => run(unscoped.user, value),
				assistant: (value: string, stopReason = "stop") => run(unscoped.assistant, value, stopReason),
				settle: (aborted = false) => run(unscoped.settle, aborted),
			};
		},
		shutdown: () => emit("session_shutdown", {}),
	};
}

for (const reply of [undefined, "Give a concrete example"]) {
	test(`original ${reply ? "follow-up" : "root"} sends annotation context and returns only the final answer`, async () => {
		const s = source();
		const answer = s.prepare(reply)(new AbortController().signal);
		const [message] = s.sent;
		assert.match(message!.text, /> quoted source/);
		assert.match(message!.text, /Explain \$1 here/);
		if (reply) assert.ok(message!.text.includes(reply));
		assert.equal(message!.expandPromptTemplates, false);
		const turn = s.turn();
		turn.user();
		turn.assistant("checking", "toolUse");
		turn.assistant("transient", "error");
		turn.assistant("the final answer");
		turn.settle();
		assert.equal(await answer, "the final answer");
		assert.equal(s.hasPending(), false);
	});
}

for (const mismatch of ["sender", "text"]) {
	test(`a receipt with a different ${mismatch} cannot supply an annotation reply`, async () => {
		const s = source(10);
		const answer = s.prepare()(new AbortController().signal);
		const turn = s.turn();
		if (mismatch === "sender") s.unscoped.user(s.sent[0]!.text);
		else {
			turn.user("different text in the sending context");
			turn.user();
		}
		turn.assistant("not for this annotation");
		turn.settle();
		await assert.rejects(answer, ReviewError);
		assert.equal(s.hasPending(), false);
	});
}

test("the source must still be idle, unqueued and current at dispatch", async () => {
	for (const change of [{ idle: false }, { queued: true }, { current: false }, { id: "replacement" }]) {
		const s = source();
		const send = s.prepare();
		assert.equal(s.hasPending(), false);
		Object.assign(s.state, change);
		if (!("id" in change)) assert.throws(() => s.prepare(), ReviewError);
		await assert.rejects(send(new AbortController().signal), ReviewError);
		assert.equal(s.sent.length, 0);
	}
});

test("shutdown invalidates even an undispatched closure", async () => {
	const s = source();
	const send = s.prepare();
	s.shutdown();
	await assert.rejects(send(new AbortController().signal), ReviewError);
	assert.equal(s.sent.length, 0);
});

test("a later user message in the same run cannot donate its reply to the annotation", async () => {
	const s = source();
	const answer = s.prepare()(new AbortController().signal);
	const turn = s.turn();
	turn.user();
	turn.user("someone else's question");
	turn.assistant("someone else's answer");
	turn.settle();
	await assert.rejects(answer, ReviewError);
});

test("unscoped assistant and settlement events cannot finish an accepted annotation", async () => {
	const s = source();
	const answer = s.prepare()(new AbortController().signal);
	const turn = s.turn();
	turn.user();
	turn.assistant("annotation reply");
	s.unscoped.assistant("unrelated reply");
	s.unscoped.settle();
	assert.equal(s.hasPending(), true);
	turn.settle();
	assert.equal(await answer, "annotation reply");
});

test("a scoped settlement without a scoped reply fails instead of using an unrelated reply", async () => {
	const s = source();
	const answer = s.prepare()(new AbortController().signal);
	const turn = s.turn();
	turn.user();
	s.unscoped.assistant("unrelated reply");
	turn.settle();
	await assert.rejects(answer, ReviewError);
});

test("abort releases the reservation and late events do not corrupt the next send", async () => {
	const s = source();
	const controller = new AbortController();
	const send = s.prepare();
	const first = s.prepare()(controller.signal);
	assert.equal(s.hasPending(), true);
	await assert.rejects(send(controller.signal), ReviewError);
	controller.abort();
	await assert.rejects(first, ReviewError);
	const second = send(new AbortController().signal);
	const current = s.turn(1);
	current.user();
	current.assistant("second reply");
	const stale = s.turn(0);
	stale.user();
	stale.assistant("stale reply");
	stale.settle();
	current.settle();
	assert.equal(await second, "second reply");
});

for (const ending of ["shutdown", "abort", "empty", "toolUse", "error"]) {
	test(`${ending} produces a visible failure, not a partial reply`, async () => {
		const s = source();
		const answer = s.prepare()(new AbortController().signal);
		const turn = s.turn();
		turn.user();
		turn.assistant("older answer");
		if (ending === "shutdown") s.shutdown();
		else if (ending === "abort") turn.settle(true);
		else {
			turn.assistant(ending === "empty" ? " " : "partial", ending === "empty" ? "stop" : ending);
			turn.settle();
		}
		await assert.rejects(answer, ReviewError);
		assert.equal(s.hasPending(), false);
	});
}

async function reviewSocket(t: TestContext) {
	const acceptanceTimeoutMs = 25;
	const s = source(acceptanceTimeoutMs);
	const sessionId = s.state.id;
	const server = await startAnnotateServer({ port: 0, sessionId, items: [], isCurrent: () => s.state.current });
	t.after(() => server.close("end"));
	const dir = mkdtempSync(join(tmpdir(), "annotation-original-socket-"));
	const owner = openReview(dir, {
		items: () => [],
		prepareOriginal: s.prepareOriginal,
		prepareDelivery: () => assert.fail(),
		model: () => undefined,
		run: () => assert.fail(),
		reportPersistenceError: assert.fail,
	});
	t.after(async () => {
		await owner.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const token = server.enableReview(sessionId, owner.handle);
	const client = createReviewClient({ sessionId, port: server.port, token }, fetch, undefined);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let accepted = 0;
	return {
		client, turn: s.turn,
		expireReceipt: () => t.mock.timers.tick(acceptanceTimeoutMs + 1),
		acceptQueued(reply: string) {
			const received: string[] = [];
			for (; accepted < s.sent.length; accepted++) {
				const { text } = s.sent[accepted]!;
				const turn = s.turn(accepted);
				turn.user(text);
				received.push(text);
				turn.assistant(reply);
				turn.settle();
			}
			return received;
		},
	};
}

test("original socket thread records a source answer accepted after receipt expiry", async (t) => {
	const { client, expireReceipt, turn } = await reviewSocket(t);
	const noteId = randomUUID();
	const started = await client.post({ action: "start", destination: "original", createId: noteId, text: "Why is the cache stale?" });
	assert.equal(started.notes[0].turns[0].status, "running");

	expireReceipt();
	const running = started.notes[0].turns[0];
	assert.deepEqual((await client.review()).notes[0].turns[0], { ...running, receiptUnconfirmed: true });
	const sourceTurn = turn();
	sourceTurn.user("Annotation:\nWhy is the cache stale?");
	assert.deepEqual((await client.review()).notes[0].turns[0], running);
	sourceTurn.assistant("The entry expired.");
	sourceTurn.settle();
	const { notes } = await client.review();
	assert.deepEqual(notes[0].turns[0], {
		id: started.notes[0].turns[0].id,
		text: "Why is the cache stale?",
		status: "completed",
		reply: "The entry expired.",
	});
});

test("original socket retry while a late follow-up is pending delivers only once", async (t) => {
	const { client, expireReceipt, acceptQueued } = await reviewSocket(t);
	const noteId = randomUUID();
	await client.post({ action: "start", destination: "original", createId: noteId, text: "Why is the cache stale?" });
	acceptQueued("The entry expired.");

	const reply = { action: "reply", noteId, requestId: randomUUID(), text: "What is the TTL?" };
	await client.post(reply);
	expireReceipt();
	await client.post(reply);
	const retryStatus = await client.post({ ...reply, requestId: randomUUID() }).then(() => 200, (error: { status: number }) => error.status);
	assert.deepEqual(acceptQueued("Five minutes."), ["Annotation:\nWhy is the cache stale?\n\nFollow-up:\nWhat is the TTL?"]);
	assert.equal(retryStatus, 409);
	const { notes } = await client.review();
	assert.deepEqual(notes[0].turns.slice(1), [{
		id: reply.requestId,
		text: reply.text,
		status: "completed",
		reply: "Five minutes.",
	}]);
});
