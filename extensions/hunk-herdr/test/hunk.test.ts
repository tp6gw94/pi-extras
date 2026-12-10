import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { startHunkBridge } from "../bridge.ts";
import extension from "../hunk-extension.mjs";

const MAIN = "Main (this Pi)";
const BACKGROUND = "New Pi (background thread)";
const originalTmpdir = process.env.TMPDIR;
const temp = await mkdtemp("/tmp/hunk-test-");
process.env.TMPDIR = temp;
after(async () => {
	if (originalTmpdir === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = originalTmpdir;
	await rm(temp, { recursive: true, force: true });
});
const originalPiArgv = process.env.HUNK_PI_ARGV;
process.env.HUNK_PI_ARGV = JSON.stringify([process.execPath, "/launch/bin/pi"]);
after(() => {
	if (originalPiArgv === undefined) delete process.env.HUNK_PI_ARGV;
	else process.env.HUNK_PI_ARGV = originalPiArgv;
});

const review = {
	generation: 1,
	stateRevision: 1,
	files: [{ fileKey: "f1", path: "src/a.ts" }],
	notes: [
		{ id: "root", fileKey: "f1", source: "user", resolution: "active", summary: "Why this?", anchor: {} },
		{ id: "child", fileKey: "f1", parentId: "root", source: "user", resolution: "active", summary: "And this?", anchor: {} },
		{ id: "agent", fileKey: "f1", parentId: "child", source: "agent", resolution: "active", summary: "agent note", anchor: {} },
		{ id: "old", fileKey: "f1", source: "user", resolution: "resolved", summary: "done", anchor: {} },
	],
};

function replyServer(handler: (request: unknown) => string | undefined) {
	const requests: { sessionId: string; prompt: string }[] = [];
	const server = createServer((socket: Socket) => {
		let input = "";
		socket.setEncoding("utf8");
		socket.on("data", (text: string) => {
			input += text;
			const end = input.indexOf("\n");
			if (end === -1) return;
			const request = JSON.parse(input.slice(0, end));
			requests.push(request);
			const response = handler(request);
			if (response === undefined) socket.destroy();
			else socket.end(`${JSON.stringify({ status: response })}\n`);
		});
	});
	return { server, requests };
}

async function listening(handler: (request: unknown) => string | undefined, parent = tmpdir()) {
	const { server, requests } = replyServer(handler);
	const directory = await mkdtemp(join(parent, "pi-hunk-"));
	const endpoint = join(directory, "pi.sock");
	await new Promise<void>((resolve) => server.listen(endpoint, resolve));
	return { endpoint, requests, server, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

type Child = EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough & { written: string } };

function turnEvents(prompt: string, stopReason = "stop", aborted = false) {
	const user = { role: "user", content: [{ type: "text", text: prompt }], timestamp: 1 };
	const assistant = { role: "assistant", stopReason, content: [{ type: "text", text: "HUNK_REPLY\nDone." }], timestamp: 2 };
	return [
		{ type: "session", version: 3, id: "thread", timestamp: "2024-12-03T14:00:00.000Z", cwd: "/tmp/tree" },
		{ type: "future_event" },
		{ type: "agent_start" },
		{ type: "turn_start" },
		{ type: "message_start", message: user },
		{ type: "message_end", message: user },
		{ type: "message_end", message: assistant },
		{ type: "turn_end", message: assistant, toolResults: [] },
		{ type: "agent_end", messages: [user, assistant], willRetry: false },
		{ type: "agent_settled", aborted },
	].map((event) => `${JSON.stringify(event)}\n`).join("");
}

type PiEvents = (prompt: string) => string | Promise<string>;

function fakeChild(events: PiEvents, code: number, stdinError: boolean): Child {
	const child = new EventEmitter() as Child;
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	const stdin = new PassThrough() as PassThrough & { written: string };
	stdin.written = "";
	stdin.on("data", (text: Buffer) => {
		stdin.written += text.toString();
	});
	child.stdin = stdin;
	setImmediate(async () => {
		if (stdinError) stdin.destroy(new Error("EPIPE"));
		child.stdout.write(await events(stdin.written));
		child.stdout.end();
		child.emit("close", code);
	});
	return child;
}

type Call = { command: string; args: string[]; cwd?: string; child: Child };

type Choice = string | ((options: string[]) => string | undefined | Promise<string>);

function harness(choices: Choice[], scripts: { piEvents?: PiEvents; piCode?: number; hunkCode?: number; piStdinError?: boolean; hunkStdinError?: boolean; realHunk?: boolean; realPiRoot?: string } = {}) {
	const calls: Call[] = [];
	const hunkExecutable = process.env.HUNK_PI_HUNK ?? "hunk";
	const spawnProcess = ((command: string, args: string[], options: { cwd?: string }) => {
		if (command === hunkExecutable ? scripts.realHunk : scripts.realPiRoot) return spawn(command, args, options);
		const child = command !== hunkExecutable
			? fakeChild(scripts.piEvents ?? turnEvents, scripts.piCode ?? 0, scripts.piStdinError ?? false)
			: fakeChild(() => "", scripts.hunkCode ?? 0, scripts.hunkStdinError ?? false);
		calls.push({ command, args, cwd: options.cwd, child });
		return child;
	}) as never;
	const notifications: [string, string | undefined][] = [];
	let handler: (ctx: unknown) => Promise<void>;
	extension({
		on: () => {},
		registerCommand: (_definition: unknown, run: (ctx: unknown) => Promise<void>) => {
			handler = run;
		},
	}, {
		spawnProcess,
		registry: temp,
		hunkCli: scripts.realHunk ? undefined : async () => JSON.stringify({ sessions: [{ pid: process.pid, sessionId: "hunk-session", repoRoot: scripts.realPiRoot ?? "/tmp/tree" }] }),
	});
	return {
		run: (snapshot = review) => handler!({
			review: { snapshot: () => ({ ...snapshot }) },
			dialogs: { select: async ({ options }: { options: string[] }) => {
				const choice = choices.shift();
				return typeof choice === "function" ? choice(options) : choice;
			} },
			notify: (message: string, level?: string) => notifications.push([message, level]),
		}),
		notifications,
		calls,
		piCalls: () => calls.filter((call) => call.command !== hunkExecutable),
		replyCalls: () => calls.filter((call) => call.command === hunkExecutable),
	};
}

async function settled(notifications: [string, string | undefined][], text: string) {
	for (let index = 0; index < 200 && !notifications.some(([message]) => message.includes(text)); index++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.ok(notifications.some(([message]) => message.includes(text)), `notified ${text}: ${JSON.stringify(notifications)}`);
}

async function stateHome() {
	const home = await mkdtemp(join(tmpdir(), "hunk-state-"));
	process.env.XDG_STATE_HOME = home;
}

test("Send delivers the pending user notes to the launching runtime once", async (t) => {
	const main = await listening(() => "accepted");
	const executable = "/opt/chosen Hunk/hunk";
	const previous = process.env.HUNK_PI_HUNK;
	process.env.HUNK_PI_HUNK = executable;
	t.after(() => {
		if (previous === undefined) delete process.env.HUNK_PI_HUNK;
		else process.env.HUNK_PI_HUNK = previous;
	});
	process.env.HUNK_PI_ENDPOINT = main.endpoint;
	process.env.HUNK_PI_SESSION = "session-a";
	try {
		const { run, notifications, calls } = harness([MAIN]);
		await run();
		assert.equal(main.requests.length, 1);
		assert.equal(main.requests[0].sessionId, "session-a");
		assert.match(main.requests[0].prompt, /Why this\?/);
		assert.match(main.requests[0].prompt, /And this\?/);
		assert.doesNotMatch(main.requests[0].prompt, /agent note/);
		assert.doesNotMatch(main.requests[0].prompt, /"done"/);
		const replyArgv = main.requests[0].prompt.split("\n").find((line) => line.startsWith("["));
		assert.deepEqual(JSON.parse(replyArgv ?? "null"), [
			executable, "session", "comment", "add", "hunk-session", "--reply-to", "<NOTE_ID>", "--summary", "<TEXT>", "--author", "Pi",
		]);
		assert.deepEqual(notifications, [["Sent to the launching Pi.", undefined]]);
		assert.deepEqual(calls, []);

		await run();
		assert.equal(main.requests.length, 1);
		assert.equal(notifications[1][0], "No unsent user notes on the current diff");
	} finally {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		await main.close();
	}
});

test("a reply to an Agent Note goes to the same Main session without choosing again", async (t) => {
	const main = await listening(() => "accepted");
	process.env.HUNK_PI_ENDPOINT = main.endpoint;
	process.env.HUNK_PI_SESSION = "session-a";
	t.after(async () => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		await main.close();
	});
	const { run, piCalls } = harness([MAIN]);
	await run();
	await run({
		...review,
		stateRevision: 2,
		notes: [
			...review.notes,
			{ ...review.notes[1], id: "reply", parentId: "agent", summary: "Please clarify" },
		],
	});
	assert.deepEqual(main.requests.map(({ sessionId }) => sessionId), ["session-a", "session-a"]);
	const { prompt } = main.requests[1];
	const { notes } = JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n")));
	assert.deepEqual(notes, [{ noteId: "reply", file: "src/a.ts", comment: "Please clarify", replyingTo: "agent note" }]);
	assert.deepEqual(piCalls(), []);
});

test("replacing Main sends the whole pending batch to the chosen Pi and keeps that target for this review", async (t) => {
	const original = await listening(() => "accepted");
	process.env.HUNK_PI_ENDPOINT = original.endpoint;
	process.env.HUNK_PI_SESSION = "original";
	const received: string[] = [];
	const other: string[] = [];
	for (const [name, id, cwd, inbox] of [
		["Chosen\u001b[31m\nPi", "abc12345-one", process.cwd(), received],
		["Other", "xyz12345-two", process.cwd(), other],
		["Wrong folder", "elsewhere", temp, other],
	] as const) {
		const bridge = await startHunkBridge(id, async (prompt) => { inbox.push(prompt); return true; }, { cwd, name: () => name }, temp);
		t.after(bridge.close);
	}
	t.after(() => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
	});
	const dialogs: string[][] = [];
	const ui = harness([MAIN, MAIN, (options) => {
		dialogs.push(options);
		return options.find((label) => label.startsWith("Chosen Pi"));
	}]);
	await ui.run();
	await original.close();
	const notes = [...review.notes, { ...review.notes[1], id: "reply" }, { ...review.notes[0], id: "new-root" }];
	await ui.run({ ...review, notes });
	await ui.run({ ...review, notes: [...notes, { ...review.notes[1], id: "later" }] });
	assert.deepEqual(dialogs.map((options) => options.sort()), [[`Chosen Pi · abc12345 · PID ${process.pid}`, `Other · xyz12345 · PID ${process.pid}`]]);
	assert.deepEqual(other, []);
	assert.deepEqual(received.map((prompt) => JSON.parse(prompt.split("\n\n").at(-1)!).notes.map((note: { noteId: string }) => note.noteId)), [["reply", "new-root"], ["later"]]);
});

test("selecting the second of two identically named replacement Main sessions sends only to that session", async (t) => {
	process.env.HUNK_PI_ENDPOINT = join(temp, "offline", "pi.sock");
	process.env.HUNK_PI_SESSION = "original";
	const received: string[] = [];
	const candidates = [];
	for (const id of ["abc12345-one", "abc12345-two"]) {
		const bridge = await startHunkBridge(id, async () => { received.push(id); return true; }, { cwd: process.cwd(), name: () => "Main" }, temp);
		candidates.push(bridge);
		t.after(bridge.close);
	}
	t.after(() => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
	});
	const dialogs: string[][] = [];
	const ui = harness([MAIN, (options) => {
		dialogs.push(options);
		return options[1];
	}]);
	await ui.run();
	assert.equal(dialogs[0]?.length, 2);
	assert.notEqual(dialogs[0][0], dialogs[0][1]);
	const second = candidates[0].endpoint < candidates[1].endpoint ? candidates[1] : candidates[0];
	assert.deepEqual(received, [second.sessionId]);
});

