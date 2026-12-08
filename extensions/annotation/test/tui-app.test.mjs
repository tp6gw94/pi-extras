import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "pi-annotate-tui";
import { AnnotationApp } from "../tui/app.mjs";

const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

function makeFixture({ items, notes = [] }) {
	const root = mkdtempSync(join(tmpdir(), "pi-annotate-app-"));
	const work = join(root, "work");
	mkdirSync(work);
	mkdirSync(join(root, "annotation", "live"), { recursive: true });
	writeFileSync(
		join(root, "annotation", "live", "source.json"),
		JSON.stringify({ sessionId: "session-12345678", cwd: work, port: 4747, token: "tok", label: "main" }),
	);
	const posts = [];
	const state = { notes: structuredClone(notes) };
	const fetchImpl = async (url, init = {}) => {
		if (url.endsWith("/api/snapshot")) {
			return { ok: true, status: 200, json: async () => ({ sessionId: "session-12345678", version: 1, items }) };
		}
		if ((init.method ?? "GET") === "GET") {
			return { ok: true, status: 200, json: async () => ({ notes: state.notes }) };
		}
		const action = JSON.parse(init.body);
		posts.push(action);
		if (action.action === "save") {
			const note = { id: "note-1", status: "pending", anchor: action.anchor, text: action.text, version: "v1" };
			state.notes = [note];
			return { ok: true, status: 200, json: async () => ({ notes: state.notes, noteId: note.id }) };
		}
		if (action.action === "start") {
			state.notes = state.notes.map((note) =>
				note.id === action.noteId ? { ...note, status: "thread", destination: action.destination, turns: [] } : note,
			);
		}
		if (action.action === "reply") {
			state.notes = state.notes.map((note) =>
				note.id === action.noteId
					? { ...note, turns: [...note.turns, { id: action.requestId, text: action.text, status: "running" }] }
					: note,
			);
		}
		if (action.action === "delete") state.notes = state.notes.filter((note) => note.id !== action.noteId);
		if (action.action === "send") {
			state.notes = state.notes.map((note) => action.noteIds.includes(note.id) ? { ...note, status: "sent" } : note);
			return { ok: true, status: 200, json: async () => ({ notes: state.notes, sentRequestId: action.requestId }) };
		}
		return { ok: true, status: 200, json: async () => ({ notes: state.notes }) };
	};
	const tui = {
		terminal: { rows: 24, columns: 100, setTitle() {} },
		requestRender() {},
		setFocus() {},
	};
	return { root, work, posts, state, fetchImpl, tui };
}

function appFor(fixture, overrides = {}) {
	return new AnnotationApp({
		annotationDir: join(fixture.root, "annotation"),
		cwd: fixture.work,
		tui: fixture.tui,
		fetchImpl: fixture.fetchImpl,
		pollMs: 0,
		sourcePollMs: 0,
		...overrides,
	});
}

test("selects the one live source and saving a note never sends it", async () => {
	const fixture = makeFixture({
		items: [
			{ id: "i1", kind: "user", label: "You", text: "hello\nworld" },
			{ id: "i2", kind: "assistant", label: "Assistant", text: "answer" },
		],
	});
	const app = appFor(fixture);
	await app.mount();
	assert.match(app.render(100)[0], /main · session/);

	app.handleInput("c");
	for (const character of "note text") app.handleInput(character);
	app.handleInput("\r");
	await settle();

	assert.deepEqual(
		fixture.posts.map((post) => post.action),
		["save"],
	);
	assert.match(app.render(100).join("\n"), /Note saved\. Nothing was sent/);
	assert.match(stripVTControlCharacters(app.render(100).join("\n")), /Pending  note text/);

	app.handleInput("s");
	const picker = app.render(100).join("\n");
	assert.match(picker, /Original/);
	assert.match(picker, /New session/);
	assert.match(picker, /Fork session/);
	assert.equal(fixture.posts.length, 1);

	app.handleInput("\r");
	await settle();
	assert.deepEqual(fixture.posts.at(-1), { action: "start", noteId: "note-1", destination: "original", expectedVersion: "v1" });
	assert.match(app.render(100).join("\n"), /Pi/);
	app.dispose();
});

test("S sends current, unassigned notes in one message and never resends them", async (t) => {
	const anchor = { itemId: "i1", start: 0, end: 5, quote: "hello", sourceText: "hello" };
	const fixture = makeFixture({
		items: [{ id: "i1", kind: "user", label: "You", text: "hello" }],
		notes: [
			{ id: "first", status: "pending", anchor, text: "first note", version: "v1" },
			{ id: "second", status: "pending", anchor: null, text: "second note", version: "v2" },
			{ id: "stale", status: "pending", anchor: { ...anchor, sourceText: "other" }, text: "stale note", version: "v3" },
			{ id: "thread", status: "thread", anchor, text: "already routed", destination: "fork", turns: [] },
			{ id: "sent", status: "sent", anchor, text: "already sent" },
			{ id: "appended", status: "appended", anchor, text: "already in the editor" },
		],
	});
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();

	app.handleInput("S");
	await new Promise(setImmediate);
	assert.equal(fixture.posts.length, 1);
	const { requestId, ...batch } = fixture.posts[0];
	assert.match(requestId, /^[0-9a-f-]{36}$/i);
	assert.deepEqual(batch, { action: "send", noteIds: ["first", "second"], noteVersions: ["v1", "v2"], text: "" });
	assert.match(app.render(100).join("\n"), /Sent 2 notes to Original\. 1 stale note left pending\./);

	app.handleInput("\t");
	app.handleInput("\u001b[13;5u");
	assert.match(app.render(100).join("\n"), /No pending notes match the current transcript/);
	assert.equal(fixture.posts.length, 1);
});

