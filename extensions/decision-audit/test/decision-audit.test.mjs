import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { KeybindingsManager, setKeybindings, setKittyProtocolActive, TUI_KEYBINDINGS } from "pi-annotate-tui";
import activate from "../index.ts";
import { AuditApp } from "../app.mjs";
import { parseReport } from "../report.mjs";
import { startReview } from "../review.ts";

const source = JSON.stringify({ scope: "This task only", topics: [{ title: "Queue", findings: [
	{ title: "Accept first", effect: "The job waits in the queue.", evidence: ["jobs.ts:15"] },
	{ title: "Budget is 250 ms", effect: "The budget applies to the lock.", evidence: ["db.ts:9"] },
] }], unverified: [{ title: "Retention", missing: "The deployed configuration is missing." }] });

const client = (socketPath) => (method, path, body) => new Promise((resolve, reject) => {
	const call = request({ socketPath, path, method }, (response) => {
		response.setEncoding("utf8");
		let text = "";
		response.on("data", (chunk) => { text += chunk; });
		response.on("end", () => {
			const result = JSON.parse(text);
			if (response.statusCode === 200) resolve(result);
			else reject(new Error(result.error));
		});
	});
	call.on("error", reject);
	call.end(body === undefined ? undefined : JSON.stringify(body));
});

function mockPi(cwd, terminal) {
	const tools = new Map(), events = new Map(), commands = new Map(), sent = [];
	const ctx = { cwd, sessionManager: { getSessionId: () => terminal, getSessionFile: () => undefined } };
	let tab;
	activate({
		on(name, handler) { events.set(name, handler); },
		registerCommand(name, command) { commands.set(name, command); },
		registerTool(tool) { tools.set(tool.name, tool); },
		sendUserMessage(prompt, opts) { sent.push({ prompt, opts }); },
		async exec(command, args) {
			if (command === "/usr/bin/which") return { code: 0, stdout: "/bin/herdr-app\n" };
			if (args[0] === "ls") return { code: 0, stdout: JSON.stringify({ spaces: [
				{ id: "unrelated", tabs: [{ terminals: [{ terminal: "other" }] }] },
				{ id: `space-${terminal}`, tabs: [{ terminals: [{ terminal }] }] },
			] }) };
			assert.deepEqual(args.slice(0, 2), ["do", "tab.new"]);
			tab = JSON.parse(args[2]);
			return { code: 0, stdout: '{"tab":"new-tab"}' };
		},
	});
	return {
		sent, commands, events, ctx,
		tab: () => tab,
		call: (name, args) => tools.get(name).execute("tool", args, undefined, undefined, ctx),
		observe: (text, role = "user") => events.get("message_end")({ message: { role, content: text } }, ctx),
		close: () => events.get("session_shutdown")(),
	};
}

