import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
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
	assert.match(app.render(100).join("\n"), /Your note · pending/);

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
	app.handleInput("\t");
	app.handleInput("r");
	assert.doesNotMatch(app.render(100).join("\n"), /Send this note to/);
	for (const character of "follow up") app.handleInput(character);
	app.handleInput("\r");
	await settle();

	assert.equal(fixture.posts.length, 1);
	assert.equal(fixture.posts[0].action, "reply");
	assert.match(fixture.posts[0].requestId, /^[0-9a-f-]{36}$/);
	const rendered = app.render(100).join("\n");
	assert.match(rendered, /Pi · thinking/);
	assert.match(rendered, /destination: original/);
	assert.doesNotMatch(rendered, /Select the live Pi/);
	app.dispose();
});

test("selecting a thread brings its card into view and scrolls through its exchange", async () => {
	const fixture = makeFixture({
		items: [{ id: "i1", kind: "user", label: "You", text: "hello" }],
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
	await app.mount();
	app.handleInput("\t");
	app.handleInput("j");
	assert.match(app.render(100).join("\n"), /Second thread/);
	for (let page = 0; page < 10; page++) {
		app.handleInput("\x1b[6~");
		app.render(100);
	}
	const end = app.render(100).join("\n");
	assert.match(end, /Question after the long answer/);
	assert.match(end, /Answer to the follow-up/);
	app.dispose();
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
				anchor: { itemId: "i1", start: 0, end: 5, quote: "第一行", sourceText: "第一行" },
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
	assert.match(narrow, /Your note/);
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
	assert.match(rendered, /Your note · pending/);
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
	assert.match(ignored, /Your note · Enter saves/);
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

test("o opens the full long transcript line and Esc returns to the transcript", async () => {
	const tail = "TAIL-MARK";
	const long = `${"segment ".repeat(40)}${tail}`;
	const fixture = makeFixture({ items: [{ id: "i1", kind: "user", label: "You", text: `short\n${long}` }] });
	const app = appFor(fixture);
	await app.mount();
	app.handleInput("j");
	app.handleInput("o");
	assert.match(app.render(40).join("\n"), /TAIL-MARK/);
	app.handleInput("\x1b");
	const back = app.render(40).join("\n");
	assert.doesNotMatch(back, /· full line/);
	assert.match(back, /segment/);
	app.dispose();
});

test("an unchanged poll keeps the manual page viewport", async () => {
	const items = [{ id: "i1", kind: "user", label: "You", text: Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n") }];
	const fixture = makeFixture({ items });
	const app = appFor(fixture, { pollMs: 5 });
	await app.mount();
	app.handleInput("\x1b[6~");
	app.handleInput("\x1b[6~");
	const before = app.render(100).join("\n");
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

test("a long tool label keeps its line count visible without shortening the full-line title", async (t) => {
	const label = `Tool read ${"漢".repeat(30)} raw-file.txt · 1 line`;
	const fixture = makeFixture({ items: [{ id: "i1", kind: "tool", label, text: "tool output" }] });
	const app = appFor(fixture);
	t.after(() => app.dispose());
	await app.mount();

	for (const width of [20, 40, 100]) {
		const rendered = app.render(width).map(stripVTControlCharacters);
		assert.match(rendered.find((line) => line.startsWith("▸ ▸ ")) ?? "", /… · 1 line/);
		assert.ok(rendered.every((line) => visibleWidth(line) <= width));
	}

	app.handleInput("\r");
	app.handleInput("o");
	assert.ok(app.render(120).map(stripVTControlCharacters).includes(`${label} · line 1 · full line`));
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

test("an idle poll keeps a collapsed tool summary selected", async (t) => {
	const items = [
		{ id: "i1", kind: "user", label: "You", text: "before" },
		{ id: "i2", kind: "tool", label: "Tool bash · 1 line", text: "tool raw" },
		{ id: "i3", kind: "assistant", label: "Assistant", text: "after" },
	];
	const fixture = makeFixture({ items });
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
	app.handleInput("j");
	selected = true;
	const renderedPoll = Promise.withResolvers();
	const deadline = setTimeout(() => renderedPoll.reject(new Error("No snapshot poll rendered after selecting the tool")), 1000);
	t.after(() => clearTimeout(deadline));
	fixture.tui.requestRender = () => {
		if (snapshotRead) renderedPoll.resolve();
	};
	await renderedPoll.promise;
	assert.match(app.render(100).map(stripVTControlCharacters).join("\n"), /^▸ ▸ Tool bash · 1 line/m);
	app.handleInput("j");
	app.handleInput("c");
	for (const character of "poll note") app.handleInput(character);
	app.handleInput("\r");
	await settle();
	assert.equal(fixture.posts[0].anchor.itemId, "i3");
	assert.equal(fixture.posts[0].anchor.quote, "after");
});