test("the transcript places notes under their source lines and braces jump between them", async (t) => {
	const anchor = (itemId, quote, start = 0) => ({ itemId, start, end: start + quote.length, quote });
	const fixture = makeFixture({
		items: [
			{ id: "one", kind: "user", label: "You", text: "first line\nsecond line" },
			{ id: "two", kind: "assistant", label: "Assistant", text: "third line" },
		],
		notes: [
			{ id: "n1", status: "pending", anchor: anchor("one", "second line", 11), text: "first annotation", version: "v1" },
			{ id: "agent", status: "agent", anchor: anchor("two", "third line"), text: "Pi annotation" },
		],
	});
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();
	const screen = (width = 120) => app.render(width).map(stripVTControlCharacters).join("\n");
	assert.match(screen(), /^Messages\s+│/m);
	assert.doesNotMatch(screen(60), /^Messages\s+│/m);
	assert.match(screen(), /2 second line[^\n]*\n[^\n]*│ +[│▌] Pending  first annotation/);
	app.handleInput("}");
	assert.match(screen(), /›\s*2 second line[^\n]*\n[^\n]*▌[^\n]*first annotation/);
	app.handleInput("}");
	assert.match(screen(), /›\s*1 third line[^\n]*\n[^\n]*▌[^\n]*Pi annotation/);
	app.handleInput("{");
	app.handleInput("a");
	assert.doesNotMatch(screen(), /Pi annotation/);
	assert.match(screen(), /first annotation/);
	app.handleInput("E");
	assert.match(screen(), /Edit pending note/);
	app.handleInput("\x13");
	await new Promise(setImmediate);
	assert.equal(fixture.posts[0].noteId, "n1");
	assert.doesNotMatch(screen(), /Send this note to/);
});

test("Ctrl+Enter sends the same batch as S", async (t) => {
	const fixture = makeFixture({ items: [], notes: [{ id: "pending", status: "pending", anchor: null, text: "question", version: "v1" }] });
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();
	app.handleInput("\u001b[13;5u");
	await new Promise(setImmediate);
	assert.deepEqual(fixture.posts.map(({ action, noteIds }) => ({ action, noteIds })), [{ action: "send", noteIds: ["pending"] }]);
});

test("a compact terminal keeps the draft editor visible", async () => {
	const fixture = makeFixture({ items: [{ id: "i1", kind: "user", label: "You", text: "line to annotate" }] });
	fixture.tui.terminal.rows = 8;
	const app = appFor(fixture);
	await app.mount();
	app.handleInput("c");
	for (const character of "visible draft") app.handleInput(character);
	assert.match(app.render(50).join("\n"), /visible draft/);
	app.dispose();
});