test("cancelling the only replacement leaves Main pending without blocking Background", async (t) => {
	await stateHome();
	const original = await listening(() => "accepted");
	process.env.HUNK_PI_ENDPOINT = original.endpoint;
	process.env.HUNK_PI_SESSION = "original";
	const received: string[] = [];
	const replacement = await startHunkBridge("abc12345-one", async (prompt) => { received.push(prompt); return true; }, { cwd: process.cwd(), name: () => "One" }, temp);
	t.after(async () => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		delete process.env.XDG_STATE_HOME;
		await replacement.close();
	});
	const updated = { ...review, notes: [...review.notes, { ...review.notes[1], id: "reply", summary: "Main follow-up" }, { ...review.notes[0], id: "fresh", summary: "Background only" }] };
	const dialogs: string[][] = [];
	const ui = harness([MAIN, BACKGROUND, (options) => { dialogs.push(options); return undefined; }, (options) => {
		updated.stateRevision++;
		return options[0];
	}, (options) => options[0]]);
	await ui.run();
	await original.close();
	await ui.run(updated);
	await settled(ui.notifications, "posted a reply");
	assert.deepEqual(dialogs, [[`One · abc12345 · PID ${process.pid}`]]);
	assert.match(ui.piCalls()[0].child.stdin.written, /Background only/);
	assert.deepEqual(received, []);
	await ui.run(updated);
	assert.match(ui.notifications.at(-1)![0], /review changed/i);
	assert.deepEqual(received, []);
	await ui.run(updated);
	assert.equal(received.length, 1);
	assert.match(received[0], /Main follow-up/);
	assert.doesNotMatch(received[0], /Background only/);
	assert.equal(ui.piCalls().length, 1);
});

