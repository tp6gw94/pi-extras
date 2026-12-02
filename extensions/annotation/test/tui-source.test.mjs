import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { safeText, discoverSources, createReviewClient, lineAnchor, TOKEN_HEADER } from "../tui/source.mjs";

function listen(handler) {
	return new Promise((resolve, reject) => {
		const server = createServer(handler);
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
	});
}

function close(server) {
	return new Promise((resolve) => server.close(resolve));
}

test("discovers only authenticated live sources in the exact directory", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-annotate-source-"));
	const work = join(root, "work");
	const other = join(root, "other");
	mkdirSync(work);
	mkdirSync(other);
	mkdirSync(join(root, "annotation", "live"), { recursive: true });
	const body = (sessionId) => ({ sessionId, version: 1, items: [{ id: "i1", kind: "user", label: "You", text: "hello" }] });
	const live = await listen((req, res) => {
		assert.equal(req.headers[TOKEN_HEADER], "tok-live");
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(body("s-live")));
	});
	const stale = await listen((req, res) => {
		res.writeHead(403, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "Invalid capability." }));
	});
	const wrong = await listen((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(body("s-other")));
	});
	const otherServer = await listen((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(body("s-other-cwd")));
	});
	t.after(async () => {
		await Promise.all([live, stale, wrong, otherServer].map((entry) => close(entry.server)));
	});
	const write = (name, value) => writeFileSync(join(root, "annotation", "live", `${name}.json`), JSON.stringify(value));
	write("live", { sessionId: "s-live", cwd: work, port: live.port, token: "tok-live", label: "main" });
	write("stale", { sessionId: "s-stale", cwd: work, port: stale.port, token: "tok-stale" });
	write("wrong", { sessionId: "s-wrong", cwd: work, port: wrong.port, token: "tok-wrong" });
	write("other", { sessionId: "s-other-cwd", cwd: other, port: otherServer.port, token: "tok-other" });

	const sources = await discoverSources(join(root, "annotation"), work);

	assert.equal(sources.length, 1);
	assert.equal(sources[0].sessionId, "s-live");
	assert.equal(sources[0].label, "main");
});

test("review client sends the token, action body, and returns notes", async (t) => {
	let posted;
	const entry = await listen((req, res) => {
		assert.equal(req.headers[TOKEN_HEADER], "tok");
		if (req.method === "GET") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ notes: [{ id: "n1", status: "pending", anchor: null, text: "old" }] }));
			return;
		}
		let text = "";
		req.on("data", (chunk) => (text += chunk));
		req.on("end", () => {
			posted = JSON.parse(text);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ notes: [], noteId: "n2" }));
		});
	});
	t.after(() => close(entry.server));
	const source = { sessionId: "session", cwd: process.cwd(), port: entry.port, token: "tok" };
	const client = createReviewClient(source);
	assert.equal((await client.review()).notes.length, 1);
	const result = await client.post({ action: "save", createId: "uuid", text: "new" });
	assert.deepEqual(posted, { action: "save", createId: "uuid", text: "new" });
	assert.equal(result.noteId, "n2");
});

test("safe text strips terminal control content and line anchors keep exact offsets", () => {
	const dirty = "ok\u0007 \u001b]0;title\u0007 \u001b[31mred\u001b[0m";
	assert.equal(safeText(dirty), "ok  red");
	const item = { id: "i1", text: "第一行\nsecond\nthird" };
	const anchor = lineAnchor(item, 0, 1);
	assert.equal(anchor.quote, "第一行\nsecond");
	assert.equal(item.text.slice(anchor.start, anchor.end), anchor.quote);
	assert.equal(anchor.sourceText, anchor.quote);
});