test("message navigation and visual selection save the visible source range", async () => {
	const fixture = makeFixture({ items: [
		{ id: "i1", kind: "user", label: "You", text: "prompt\n\nlast line" },
		{ id: "i2", kind: "assistant", label: "Assistant", text: "first answer line\nsecond answer line" },
	] });
	const app = appFor(fixture);
	await app.mount();
	for (const key of [".", ",", "j", "c"]) app.handleInput(key);
	assert.match(app.render(100).join("\n"), /Select a non-empty transcript line/);
	for (const key of [".", "v", "j", "c"]) app.handleInput(key);
	for (const character of "range note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	assert.equal(fixture.posts[0].anchor.itemId, "i2");
	assert.equal(fixture.posts[0].anchor.quote, "first answer line\nsecond answer line");
	app.dispose();
});

test("reply has no destination picker and shows Pi activity", async () => {
	const anchor = { itemId: "i1", start: 0, end: 5, quote: "hello", sourceText: "hello" };
	const fixture = makeFixture({
		items: [{ id: "i1", kind: "user", label: "You", text: "hello" }],
		notes: [{ id: "thread-1", status: "thread", anchor, text: "question", turns: [], destination: "original" }],
	});
	const app = appFor(fixture);
	await app.mount();
	app.handleInput("R");
	assert.doesNotMatch(app.render(100).join("\n"), /Send this note to/);
	for (const character of "Still wondering") app.handleInput(character);
	app.handleInput("\x13");
	assert.equal(fixture.posts.length, 0);
	app.handleInput("\u001b[13;5u");
	await settle();

	assert.equal(fixture.posts.length, 1);
	assert.equal(fixture.posts[0].action, "reply");
	assert.equal(fixture.posts[0].noteId, "thread-1");
	assert.equal(fixture.posts[0].text, "Still wondering");
	assert.match(fixture.posts[0].requestId, /^[0-9a-f-]{36}$/);
	assert.match(stripVTControlCharacters(app.render(100).join("\n")), /▌ Pi  thinking/);
	app.handleInput("\t");
	const rendered = app.render(100).join("\n");
	assert.match(rendered, /destination: original/);
	assert.doesNotMatch(rendered, /Select the live Pi/);
	app.dispose();
});

test("notes navigation scrolls one rendered row or selects another thread at its start", async (t) => {
	const fixture = makeFixture({
		items: [
			{ id: "i1", kind: "user", label: "You", text: Array.from({ length: 30 }, (_, index) => `transcript ${index}`).join("\n") },
			{ id: "i2", kind: "assistant", label: "Assistant", text: "next message" },
		],
		notes: [
			{ id: "one", status: "thread", text: "First thread", turns: [{ id: "t1", text: "First thread", status: "completed", reply: "First answer\n".repeat(20) }] },
			{ id: "two", status: "thread", text: "Second thread", destination: "new", turns: [
				{ id: "t2", text: "Second thread", status: "completed", reply: "A long answer\n".repeat(20) },
				{ id: "t3", text: "Question after the long answer", status: "completed", reply: "Answer to the follow-up" },
			] },
		],
	});
	fixture.tui.terminal.rows = 16;
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();
	const body = () => app.render(100).slice(2, -2).map(stripVTControlCharacters);
	const transcript = body();
	const notes = (...keys) => {
		for (const key of keys) app.handleInput(key);
		return body();
	};
	const first = notes("\t");
	assert.match(first[0], /▌ Your note .* one$/);
	assert.match(first[1], /First thread/);
	const down = notes("j");
	assert.match(down[0], /First thread/, "j should show the next rendered row of the first thread");
	assert.deepEqual(down.slice(0, -1), first.slice(1));
	const arrowDown = notes("\x1b[B");
	assert.deepEqual(arrowDown.slice(0, -1), down.slice(1));
	assert.deepEqual(notes("k"), down);
	assert.deepEqual(notes("\x1b[A"), first);
	assert.deepEqual(notes("k"), first);
	const topReversal = notes("k", "j");

	const second = notes("j", ".");
	assert.match(second[0], /▌ Your note .* two$/);
	assert.match(second[1], /Second thread/);
	for (const key of ["d", "\x04"]) assert.deepEqual(notes(key), second);
	const page = notes("\x1b[6~");
	assert.equal(page[0], second.at(-1));
	assert.match(page[0], /A long answer/);
	assert.doesNotMatch(page.join("\n"), /Second thread/);
	assert.deepEqual(notes("\x1b[5~"), second);
	assert.doesNotMatch(second.join("\n"), /Answer to the follow-up/);
	let end;
	for (let row = 0; row < 30; row++) end = notes("j");
	assert.match(end.join("\n"), /Question after the long answer/);
	assert.match(end.join("\n"), /Answer to the follow-up/);
	assert.deepEqual(notes("\x1b[B"), end);
	const beforeEnd = notes("k");
	assert.deepEqual(beforeEnd.slice(1), end.slice(0, -1));
	assert.deepEqual(notes("j"), end);
	const bottomReversal = notes("j", "k");
	assert.deepEqual({ top: topReversal, bottom: bottomReversal }, { top: down, bottom: beforeEnd });
	assert.deepEqual(notes("j", ","), first);
	assert.deepEqual(notes("."), second);
	app.handleInput("\t");
	assert.deepEqual(body(), transcript);
});

test("narrow and wide renders fit, keep Chinese text, and strip terminal controls", async () => {
	const fixture = makeFixture({
		items: [
			{ id: "i1", kind: "user", label: "You", text: "第一行很長的中文內容需要換行\n\u001b]0;owned\u0007safe\u0007" },
			{ id: "i2", kind: "assistant", label: "Assistant", text: "回覆內容" },
		],
		notes: [
			{
				id: "n1",
				status: "thread",
				anchor: { itemId: "i1", start: 0, end: 3, quote: "第一行", sourceText: "第一行" },
				text: "備註",
				destination: "fork",
				turns: [
					{ id: "t1", text: "問題", status: "completed", reply: "答案" },
					{ id: "t2", text: "再問", status: "failed", error: "失敗原因" },
				],
			},
		],
	});
	const app = appFor(fixture);
	await app.mount();
	for (const [width, rows] of [
		[40, 16],
		[120, 30],
	]) {
		fixture.tui.terminal.rows = rows;
		const lines = app.render(width);
		assert.equal(lines.length, rows);
		for (const line of lines) assert.ok(visibleWidth(line) <= width, `width ${visibleWidth(line)} > ${width}`);
	}
	const narrow = app.render(40).join("\n");
	assert.match(narrow, /第一行/);
	assert.match(narrow, /備註/);
	assert.doesNotMatch(narrow, /\u0007|\u001b\]0;owned/);
	app.dispose();
});