test("a review edit during an unsuccessful replacement search leaves Background notes unsent", async (t) => {
	let online = true;
	const original = await listening(() => online ? "accepted" : "mismatch");
	process.env.HUNK_PI_ENDPOINT = original.endpoint;
	process.env.HUNK_PI_SESSION = "original";
	const updated = { ...review, notes: [...review.notes, { ...review.notes[1], id: "reply" }, { ...review.notes[0], id: "fresh" }] };
	const stale = await listening(() => {
		updated.stateRevision++;
		updated.notes = updated.notes.filter(({ id }) => id !== "fresh");
		return "mismatch";
	}, "/tmp");
	t.after(async () => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		await Promise.all([original.close(), stale.close()]);
	});
	t.after(() => rm(dirname(stale.endpoint), { recursive: true, force: true }));
	await writeFile(join(temp, `${basename(dirname(stale.endpoint))}.json`), JSON.stringify({ sessionId: "stale", cwd: process.cwd() }), { mode: 0o600 });
	const ui = harness([MAIN, BACKGROUND]);
	await ui.run();
	online = false;
	await ui.run(updated);
	assert.match(ui.notifications.at(-1)![0], /review changed/i);
	assert.deepEqual(ui.piCalls(), []);
	assert.ok(!ui.notifications.some(([message]) => message.startsWith("Queued")));
});