test("a review sends from its Herdr tab to its source Pi and receives an optional reply", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "audit-test-"));
	const oldTerminal = process.env.HC_TERMINAL_ID;
	const a = mockPi(dir, "a"), b = mockPi(dir, "b");
	t.after(async () => {
		await Promise.all([a.close(), b.close()]);
		if (oldTerminal === undefined) delete process.env.HC_TERMINAL_ID;
		else process.env.HC_TERMINAL_ID = oldTerminal;
		await rm(dir, { recursive: true, force: true });
	});
	await writeFile(join(dir, "report.json"), source);
	await a.commands.get("decision-audit").handler("only queue behavior");
	assert.deepEqual(a.sent.pop(), { prompt: "/skill:pi-decision-audit only queue behavior", opts: { expandPromptTemplates: true } });
	assert.match(a.events.get("resources_discover")().skillPaths[0], /pi-decision-audit\/SKILL\.md$/);
	process.env.HC_TERMINAL_ID = "a";
	await a.call("decision_audit_open", { path: "report.json" });
	process.env.HC_TERMINAL_ID = "b";
	await b.call("decision_audit_open", { path: "report.json" });
	assert.equal(a.tab().space, "space-a");
	assert.equal(a.tab().focus, true);
	const fromA = client(a.tab().argv.at(-1)), fromB = client(b.tab().argv.at(-1));
	const draft = await fromA("POST", "/notes", { findingId: "D2", text: "Why 250 ms?" });
	assert.equal(draft.notes[0].status, "draft");
	assert.equal(a.sent.length, 0);
	assert.equal((await fromA("POST", "/send")).notes[0].status, "queued");
	assert.equal(a.sent[0].opts.deliverAs, "followUp");
	assert.match(a.sent[0].prompt, /Budget is 250 ms[\s\S]*db\.ts:9[\s\S]*Why 250 ms\?/);
	assert.equal(b.sent.length, 0);
	assert.deepEqual((await fromB("GET", "/notes")).notes, []);
	await assert.rejects(fromA("POST", "/send"), /previous send/);
	const reviewId = a.sent[0].prompt.match(/"reviewId": "([^"]+)"/)[1];
	const reply = { reviewId, noteId: draft.noteId, text: "Only SQLite lock waiting consumes it." };
	await assert.rejects(b.call("decision_audit_reply", reply), /not open/);
	a.observe(a.sent[0].prompt, "assistant");
	await assert.rejects(a.call("decision_audit_reply", reply), /confirmed/);
	a.observe(a.sent[0].prompt);
	await a.call("decision_audit_reply", reply);
	const { notes } = await fromA("GET", "/notes");
	assert.equal(notes[0].status, "sent");
	assert.equal(notes[1].text, reply.text);
	assert.equal(notes[1].replyTo, draft.noteId);
	assert.equal(notes[1].findingId, "D2");
	await fromA("POST", "/notes", { findingId: "D2", replyTo: draft.noteId, text: "And the worker?" });
	await fromA("POST", "/send");
	assert.match(a.sent[1].prompt, /Why 250 ms\?[\s\S]*Only SQLite lock waiting[\s\S]*And the worker\?/);
	await a.close();
	await assert.rejects(fromA("GET", "/notes"));
	assert.deepEqual((await fromB("GET", "/notes")).notes, []);
});

test("reopening a report keeps drafts without retrying an unconfirmed send", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "audit-notes-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const notesFile = join(root, "notes.json");
	let deliveries = 0;
	const options = { source, notesFile, deliver: () => { deliveries++; } };
	const first = await startReview(options);
	t.after(first.close);
	const access = client(first.endpoint);
	await access("POST", "/notes", { findingId: "D1", text: "Possibly sent" });
	await access("POST", "/send");
	await access("POST", "/notes", { findingId: "D3", text: "Not sent" });
	await first.close();
	const reopened = await startReview(options);
	t.after(reopened.close);
	assert.deepEqual((await client(reopened.endpoint)("GET", "/notes")).notes.map((note) => note.status), ["unconfirmed", "draft"]);
	assert.equal(deliveries, 1);
});

test("the TUI navigates with j/k and confirms Ctrl+Enter before sending", async () => {
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
	setKittyProtocolActive(true);
	try {
		const calls = [];
		const draft = { id: "note", findingId: "D2", author: "user", status: "draft", text: "My question" };
		const app = new AuditApp({ terminal: { rows: 24 }, requestRender() {} }, parseReport(source), async (method, path) => {
			calls.push([method, path]);
			return { notes: [{ ...draft, status: method === "POST" ? "queued" : "draft" }] };
		});
		assert.match(app.render(100).join("\n"), /1\/3[\s\S]*The job waits/);
		app.handleInput("j");
		assert.match(app.render(100).join("\n"), /2\/3[\s\S]*The budget applies/);
		await app.refresh();
		app.handleInput("\x1b[13;5u");
		assert.match(app.render(100).join("\n"), /Main \(this Pi\).*Enter/);
		assert.deepEqual(calls, [["GET", "/notes"]]);
		app.handleInput("\x1b[13u");
		assert.deepEqual(calls, [["GET", "/notes"], ["POST", "/send"]]);
		app.handleInput("k");
		assert.match(app.render(100).join("\n"), /1\/3/);
	} finally { setKittyProtocolActive(false); }
});