test("a stale poll cannot backdate the saved note list", async () => {
	const items = [{ id: "i1", kind: "user", label: "You", text: "hello" }];
	const fixture = makeFixture({ items });
	let reviews = 0;
	let releaseHeld;
	let oldReviewRequested = false;
	const laterReviews = Promise.withResolvers();
	const held = new Promise((resolve) => {
		releaseHeld = resolve;
	});
	fixture.fetchImpl = async (url, init = {}) => {
		if (url.endsWith("/api/snapshot")) {
			return { ok: true, status: 200, json: async () => ({ sessionId: "session-12345678", version: 1, items }) };
		}
		if ((init.method ?? "GET") === "GET") {
			reviews += 1;
			if (reviews === 2) {
				oldReviewRequested = true;
				await held;
				return { ok: true, status: 200, json: async () => ({ notes: [] }) };
			}
			if (reviews > 2) await laterReviews.promise;
			return { ok: true, status: 200, json: async () => ({ notes: fixture.state.notes }) };
		}
		const action = JSON.parse(init.body);
		fixture.state.notes = [{ id: "note-1", status: "pending", anchor: action.anchor, text: action.text }];
		return { ok: true, status: 200, json: async () => ({ notes: fixture.state.notes, noteId: "note-1" }) };
	};
	const app = appFor(fixture, { pollMs: 5 });
	await app.mount();
	await settle();
	assert.equal(oldReviewRequested, true);

	app.handleInput("c");
	for (const character of "kept note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	releaseHeld();
	await settle();

	const rendered = app.render(100).join("\n");
	assert.match(stripVTControlCharacters(rendered), /Pending  /);
	assert.match(rendered, /Note saved\. Nothing was sent/);
	assert.doesNotMatch(rendered, /No notes yet/);
	app.dispose();
	laterReviews.resolve();
});

test("keys during a pending mutation cannot reroute or cancel it", async () => {
	const items = [{ id: "i1", kind: "user", label: "You", text: "hello" }];
	const fixture = makeFixture({ items });
	let releaseSave;
	const save = new Promise((resolve) => {
		releaseSave = resolve;
	});
	fixture.fetchImpl = async (url, init = {}) => {
		if (url.endsWith("/api/snapshot")) {
			return { ok: true, status: 200, json: async () => ({ sessionId: "session-12345678", version: 1, items }) };
		}
		if ((init.method ?? "GET") === "GET") {
			return { ok: true, status: 200, json: async () => ({ notes: [] }) };
		}
		await save;
		const action = JSON.parse(init.body);
		return {
			ok: true,
			status: 200,
			json: async () => ({ notes: [{ id: "note-1", status: "pending", anchor: action.anchor, text: action.text }], noteId: "note-1" }),
		};
	};
	const app = appFor(fixture);
	await app.mount();
	app.handleInput("c");
	for (const character of "held note") app.handleInput(character);
	app.handleInput("\r");

	const busy = app.render(100).join("\n");
	assert.match(busy, /Sending save/);
	app.handleInput("R");
	app.handleInput("\x1b");
	const ignored = app.render(100).join("\n");
	assert.match(ignored, /Sending save/);
	assert.match(ignored, /Ctrl\+S save note · Esc cancel/);
	assert.doesNotMatch(ignored, /Searching for another Pi/);
	assert.match(ignored, /main · session/);

	releaseSave();
	await settle();
	const done = app.render(100).join("\n");
	assert.match(done, /Note saved\. Nothing was sent/);
	assert.match(done, /main · session/);
	app.dispose();
});

test("first j or k keeps a single-line anchor and visual mode is explicit", async () => {
	const fixture = makeFixture({ items: [{ id: "i1", kind: "user", label: "You", text: "one\ntwo\nthree" }] });
	const app = appFor(fixture);
	await app.mount();
	app.handleInput("j");
	app.handleInput("c");
	for (const character of "line note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	assert.equal(fixture.posts[0].anchor.quote, "two");
	assert.doesNotMatch(app.render(100).join("\n"), /Visual line selection/);
	app.dispose();
});

test("d and u half-page the transcript viewport without moving the selected raw line", async (t) => {
	const text = Array.from({ length: 60 }, (_, index) => `line ${index}`).join("\n");
	const fixture = makeFixture({ items: [{ id: "i1", kind: "user", label: "You", text }] });
	fixture.tui.terminal.rows = 16;
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();

	const topLine = () => app.render(100).map(stripVTControlCharacters).find((line) => /line \d+/.test(line));
	assert.match(app.render(100).map(stripVTControlCharacters).join("\n"), /^›\s*1 line 0/m);
	app.handleInput("d");
	assert.match(topLine(), /^  6 line 5\b/);
	app.handleInput("\x04");
	assert.match(topLine(), /^ 12 line 11\b/);
	const paged = app.render(100).join("\n");
	app.handleInput("\x1b[5~");
	assert.match(topLine(), /^› 1 line 0\b/);
	app.handleInput("\x1b[6~");
	assert.equal(app.render(100).join("\n"), paged);
	app.handleInput("\x15");
	assert.match(topLine(), /^  6 line 5\b/);
	app.handleInput("d");
	app.handleInput("u");
	assert.match(topLine(), /^  6 line 5\b/);
	for (let index = 0; index < 20; index++) app.handleInput("d");
	assert.match(app.render(100).map(stripVTControlCharacters).join("\n"), /line 59/);
	for (let index = 0; index < 20; index++) app.handleInput("u");
	assert.match(topLine(), /^› 1 line 0\b/);

	fixture.tui.terminal.rows = 8;
	app.render(50);
	app.handleInput("d");
	const tiny = app.render(50).map(stripVTControlCharacters).join("\n");
	assert.match(tiny, /^  2 line 1$/m);
	assert.doesNotMatch(tiny, /▸ You/);

	fixture.tui.terminal.rows = 16;
	app.render(100);
	app.handleInput("d");
	assert.doesNotMatch(app.render(100).map(stripVTControlCharacters).join("\n"), /\bline 0\b/);
	app.handleInput("c");
	for (const character of "half page note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	assert.deepEqual(fixture.posts[0].anchor, { itemId: "i1", start: 0, end: "line 0".length, quote: "line 0", sourceText: "line 0" });
});

test("j and k reveal short lines by scrolling only as far as needed", async (t) => {
	const text = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n");
	const fixture = makeFixture({ items: [{ id: "i1", kind: "user", label: "You", text }] });
	fixture.tui.terminal.rows = 16;
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();

	const screen = () => app.render(100).map(stripVTControlCharacters);
	assert.match(screen()[2], /^▸ You/);
	for (let step = 0; step < 11; step++) {
		app.handleInput("j");
		screen();
	}
	assert.match(screen()[2], /^  1 line 1\b/);
	assert.match(screen()[13], /^›12 line 12\b/);
	app.handleInput("j");
	assert.match(screen()[2], /^  2 line 2\b/);
	assert.match(screen()[13], /^›13 line 13\b/);
	app.handleInput("k");
	assert.match(screen()[2], /^  2 line 2\b/);
	assert.match(screen()[12], /^›12 line 12\b/);
	for (let step = 0; step < 10; step++) app.handleInput("k");
	assert.match(screen()[2], /^› 2 line 2\b/);
	app.handleInput("k");
	assert.match(screen()[2], /^› 1 line 1\b/);
});

test("layout changes keep a visible transcript selection on screen", async (t) => {
	const items = [{ id: "i1", kind: "user", label: "You", text: `${"x".repeat(360)}\nselected line` }];
	const fixture = makeFixture({ items });
	fixture.tui.terminal.rows = 24;
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();

	const screen = (width) => stripVTControlCharacters(app.render(width).join("\n"));
	app.render(100);
	app.handleInput("j");
	assert.match(screen(100), /^› 2 selected line\b/m);
	assert.match(screen(40), /^› 2 selected line$/m);
	fixture.tui.terminal.rows = 16;
	assert.match(screen(40), /^› 2 selected line$/m);

	items[0] = { ...items[0], text: `${"x".repeat(600)}\nupdated selected line` };
	app.handleInput("\x12");
	await settle();
	assert.match(screen(40), /^› 2 updated selected line$/m);
});

test("half-page scrolling reaches the tail of one wrapped line and keeps its UTF-16 anchor", async (t) => {
	const prefix = `🙂${"p".repeat(80)}\n`;
	const long = `開頭🙂${"字".repeat(400)}結尾`;
	const fixture = makeFixture({ items: [{ id: "i1", kind: "user", label: "You", text: `${prefix}${long}\nnext line` }] });
	fixture.tui.terminal.rows = 20;
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();

	app.render(40);
	app.handleInput("j");
	let rendered = app.render(40).map(stripVTControlCharacters);
	assert.match(rendered.join("\n"), /^›\s*2 開頭🙂/m);
	assert.doesNotMatch(rendered.join("\n"), /結尾/);
	for (let page = 0; page < 30 && !rendered.join("\n").includes("結尾"); page++) {
		app.handleInput("d");
		rendered = app.render(40).map(stripVTControlCharacters);
	}
	assert.match(rendered.join("\n"), /結尾/);
	assert.doesNotMatch(rendered.filter((line) => /[字開結]/.test(line)).join("\n"), /…/);
	assert.ok(rendered.every((line) => visibleWidth(line) <= 40));

	app.handleInput("j");
	const next = app.render(40).map(stripVTControlCharacters);
	assert.match(next.join("\n"), /^› 3 next line$/m);
	assert.match(next.join("\n"), /結尾/);
	app.handleInput("k");
	const tail = app.render(40);
	assert.equal(stripVTControlCharacters(tail[2]), next[2]);
	assert.match(tail.join("\n"), /\x1b\[7m[^\n]*結尾/);

	app.handleInput("v");
	app.handleInput("c");
	for (const character of "tail note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	assert.deepEqual(fixture.posts[0].anchor, { itemId: "i1", start: prefix.length, end: prefix.length + long.length, quote: long, sourceText: long });
});

test("width changes keep the reading position in the top wrapped line", async (t) => {
	const text = Array.from({ length: 300 }, (_, index) => `mark${String(index).padStart(3, "0")} 中文\t👩🏽‍💻 **樣式**`).join(" ");
	const fixture = makeFixture({ items: [{ id: "i1", kind: "user", label: "You", text: `selected above\n${text}` }] });
	fixture.tui.terminal.rows = 12;
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();

	const top = (width) => stripVTControlCharacters(app.render(width)[2]);
	top(80);
	for (let page = 0; page < 8; page++) app.handleInput("d");
	const marker = top(80).trimStart().match(/^mark\d{3}/)[0];
	for (const width of [45, 37, 40]) assert.match(top(width), new RegExp(`\\b${marker}\\b`), `expected ${marker} at width ${width}`);

	app.handleInput("d");
	const next = top(40).trimStart().match(/^mark\d{3}/)[0];
	assert.notEqual(next, marker);
	assert.match(top(80), new RegExp(`\\b${next}\\b`));
});

test("notes focus keeps d for deleting a pending note", async (t) => {
	const anchor = { itemId: "i1", start: 0, end: 5, quote: "hello", sourceText: "hello" };
	const fixture = makeFixture({
		items: [
			{ id: "i1", kind: "user", label: "You", text: "hello\nsecond line" },
			{ id: "i2", kind: "assistant", label: "Assistant", text: "next message" },
		],
		notes: [{ id: "note-1", status: "pending", anchor, text: "pending note", version: "v1" }],
	});
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();
	app.handleInput("\t");
	assert.match(app.render(100).join("\n"), /pending note/);
	app.handleInput("d");
	await settle();
	assert.deepEqual(fixture.posts[0], { action: "delete", noteId: "note-1", expectedVersion: "v1" });
	const rendered = app.render(100).join("\n");
	assert.match(rendered, /Pending note deleted/);
	assert.match(rendered, /No notes yet/);
	for (const key of ["j", "k", "\x1b[B", "\x1b[A", ".", ",", "\x1b[6~", "\x1b[5~"]) {
		app.handleInput(key);
		assert.equal(app.render(100).join("\n"), rendered, `${JSON.stringify(key)} should do nothing with no notes`);
	}
});

test("editing a legacy note without an anchor keeps it null", async () => {
	const fixture = makeFixture({
		items: [{ id: "i1", kind: "user", label: "You", text: "hello" }],
		notes: [{ id: "legacy-1", status: "pending", anchor: null, text: "legacy text" }],
	});
	const app = appFor(fixture);
	await app.mount();
	app.handleInput("\t");
	app.handleInput("e");
	app.handleInput("\r");
	await settle();
	assert.equal(fixture.posts[0].action, "save");
	assert.equal(fixture.posts[0].anchor, null);
	app.dispose();
});

test("header strips terminal controls from the working directory", async () => {
	const fixture = makeFixture({ items: [{ id: "i1", kind: "user", label: "You", text: "hello" }] });
	const app = appFor(fixture);
	await app.mount();
	app.cwd = "project\u001b]0;owned\u0007";
	const rendered = app.render(100).join("\n");
	assert.match(rendered, /project/);
	assert.doesNotMatch(rendered, /\u0007|\u001b\]0;owned/);
	app.dispose();
});

test("transcript rows wrap ANSI and wide text without truncating the tail", async (t) => {
	const ascii = `ASCII-START **${"b".repeat(80)}** ${"x".repeat(40)} ASCII-TAIL`;
	const cjk = `中文開始${"很長的中文內容".repeat(6)}中文結尾`;
	const fixture = makeFixture({ items: [{ id: "i1", kind: "user", label: "You", text: `${ascii}\n${cjk}` }] });
	fixture.tui.terminal.rows = 30;
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();

	const lines = app.render(40);
	const plain = lines.map(stripVTControlCharacters);
	const first = plain.findIndex((line) => line.startsWith("› 1 "));
	const second = plain.findIndex((line) => line.startsWith("  2 "));
	const cjkEnd = plain.findIndex((line) => line.includes("中文結尾"));
	assert.ok(first >= 0 && second > first + 1 && cjkEnd > second);
	for (const [start, end, expected] of [[first, second, ascii], [second, cjkEnd + 1, cjk]]) {
		const fragments = plain.slice(start, end);
		assert.ok(fragments.slice(1).every((line) => line.startsWith("    ")));
		let remaining = expected;
		for (const [index, line] of fragments.entries()) {
			const fragment = line.slice(4);
			if (index > 0 && !remaining.startsWith(fragment)) remaining = remaining.trimStart();
			assert.ok(remaining.startsWith(fragment), `Expected ${JSON.stringify(fragment)} at the start of ${JSON.stringify(remaining)}`);
			remaining = remaining.slice(fragment.length);
		}
		assert.equal(remaining, "");
	}
	for (let index = first; index < second; index++) {
		const run = plain[index].match(/b+/)?.[0];
		if (run) assert.match(lines[index], new RegExp(`\\x1b\\[7m(?:(?!\\x1b\\[0m).)*\\x1b\\[1m${run}(?!b)`));
	}
	const closing = plain.findIndex((line) => line.endsWith("**"));
	assert.match(lines[closing], /\x1b\[7m(?:(?!\x1b\[0m).)*\*\*(?:\x1b\[[\d;]*m)*$/);
	assert.match(lines[second - 1], /\x1b\[7m(?:(?!\x1b\[0m).)*ASCII-TAIL/);
	assert.ok(lines.every((line) => visibleWidth(line) <= 40));

	const before = lines.join("\n");
	app.handleInput("o");
	assert.equal(app.render(40).join("\n"), before);
	app.handleInput("v");
	app.handleInput("j");
	assert.match(app.render(40)[second - 1], /\x1b\[4;33m(?:(?!\x1b\[0m).)*ASCII-TAIL/);
	app.handleInput("?");
	const help = app.render(40).join("\n");
	assert.match(help, /half-page/);
	assert.doesNotMatch(help, /full selected line/);
});

test("visual range underlines wrapped Markdown heading text without changing its color", async (t) => {
	const heading = `# ${"heading ".repeat(8)}HEADING-TAIL`;
	const fixture = makeFixture({ items: [{ id: "i1", kind: "user", label: "You", text: `${heading}\nnext line` }] });
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();

	app.render(40);
	app.handleInput("v");
	app.handleInput("j");
	const continuation = app.render(40).find((line) => line.includes("HEADING-TAIL"));
	assert.match(stripVTControlCharacters(continuation), /^ {4}\S/);
	assert.match(continuation, /\x1b\[4;33m(?:(?!\x1b\[0m).)*\x1b\[1;36m[^\x1b]*HEADING-TAIL/);
});

test("an unchanged poll keeps the manually scrolled viewport", async () => {
	const items = [{ id: "i1", kind: "user", label: "You", text: Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n") }];
	const fixture = makeFixture({ items });
	const app = appFor(fixture, { pollMs: 5 });
	await app.mount();
	const initial = app.render(100).join("\n");
	app.handleInput("d");
	app.handleInput("d");
	const before = app.render(100).join("\n");
	assert.notEqual(before, initial);
	await settle();
	const after = app.render(100).join("\n");
	assert.equal(after, before);
	app.dispose();
});

test("a dropped poll keeps the draft and Ctrl+R reconnects before saving", async () => {
	const items = [{ id: "i1", kind: "user", label: "You", text: "hello" }];
	const fixture = makeFixture({ items });
	const baseFetch = fixture.fetchImpl;
	let failing = false;
	fixture.fetchImpl = async (url, init) => {
		if (failing && url.endsWith("/api/snapshot")) throw new Error("Pi went away");
		return baseFetch(url, init);
	};
	const app = appFor(fixture, { pollMs: 5 });
	await app.mount();
	app.handleInput("c");
	for (const character of "kept draft") app.handleInput(character);
	failing = true;
	await settle();
	await settle();

	const dropped = app.render(100).join("\n");
	assert.match(dropped, /kept draft/);
	assert.match(dropped, /Ctrl\+R/);
	app.handleInput("\r");
	await settle();
	assert.equal(fixture.posts.length, 0);
	assert.match(app.render(100).join("\n"), /Disconnected/);

	failing = false;
	app.handleInput("\u0012");
	await settle();
	app.handleInput("\r");
	await settle();
	assert.equal(fixture.posts.length, 1);
	assert.equal(fixture.posts[0].text, "kept draft");
	app.dispose();
});

test("tool results start collapsed, Enter toggles the summary, and collapsed content cannot be annotated", async () => {
	const fixture = makeFixture({
		items: [
			{ id: "i1", kind: "user", label: "You", text: "before" },
			{ id: "i2", kind: "tool", label: "Tool bash · 2 lines", text: "# first tool line\nsecond tool line" },
			{ id: "i3", kind: "assistant", label: "Assistant", text: "after" },
		],
	});
	const app = appFor(fixture);
	await app.mount();
	assert.match(app.render(100).join("\n"), /Tool bash · 2 lines/);
	assert.doesNotMatch(app.render(100).join("\n"), /first tool line|second tool line/);

	app.handleInput("j");
	app.handleInput("c");
	assert.match(app.render(100).join("\n"), /Expand this tool result before annotating it/);

	app.handleInput("\t");
	app.handleInput("\r");
	assert.doesNotMatch(app.render(100).join("\n"), /first tool line/);
	app.handleInput("\t");
	app.handleInput("\r");
	const expanded = app.render(100).join("\n");
	assert.match(expanded, /first tool line/);
	assert.match(expanded, /second tool line/);
	assert.doesNotMatch(expanded, /\u001b\[1;36m# first tool line/);
	app.handleInput("\r");
	assert.doesNotMatch(app.render(100).join("\n"), /first tool line/);

	app.handleInput("j");
	app.handleInput("k");
	app.handleInput("\r");
	app.handleInput("c");
	for (const character of "raw note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	assert.equal(fixture.posts[0].anchor.itemId, "i2");
	assert.equal(fixture.posts[0].anchor.quote, "# first tool line");
	app.dispose();
});

test("a tool-only transcript keeps its collapsed selection and line count visible", async (t) => {
	const label = `Tool read ${"漢".repeat(50)} raw-file.txt · 1 line`;
	const fixture = makeFixture({ items: [{ id: "i1", kind: "tool", label, text: "tool output" }] });
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();

	app.handleInput("j");
	app.handleInput("k");
	for (const width of [20, 40, 100]) {
		const rendered = app.render(width).map(stripVTControlCharacters);
		assert.match(rendered.find((line) => line.startsWith("▸ ▸ ")) ?? "", /… · 1 line/);
		assert.ok(rendered.every((line) => visibleWidth(line) <= width));
	}
});

test("comma and period skip collapsed tools but land on expanded ones", async () => {
	const items = [
		{ id: "i1", kind: "user", label: "You", text: "before" },
		{ id: "i2", kind: "tool", label: "Tool bash · 1 line", text: "tool raw" },
		{ id: "i3", kind: "tool", label: "Tool read · 1 line", text: "read raw" },
		{ id: "i4", kind: "assistant", label: "Assistant", text: "after" },
	];
	const forward = makeFixture({ items });
	const app = appFor(forward);
	await app.mount();
	app.handleInput(".");
	app.handleInput("c");
	for (const character of "forward note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	assert.equal(forward.posts[0].anchor.itemId, "i4");
	app.dispose();

	const backward = makeFixture({ items });
	const back = appFor(backward);
	await back.mount();
	back.handleInput(".");
	back.handleInput(",");
	back.handleInput("c");
	for (const character of "backward note") back.handleInput(character);
	back.handleInput("\r");
	await settle();
	assert.equal(backward.posts[0].anchor.itemId, "i1");
	back.dispose();

	const expanded = makeFixture({ items });
	const toolApp = appFor(expanded);
	await toolApp.mount();
	toolApp.handleInput("j");
	toolApp.handleInput("\r");
	toolApp.handleInput("g");
	toolApp.handleInput(".");
	toolApp.handleInput("c");
	for (const character of "tool note") toolApp.handleInput(character);
	toolApp.handleInput("\r");
	await settle();
	assert.equal(expanded.posts[0].anchor.itemId, "i2");
	assert.equal(expanded.posts[0].anchor.quote, "tool raw");
	toolApp.dispose();
});

test("literal Markdown syntax stays visible with styles while anchors keep the raw source", async () => {
	const source = [
		"# Heading",
		"**bold** `code` *italic*",
		"__strong__ (_emphasis_) some_variable_name.txt prefix__suffix__",
		"````js",
		"```",
		"~~~",
		"```` not a closer",
		"# still code",
		"`````  ",
		"~~~text",
		"*tilde code*",
		"~~~",
		"# After fences",
	].join("\n");
	const fixture = makeFixture({
		items: [
			{ id: "i1", kind: "user", label: "You", text: source },
			{ id: "i2", kind: "assistant", label: "Assistant", text: "## Answer with **weight**" },
		],
		notes: [
			{
				id: "n1",
				status: "thread",
				anchor: { itemId: "i1", start: 0, end: 9, quote: "# Heading", sourceText: "# Heading" },
				text: "**note** `n`",
				turns: [{ id: "t1", text: "question", status: "completed", reply: "# reply" }],
			},
		],
	});
	fixture.tui.terminal.rows = 30;
	const app = appFor(fixture);
	await app.mount();
	const rendered = app.render(120).join("\n");
	assert.match(rendered, /\u001b\[1;36m# Heading/);
	assert.match(rendered, /\u001b\[1;36m## Answer/);
	assert.match(rendered, /\*\*\u001b\[1mbold/);
	assert.match(rendered, /`\u001b\[36mcode/);
	assert.match(rendered, /\*\u001b\[3mitalic/);
	assert.match(rendered, /__\u001b\[1mstrong\u001b\[0m__/);
	assert.match(rendered, /_\u001b\[3memphasis\u001b\[0m_/);
	assert.match(rendered, /some_variable_name\.txt prefix__suffix__/);
	assert.match(rendered, /\u001b\[2m# still code/);
	assert.match(rendered, /\u001b\[2m\*tilde code\*/);
	assert.match(rendered, /\u001b\[1;36m# After fences/);
	assert.match(rendered, /\*\*\u001b\[1mnote/);
	assert.match(rendered, /\u001b\[1;36m# reply/);
	const plain = stripVTControlCharacters(rendered);
	assert.match(plain, /# Heading/);
	assert.match(plain, /\*\*bold\*\* `code` \*italic\*/);
	assert.match(plain, /````js/);
	assert.match(plain, /~~~text/);
	assert.match(plain, /```` not a closer/);
	assert.match(plain, /## Answer with \*\*weight\*\*/);

	app.handleInput("g");
	app.handleInput("c");
	for (const character of "style note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	assert.equal(fixture.posts[0].anchor.quote, "# Heading");
	assert.equal(fixture.posts[0].anchor.sourceText, "# Heading");
	app.dispose();
});

test("sanitizing a transcript row does not move the next raw LF anchor", async (t) => {
	const first = "one\r\u001b[31mtwo\u001b[0m";
	const second = "__three__";
	const fixture = makeFixture({ items: [{ id: "i1", kind: "user", label: "You", text: `${first}\n${second}` }] });
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();
	app.handleInput("j");

	const rendered = app.render(100);
	assert.ok(rendered.some((line) => /1 one two/.test(stripVTControlCharacters(line))));
	assert.ok(rendered.some((line) => /›\s*2 __three__/.test(stripVTControlCharacters(line))));
	assert.doesNotMatch(rendered.join(""), /\u001b\[31mtwo|\r|\n/);

	app.handleInput("c");
	for (const character of "aligned note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	assert.deepEqual(fixture.posts[0].anchor, {
		itemId: "i1",
		start: first.length + 1,
		end: first.length + 1 + second.length,
		quote: second,
		sourceText: second,
	});
});

test("a changed snapshot refreshes styled rows and their raw anchors", async (t) => {
	const items = [
		{ id: "i1", kind: "user", label: "You", text: "# STALE" },
		{ id: "t1", kind: "tool", label: "Tool read · 1 line", text: "hidden output" },
	];
	const fixture = makeFixture({ items });
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();
	assert.match(app.render(100).join("\n"), /# STALE/);

	const prefix = "# Updated\n";
	const quote = "**changed**";
	items[0] = { ...items[0], text: prefix + quote };
	items.push({ id: "i2", kind: "assistant", label: "Assistant", text: "APPENDED ANSWER" });
	app.handleInput("\x12");
	await settle();
	const refreshed = app.render(100).join("\n");
	assert.doesNotMatch(refreshed, /# STALE/);
	assert.match(refreshed, /\x1b\[1mchanged/);
	app.handleInput(".");
	assert.match(app.render(100).join("\n"), /›[^\n]*APPENDED ANSWER/);
	for (const key of [",", "j", "c"]) app.handleInput(key);
	for (const character of "updated line note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	assert.deepEqual(fixture.posts[0].anchor, { itemId: "i1", start: prefix.length, end: prefix.length + quote.length, quote, sourceText: quote });
});

test("polling and resizing keep a manually scrolled viewport and the collapsed tool selection", async (t) => {
	const items = [
		{ id: "i1", kind: "user", label: "You", text: "x".repeat(120) },
		{ id: "i2", kind: "tool", label: "Tool bash · 1 line", text: "tool raw" },
		{ id: "i3", kind: "assistant", label: "Assistant", text: ["after", ...Array.from({ length: 30 }, (_, index) => `more ${index}`)].join("\n") },
	];
	const fixture = makeFixture({ items });
	fixture.tui.terminal.rows = 12;
	const baseFetch = fixture.fetchImpl;
	let selected = false;
	let snapshotRead = false;
	fixture.fetchImpl = async (url, init) => {
		const response = await baseFetch(url, init);
		if (!selected || !url.endsWith("/api/snapshot")) return response;
		return {
			...response,
			json: async () => {
				const snapshot = await response.json();
				snapshotRead = true;
				return snapshot;
			},
		};
	};
	const app = appFor(fixture, { pollMs: 5 });
	t.after(() => app.dispose());
	await app.mount();
	app.render(100);
	app.handleInput("j");
	app.handleInput("d");
	const body = () => app.render(100).slice(2, -2).join("\n");
	const scrolled = body();
	assert.match(stripVTControlCharacters(scrolled), /^  Assistant\b/);
	assert.doesNotMatch(stripVTControlCharacters(scrolled), /^▸ ▸ Tool bash/m);
	selected = true;
	const renderedPoll = Promise.withResolvers();
	const deadline = setTimeout(() => renderedPoll.reject(new Error("No snapshot poll rendered after selecting the tool")), 1000);
	t.after(() => clearTimeout(deadline));
	fixture.tui.requestRender = () => {
		if (snapshotRead) renderedPoll.resolve();
	};
	await renderedPoll.promise;
	assert.equal(body(), scrolled);
	items.push({ id: "i4", kind: "user", label: "You", text: "new prompt" });
	app.handleInput("\x12");
	await settle();
	assert.equal(body(), scrolled);
	items[0] = { ...items[0], text: "x".repeat(230) };
	app.handleInput("\x12");
	await settle();
	assert.equal(body(), scrolled);
	const assertTop = () => {
		const screen = app.render(40).map(stripVTControlCharacters);
		assert.doesNotMatch(screen.join("\n"), /^▸ ▸ Tool bash/m);
		assert.equal(screen[2], "  Assistant");
		assert.match(screen[3], /^  1 after$/);
	};
	assertTop();
	fixture.tui.terminal.rows = 14;
	assertTop();
	fixture.tui.terminal.rows = 12;
	assert.equal(body(), scrolled);
	app.handleInput("u");
	assert.match(app.render(100).map(stripVTControlCharacters).join("\n"), /^▸ ▸ Tool bash · 1 line/m);
	app.handleInput("j");
	app.handleInput("c");
	for (const character of "poll note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	assert.equal(fixture.posts[0].anchor.itemId, "i3");
	assert.equal(fixture.posts[0].anchor.quote, "after");
	app.handleInput("G");
	assert.match(app.render(100).join("\n"), /›[^\n]*new prompt/);
});