test("a receiver that loses its private directory after selection gets no notes", async (t) => {
	process.env.HUNK_PI_ENDPOINT = join(temp, "offline", "pi.sock");
	process.env.HUNK_PI_SESSION = "offline";
	const received: string[] = [];
	const pi = await startHunkBridge("main", async (prompt) => { received.push(prompt); return true; }, { cwd: process.cwd(), name: () => "Main" }, temp);
	t.after(async () => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		await pi.close();
	});
	const ui = harness([MAIN, async (options) => {
		await chmod(dirname(pi.endpoint), 0o755);
		return options[0];
	}]);
	await ui.run();
	assert.deepEqual(received, []);
	assert.match(ui.notifications.at(-1)![0], /private directory/);
});

test("Main refuses a frame enlarged by JSON escaping before connecting", async (t) => {
	const main = await listening(() => "accepted");
	let connections = 0;
	main.server.on("connection", () => { connections++; });
	process.env.HUNK_PI_ENDPOINT = main.endpoint;
	process.env.HUNK_PI_SESSION = "session-a";
	t.after(async () => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		await main.close();
	});
	const { run, notifications } = harness([MAIN]);
	await run({ ...review, notes: [{ ...review.notes[0], summary: "\u0000".repeat(600_000) }] });
	assert.match(notifications[0][0], /too large for Pi/);
	assert.equal(connections, 0);
	assert.deepEqual(main.requests, []);
});

test("a stale Main runtime is rejected and the notes stay selectable for Background", async () => {
	const main = await listening(() => "mismatch");
	process.env.HUNK_PI_ENDPOINT = main.endpoint;
	process.env.HUNK_PI_SESSION = "session-a";
	await stateHome();
	try {
		const { run, notifications, piCalls } = harness([MAIN, BACKGROUND]);
		await run();
		assert.equal(main.requests.length, 1);
		assert.match(notifications[0][0], /changed before delivery/);
		assert.equal(notifications[0][1], "error");

		await run();
		await settled(notifications, "posted a reply");
		assert.equal(piCalls().length, 1);
	} finally {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		delete process.env.XDG_STATE_HOME;
		await main.close();
	}
});

test("an unreachable Main never starts Background and the notes stay selectable", async () => {
	const closed = await listening(() => "accepted");
	const endpoint = closed.endpoint;
	await closed.close();
	process.env.HUNK_PI_ENDPOINT = endpoint;
	process.env.HUNK_PI_SESSION = "session-a";
	await stateHome();
	try {
		const { run, notifications, calls, piCalls } = harness([MAIN, BACKGROUND]);
		await run();
		assert.deepEqual(calls, []);
		assert.match(notifications[0][0], /not listening/);
		assert.equal(notifications[0][1], "error");

		await run();
		await settled(notifications, "posted a reply");
		assert.equal(piCalls().length, 1);
		assert.equal(notifications.filter(([message]) => message === "Queued Pi handoffs for 1 thread.").length, 1);
	} finally {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		delete process.env.XDG_STATE_HOME;
	}
});

test("a connection error before send leaves notes eligible once Main goes offline", async (t) => {
	const blocked = join(temp, "not-a-folder");
	await writeFile(blocked, "");
	process.env.HUNK_PI_ENDPOINT = join(blocked, "pi.sock");
	process.env.HUNK_PI_SESSION = "original";
	const received: string[] = [];
	const candidate = await startHunkBridge("replacement", async (prompt) => { received.push(prompt); return true; }, { cwd: process.cwd(), name: () => "Replacement" }, temp);
	t.after(async () => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		await candidate.close();
	});
	const dialogs: string[][] = [];
	const pickReplacement = (options: string[]) => { dialogs.push(options); return options[0]; };
	const ui = harness([MAIN, (options) => options.includes(MAIN) ? MAIN : pickReplacement(options), pickReplacement]);
	await ui.run();
	assert.deepEqual(dialogs, []);
	assert.deepEqual(received, []);
	assert.match(ui.notifications.at(-1)![0], /notes were not sent/i);
	await rm(blocked);
	await ui.run();
	assert.equal(dialogs.length, 1);
	assert.equal(received.length, 1);
	assert.match(received[0], /Why this\?/);
});

test("a definite rejection leaves notes eligible once Main goes offline", async (t) => {
	const original = await startHunkBridge("original", async () => false);
	const received: string[] = [];
	const candidate = await startHunkBridge("replacement", async (prompt) => { received.push(prompt); return true; }, { cwd: process.cwd(), name: () => "Replacement" }, temp);
	process.env.HUNK_PI_ENDPOINT = original.endpoint;
	process.env.HUNK_PI_SESSION = original.sessionId;
	t.after(async () => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		await original.close();
		await candidate.close();
	});
	let offeredReplacement = false;
	const pickMain = (options: string[]) => {
		if (options.includes(MAIN)) return MAIN;
		offeredReplacement = true;
		return options[0];
	};
	const ui = harness([pickMain, pickMain, pickMain]);
	await ui.run();
	assert.equal(offeredReplacement, false);
	assert.deepEqual(received, []);
	assert.match(ui.notifications.at(-1)![0], /notes were not sent/i);

	await original.close();
	await ui.run();
	assert.equal(offeredReplacement, true);
	assert.equal(received.length, 1);
	assert.match(received[0], /Why this\?/);
});

test("losing a receipt keeps that note out of a replacement Main's batch", async (t) => {
	const original = await listening(() => undefined);
	process.env.HUNK_PI_ENDPOINT = original.endpoint;
	process.env.HUNK_PI_SESSION = "original";
	const received: string[] = [];
	const candidate = await startHunkBridge("replacement", async (prompt) => { received.push(prompt); return true; }, { cwd: process.cwd(), name: () => "Replacement" }, temp);
	t.after(async () => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		await candidate.close();
	});
	const ui = harness([MAIN, MAIN, (options) => options[0]]);
	const old = review.notes[0];
	await ui.run({ ...review, notes: [old] });
	await original.close();
	assert.match(original.requests[0].prompt, /Why this\?/);
	const mixed = { ...review, notes: [old, { ...old, id: "fresh" }] };
	await ui.run(mixed);
	await ui.run(mixed);
	assert.deepEqual(received.map((prompt) => JSON.parse(prompt.split("\n\n").at(-1)!).notes.map(({ noteId }: { noteId: string }) => noteId)), [["fresh"]]);
	assert.match(ui.notifications.at(-1)![0], /pending for their original Main/);
	assert.deepEqual(ui.piCalls(), []);
});

test("an explicit Main retry after a generic error gives the same notes a new delivery ID", async (t) => {
	let attempt = 0;
	const main = await listening(() => ++attempt === 1 ? "error" : "accepted");
	process.env.HUNK_PI_ENDPOINT = main.endpoint;
	process.env.HUNK_PI_SESSION = "session-a";
	try {
		const alternative: string[] = [];
		const candidate = await startHunkBridge("alternative", async (prompt) => { alternative.push(prompt); return true; }, { cwd: process.cwd(), name: () => "Alternative" }, temp);
		t.after(candidate.close);
		const unexpected: string[][] = [];
		const { run, notifications, calls } = harness([MAIN, (options) => { unexpected.push(options); return BACKGROUND; }]);
		await run();
		assert.equal(main.requests.length, 1);
		assert.match(notifications[0][0], /did not confirm delivery/);
		assert.equal(notifications[0][1], "warning");

		await run();
		assert.equal(main.requests.length, 2);
		const [first, retry] = main.requests.map(({ prompt }) => JSON.parse(prompt.split("\n\n").at(-1)!));
		const { deliveryId: firstId, ...firstReview } = first;
		const { deliveryId: retryId, ...retryReview } = retry;
		assert.deepEqual(retryReview, firstReview);
		assert.equal(typeof firstId, "string");
		assert.equal(typeof retryId, "string");
		assert.notEqual(firstId, retryId);
		assert.deepEqual(unexpected, []);
		assert.deepEqual(alternative, []);
		assert.deepEqual(notifications.at(-1), ["Sent to the launching Pi.", undefined]);
		assert.deepEqual(calls, []);
	} finally {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		await main.close();
	}
});

test("a successful Main retry does not replace a thread's accepted Background route", async (t) => {
	let accepting = false;
	const main = await listening(() => accepting ? "accepted" : undefined);
	await stateHome();
	process.env.HUNK_PI_ENDPOINT = main.endpoint;
	process.env.HUNK_PI_SESSION = "session-a";
	t.after(async () => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		delete process.env.XDG_STATE_HOME;
		await main.close();
	});
	const { run, notifications, piCalls } = harness([MAIN, BACKGROUND]);
	const [root, child] = review.notes;
	await run({ ...review, notes: [root] });
	await run({ ...review, notes: [root, child] });
	await settled(notifications, "posted a reply");
	assert.match(piCalls()[0].child.stdin.written, /And this\?/);

	accepting = true;
	await run({ ...review, notes: [root, child] });
	assert.deepEqual(notifications.at(-1), ["Sent to the launching Pi.", undefined]);
	assert.match(main.requests.at(-1)!.prompt, /Why this\?/);
	assert.doesNotMatch(main.requests.at(-1)!.prompt, /And this\?/);

	notifications.length = 0;
	await run({ ...review, notes: [root, child, { ...child, id: "follow-up", summary: "Still for Background" }] });
	await settled(notifications, "posted a reply");
	assert.match(piCalls()[1].child.stdin.written, /Still for Background/);
	assert.deepEqual(piCalls()[1].args, piCalls()[0].args);
	assert.equal(main.requests.length, 2);
});

test("Main leaves an unconfirmed note pending until the same thread's Background handoff finishes", { timeout: 5_000 }, async (t) => {
	let accepting = false;
	const main = await listening(() => accepting ? "accepted" : undefined);
	await stateHome();
	process.env.HUNK_PI_ENDPOINT = main.endpoint;
	process.env.HUNK_PI_SESSION = "session-a";
	t.after(async () => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		delete process.env.XDG_STATE_HOME;
		await main.close();
	});
	let receive!: (prompt: string) => void;
	const received = new Promise<string>((resolve) => { receive = resolve; });
	let release!: () => void;
	const receipt = new Promise<void>((resolve) => { release = resolve; });
	const { run, notifications, replyCalls } = harness([MAIN, BACKGROUND], {
		piEvents: async (prompt) => {
			receive(prompt);
			await receipt;
			return turnEvents(prompt);
		},
	});
	const [root, child, agent] = review.notes;
	const thread = { ...review, notes: [root, child] };
	await run({ ...review, notes: [root] });
	accepting = true;
	try {
		await run(thread);
		assert.match(await received, /And this\?/);
		assert.equal(main.requests.length, 1, "Main must not retry in the send that chose Background");
		await run(thread);
		assert.equal(main.requests.length, 1, "Main must not retry before Background accepts");
	} finally {
		release();
		await settled(notifications, "posted a reply");
	}

	notifications.length = 0;
	await run({ ...review, notes: [root, child, agent, { ...child, id: "follow-up", parentId: agent.id, summary: "Reply to Background" }] });
	await settled(notifications, "posted a reply");
	assert.equal(main.requests.length, 2);
	const retry = JSON.parse(main.requests[1].prompt.split("\n\n").at(-1)!);
	assert.deepEqual(retry.notes.map(({ noteId }: { noteId: string }) => noteId), [root.id]);
	assert.equal(JSON.parse(replyCalls()[1].child.stdin.written).comments[0].replyTo, "follow-up");
});

test("choosing Background for a new thread does not redirect a Main reply in the same send", async (t) => {
	const main = await listening(() => "accepted");
	await stateHome();
	process.env.HUNK_PI_ENDPOINT = main.endpoint;
	process.env.HUNK_PI_SESSION = "session-a";
	t.after(async () => {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		delete process.env.XDG_STATE_HOME;
		await main.close();
	});
	const { run, notifications, piCalls } = harness([MAIN, BACKGROUND]);
	await run();
	await run({
		...review,
		stateRevision: 2,
		notes: [
			...review.notes,
			{ ...review.notes[1], id: "reply", summary: "Main follow-up" },
			{ ...review.notes[0], id: "fresh", summary: "New thread" },
		],
	});
	await settled(notifications, "posted a reply");
	assert.equal(main.requests.length, 2);
	assert.match(main.requests[1].prompt, /Main follow-up/);
	assert.doesNotMatch(main.requests[1].prompt, /New thread/);
	assert.equal(piCalls().length, 1);
	assert.match(piCalls()[0].child.stdin.written, /New thread/);
	assert.doesNotMatch(piCalls()[0].child.stdin.written, /Main follow-up/);
});

test("Background reuses one isolated conversation per root and never contacts a Pi endpoint", async () => {
	await stateHome();
	const endpointServer = await listening(() => "accepted");
	process.env.HUNK_PI_ENDPOINT = endpointServer.endpoint;
	process.env.HUNK_PI_SESSION = "session-a";
	try {
		const first = harness([BACKGROUND]);
		await first.run();
		await settled(first.notifications, "posted a reply");
		const firstRun = first.piCalls()[0];
		assert.equal(firstRun.cwd, "/tmp/tree");
		assert.match(firstRun.child.stdin.written, /Why this\?/);
		assert.match(firstRun.child.stdin.written, /HUNK_REPLY/);
		const directory = firstRun.args[firstRun.args.indexOf("--session-dir") + 1];
		assert.match(directory, /hunk[/\\]herdr-threads[/\\]hunk-[0-9a-f]{64}$/);
		assert.deepEqual(firstRun.args.slice(-2), ["--session-id", directory.split(/[/\\]/).pop()]);
		const reply = first.replyCalls()[0];
		assert.deepEqual(reply.args, ["session", "comment", "apply", "hunk-session", "--stdin", "--json"]);
		const comments = JSON.parse(reply.child.stdin.written).comments;
		assert.equal(comments[0].replyTo, "child");
		assert.match(comments[0].summary, /Done\./);

		await writeFile(join(directory, "thread.jsonl"), "{}\n");
		const second = harness([BACKGROUND]);
		await second.run();
		await settled(second.notifications, "posted a reply");
		assert.deepEqual(second.piCalls()[0].args.slice(-2), ["--session", join(directory, "thread.jsonl")]);
		assert.deepEqual(endpointServer.requests, []);
	} finally {
		delete process.env.HUNK_PI_ENDPOINT;
		delete process.env.HUNK_PI_SESSION;
		delete process.env.XDG_STATE_HOME;
		await endpointServer.close();
	}
});

test("Background refuses an ambiguous saved conversation instead of guessing", async () => {
	await stateHome();
	try {
		const seeded = harness([BACKGROUND]);
		await seeded.run();
		await settled(seeded.notifications, "posted a reply");
		const directory = seeded.piCalls()[0].args[seeded.piCalls()[0].args.indexOf("--session-dir") + 1];
		await writeFile(join(directory, "a.jsonl"), "{}\n");
		await writeFile(join(directory, "b.jsonl"), "{}\n");
		const second = harness([BACKGROUND]);
		await second.run();
		await settled(second.notifications, "Remove all but one");
		assert.equal(second.piCalls().length, 0);
		assert.ok(second.notifications.some(([message]) => message.includes("notes remain unsent")));
	} finally {
		delete process.env.XDG_STATE_HOME;
	}
});

test("Background delivery failure keeps notes unsent and survives a closed Pi stdin", async () => {
	await stateHome();
	try {
		const { run, notifications, piCalls, replyCalls } = harness([BACKGROUND, BACKGROUND], { piEvents: () => "", piCode: 1, piStdinError: true });
		await run();
		await settled(notifications, "notes remain unsent");
		notifications.length = 0;
		await run();
		await settled(notifications, "notes remain unsent");
		assert.equal(piCalls().length, 2);
		assert.match(piCalls()[1].child.stdin.written, /Why this\?/);
		assert.deepEqual(replyCalls(), []);
	} finally {
		delete process.env.XDG_STATE_HOME;
	}
});

const completeSettlement = '{"type":"agent_settled","aborted":false}\n';
const incompleteTurns: [string, PiEvents][] = [
	["stops unsuccessfully", (prompt) => turnEvents(prompt, "length")],
	["has only an earlier settlement", (prompt) => completeSettlement + turnEvents(prompt).replace(completeSettlement, "")],
	["aborts before a later successful settlement", (prompt) => turnEvents(prompt, "stop", true) + completeSettlement],
];

for (const [outcome, piEvents] of incompleteTurns) {
	test(`an accepted Background turn that ${outcome} cannot resend or post an Agent Note`, async () => {
		await stateHome();
		try {
			const { run, notifications, piCalls, replyCalls } = harness([BACKGROUND, BACKGROUND], { piEvents });
			await run();
			await settled(notifications, "Background Pi");
			assert.match(notifications.at(-1)?.[0] ?? "", /accepted the notes but did not finish/);
			await run();
			assert.equal(notifications.at(-1)?.[0], "No unsent user notes on the current diff");
			assert.equal(piCalls().length, 1);
			assert.deepEqual(replyCalls(), []);
		} finally {
			delete process.env.XDG_STATE_HOME;
		}
	});
}

test("a later assistant event cannot replace the settled Background reply", async () => {
	await stateHome();
	try {
		const laterReply = JSON.stringify({
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "HUNK_REPLY\nLater reply." }] },
		});
		const { run, notifications, replyCalls } = harness([BACKGROUND], {
			piEvents: (prompt) => `${turnEvents(prompt)}${laterReply}\n`,
		});
		await run();
		await settled(notifications, "posted a reply");
		assert.deepEqual(JSON.parse(replyCalls()[0].child.stdin.written), {
			comments: [{ replyTo: "child", summary: "Done.", author: "Pi" }],
		});
	} finally {
		delete process.env.XDG_STATE_HOME;
	}
});

test("malformed Background output without a matching user event leaves notes unsent", async () => {
	await stateHome();
	try {
		const { run, notifications, replyCalls } = harness([BACKGROUND, BACKGROUND], {
			piEvents: (prompt) => `${JSON.stringify({
				type: "message_end", message: { role: "user", content: [null, { type: "text", text: prompt }] },
			})}\n`,
		});
		for (let attempt = 0; attempt < 2; attempt++) {
			notifications.length = 0;
			await run();
			await settled(notifications, "notes remain unsent. Pi returned an invalid JSON event stream.");
		}
		assert.deepEqual(replyCalls(), []);
	} finally {
		delete process.env.XDG_STATE_HOME;
	}
});

const malformedBackground = [
	{ name: "a primitive before acceptance", before: "7\n", after: "" },
	{ name: "a null event before acceptance", before: "null\n", after: "" },
	...[null, [null]].map((content) => ({
		name: `assistant content ${JSON.stringify(content)} after acceptance`,
		before: "",
		after: `${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content } })}\n`,
	})),
];

for (const { name, before, after } of malformedBackground) {
	test(`malformed Background output (${name}) cannot undo acceptance or post a reply`, async () => {
		await stateHome();
		try {
			const { run, notifications, replyCalls } = harness([BACKGROUND, BACKGROUND], {
				piEvents: (prompt) => `${before}${turnEvents(prompt)}${after}`,
			});
			await run();
			await settled(notifications, "accepted the notes but did not finish successfully");
			assert.ok(notifications.some(([message]) => message.includes("Pi returned an invalid JSON event stream.")));
			await run();
			assert.equal(notifications.at(-1)?.[0], "No unsent user notes on the current diff");
			assert.deepEqual(replyCalls(), []);
		} finally {
			delete process.env.XDG_STATE_HOME;
		}
	});
}

test("a Background child closing with an unterminated frame cannot undo acceptance or post a reply", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "hunk-jsonl-"));
	const { HUNK_PI_ARGV, XDG_STATE_HOME } = process.env;
	t.after(async () => {
		process.env.HUNK_PI_ARGV = HUNK_PI_ARGV!;
		if (XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = XDG_STATE_HOME;
		await rm(directory, { recursive: true, force: true });
	});
	const cli = join(directory, "pi.mjs");
	await writeFile(cli, `import { readFileSync } from "node:fs";
const turnEvents = ${turnEvents.toString()};
process.stdout.write(turnEvents(readFileSync(0, "utf8")) + '{"type":');
`);
	process.env.HUNK_PI_ARGV = JSON.stringify([process.execPath, cli]);
	process.env.XDG_STATE_HOME = directory;
	const { run, notifications, replyCalls } = harness([BACKGROUND, BACKGROUND], { realPiRoot: directory });
	await run();
	await settled(notifications, "accepted the notes but did not finish successfully");
	assert.ok(notifications.some(([message]) => message.includes("Pi returned an invalid JSON event stream.")));
	await run();
	assert.equal(notifications.at(-1)?.[0], "No unsent user notes on the current diff");
	assert.deepEqual(replyCalls(), []);
});

test("a new reply to a busy Background thread can be retried without choosing again", async () => {
	await stateHome();
	try {
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => { release = resolve; });
		const { run, notifications, piCalls } = harness([BACKGROUND], {
			piEvents: async (prompt) => {
				await blocked;
				return turnEvents(prompt);
			},
		});
		const updated = {
			...review,
			stateRevision: 2,
			notes: [...review.notes, { ...review.notes[1], id: "new", summary: "New reply" }],
		};
		await run();
		await run(updated);
		release();
		assert.ok(notifications.some(([message]) => /busy.*not queued.*retry/i.test(message)));
		await settled(notifications, "posted a reply");
		const { args } = piCalls()[0];
		const sessionFile = join(args[args.indexOf("--session-dir") + 1], "thread.jsonl");
		await writeFile(sessionFile, "{}\n");
		notifications.length = 0;
		await run(updated);
		await settled(notifications, "posted a reply");
		assert.equal(piCalls().length, 2);
		assert.deepEqual(piCalls()[1].args.slice(-2), ["--session", sessionFile]);
		assert.match(piCalls()[1].child.stdin.written, /New reply/);
		assert.doesNotMatch(piCalls()[1].child.stdin.written, /And this\?/);
	} finally {
		delete process.env.XDG_STATE_HOME;
	}
});

test("the launch-selected executables deliver Background notes and post replies despite a different PATH", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "hunk-exec-"));
	const env = { ...process.env };
	t.after(async () => {
		for (const key of ["PATH", "HUNK_PI_HUNK", "HUNK_PI_ARGV", "XDG_STATE_HOME", "HUNK_TEST_REPLY"]) {
			if (env[key] === undefined) delete process.env[key];
			else process.env[key] = env[key];
		}
		await rm(directory, { recursive: true, force: true });
	});
	const alternate = join(directory, "herdr-bin");
	await mkdir(alternate);
	for (const executable of ["hunk", "pi", "node"]) {
		await writeFile(join(alternate, executable), "#!/bin/sh\nexit 71\n", { mode: 0o700 });
	}
	const chosen = join(directory, "pi hunk wrapper");
	const reply = join(directory, "reply.json");
	await writeFile(chosen, `#!/bin/sh
case "$*" in
  'session list --json') printf '%s\\n' '{"sessions":[{"pid":${process.pid},"sessionId":"selected-session","repoRoot":"${directory}"}]}' ;;
  'session comment apply selected-session --stdin --json') /bin/cat > "$HUNK_TEST_REPLY" ;;
  *) exit 72 ;;
esac
`, { mode: 0o700 });
	process.env.PATH = `${alternate}:/usr/bin:/bin`;
	process.env.HUNK_PI_HUNK = chosen;
	const node = join(directory, "original Pi", "node");
	const cli = join(directory, "original Pi", "cli.js");
	process.env.HUNK_PI_ARGV = JSON.stringify([node, cli]);
	process.env.HUNK_TEST_REPLY = reply;
	process.env.XDG_STATE_HOME = directory;
	const { run, notifications, piCalls } = harness([BACKGROUND], { realHunk: true });
	await run();
	await settled(notifications, "posted a reply");
	const [background] = piCalls();
	assert.equal(background.command, node);
	assert.deepEqual(background.args.slice(0, 3), [cli, "--mode", "json"]);
	assert.equal(background.cwd, directory);
	assert.deepEqual(JSON.parse(await readFile(reply, "utf8")), {
		comments: [{ replyTo: "child", summary: "Done.", author: "Pi" }],
	});
});

test("a reply post failure is reported as delivered, not as a delivery failure", async () => {
	await stateHome();
	try {
		const { run, notifications } = harness([BACKGROUND], { hunkCode: 1, hunkStdinError: true });
		await run();
		await settled(notifications, "reply failed");
		assert.ok(notifications.some(([message]) => message.includes("Notes were delivered to background session")));
		assert.ok(!notifications.some(([message]) => message.includes("notes remain unsent")));
	} finally {
		delete process.env.XDG_STATE_HOME;
	}
});
