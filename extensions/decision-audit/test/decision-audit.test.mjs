import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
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

function git(cwd, args) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	return { code: result.status ?? 1, stdout: result.stdout };
}

function mockPi(cwd, terminal) {
	const tools = new Map(), events = new Map(), commands = new Map(), sent = [], entries = [];
	const tabs = new Map(), selections = [], notifications = [];
	const ctx = {
		cwd, ui: { notify: (text, level) => notifications.push({ text, level }) },
		sessionManager: { getSessionId: () => terminal, getSessionFile: () => undefined, getBranch: () => entries },
	};
	let tab, opened = 0;
	activate({
		on(name, handler) { events.set(name, handler); },
		registerCommand(name, command) { commands.set(name, command); },
		registerTool(tool) { tools.set(tool.name, tool); },
		sendUserMessage(prompt, opts) { sent.push({ prompt, opts }); },
		appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
		async exec(command, args) {
			if (command === "git") return git(cwd, args);
			if (command === "/usr/bin/which") return { code: 0, stdout: "/bin/herdr-app\n" };
			if (args[0] === "ls") return { code: 0, stdout: JSON.stringify({ spaces: [
				{ id: "unrelated", tabs: [{ terminals: [{ terminal: "other" }] }] },
				{ id: `space-${terminal}`, tabs: [{ terminals: [{ terminal }] }, ...tabs.values()] },
			] }) };
			if (args[0] === "do" && args[1] === "tab.select") {
				selections.push(JSON.parse(args[2]).id);
				return { code: 0, stdout: '{"ok":true}' };
			}
			assert.deepEqual(args.slice(0, 2), ["do", "tab.new"]);
			const id = `tab-${++opened}`;
			tab = { ...JSON.parse(args[2]), id, terminals: [{ terminal: `review-${id}` }] };
			tabs.set(id, tab);
			return { code: 0, stdout: JSON.stringify({ tab: id }) };
		},
	});
	return {
		sent, commands, events, ctx, selections, notifications,
		tab: () => tab,
		closeTab: () => tabs.delete(tab.id),
		command: (args) => commands.get("decision-audit-herdr").handler(args, ctx),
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
	assert.equal(a.commands.has("decision-audit"), false);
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

test("the Herdr command starts the audit once, reuses a tab, and refreshes only on request", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "audit-command-"));
	const repo = join(root, "repo");
	const oldTerminal = process.env.HC_TERMINAL_ID;
	const pi = mockPi(repo, "source");
	t.after(async () => {
		await pi.close();
		if (oldTerminal === undefined) delete process.env.HC_TERMINAL_ID;
		else process.env.HC_TERMINAL_ID = oldTerminal;
		await rm(root, { recursive: true, force: true });
	});
	process.env.HC_TERMINAL_ID = "source";
	assert.equal(git(root, ["init", "-q", "--template=", "repo"]).code, 0);
	assert.equal(git(repo, ["-c", "user.name=Audit Test", "-c", "user.email=audit@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Fixture"]).code, 0);
	const report = join(root, "existing report.json"), newReport = join(root, "refresh.json");
	await writeFile(join(repo, "notes draft.txt"), "Before audit");
	const complete = pi.commands.get("decision-audit-herdr").getArgumentCompletions;
	assert.deepEqual(complete("").map(({ label }) => label), ["refresh", "load"]);
	assert.deepEqual(complete("re").map(({ value }) => value), ["refresh"]);
	assert.deepEqual(complete("lo").map(({ value }) => value), ["load "]);
	assert.equal(complete("load "), null);
	await pi.command("load");
	assert.match(pi.notifications.at(-1).text, /load <filename>/);
	assert.equal(pi.sent.length, 0);
	await pi.command("");
	assert.equal(pi.sent.length, 1);
	assert.match(pi.sent[0].prompt, /^\/skill:pi-decision-audit /);
	assert.equal(pi.sent[0].opts.expandPromptTemplates, true);
	assert.equal(pi.tab(), undefined);
	await writeFile(report, source);
	await pi.call("decision_audit_open", { path: report });
	const first = pi.tab();
	const notes = client(first.argv.at(-1));
	await notes("POST", "/notes", { findingId: "D1", text: "Keep this draft" });
	await pi.command("");
	assert.deepEqual(pi.selections, [first.id]);
	assert.equal(pi.sent.length, 1);
	assert.equal((await notes("GET", "/notes")).workspaceChanged, false);

	await writeFile(join(repo, "notes draft.txt"), "The untracked file changed again");
	await pi.command("");
	assert.deepEqual(pi.selections, [first.id, first.id]);
	assert.equal((await notes("GET", "/notes")).workspaceChanged, true);
	assert.equal(pi.sent.length, 1);
	pi.closeTab();
	await pi.command("");
	assert.notEqual(pi.tab().id, first.id);
	assert.equal(pi.tab().argv.at(-1), first.argv.at(-1));
	const reopenedId = pi.tab().id;

	await pi.command("refresh");
	assert.equal(pi.sent.length, 2);
	assert.match(pi.sent[1].prompt, /fresh audit.*new file/);
	await writeFile(newReport, source);
	await pi.call("decision_audit_open", { path: newReport });
	const refreshed = client(pi.tab().argv.at(-1));
	assert.deepEqual((await refreshed("GET", "/notes")).notes, []);
	assert.equal((await refreshed("GET", "/notes")).workspaceChanged, false);
	assert.equal((await notes("GET", "/notes")).notes[0].text, "Keep this draft");

	await pi.command(`load "${report}"`);
	assert.equal(pi.selections.at(-1), reopenedId);
	assert.equal((await notes("GET", "/notes")).workspaceChanged, true);
	assert.equal(pi.sent.length, 2);
	assert.equal(pi.notifications.at(-1).level, "info");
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

test("the left pane shows live note totals beside their finding titles", async () => {
	const notes = [];
	const app = new AuditApp({ terminal: { rows: 24 }, requestRender() {} }, parseReport(source), async () => ({ notes: [...notes] }));
	const list = () => app.render(100).map((line) => stripVTControlCharacters(line).split(" │ ")[0]).join("\n");
	const empty = list();
	assert.doesNotMatch(empty, /\d+\*/);
	const user = { author: "user", id: "first", findingId: "D2", text: "Why?", status: "sent" };
	notes.push(user, { author: "pi", id: "reply", findingId: "D2", replyTo: "first", text: "The setting applies to the lock." },
		{ author: "user", id: "draft", findingId: "D1", text: "Check the order", status: "draft" });
	await app.refresh();
	const marked = list();
	assert.match(marked, /^> +1\* Accept first/m);
	assert.match(marked, /^ +2\* Budget is 250 ms/m);
	assert.match(marked, /^ +Retention/m);
	assert.equal(marked.indexOf("Accept first"), empty.indexOf("Accept first"));
	app.handleInput("j");
	assert.match(list(), /^> +2\* Budget is 250 ms/m);
	notes.push({ author: "pi", id: "another-reply", findingId: "D2", replyTo: "first", text: "One more detail." });
	await app.refresh();
	assert.match(list(), /^> +3\* Budget is 250 ms/m);
});

test("d and u jump between topic starts without stepping through findings", () => {
	const finding = (title) => ({ title, effect: `${title} detail` });
	const report = parseReport(JSON.stringify({ scope: "Test audit", topics: [
		{ title: "Queue", findings: [finding("First request"), finding("Second request")] },
		{ title: "Queue", findings: [finding("First worker"), finding("Second worker")] },
	], unverified: [{ title: "Missing proof", missing: "Need a log." }] }));
	const app = new AuditApp({ terminal: { rows: 24 }, requestRender() {} }, report);
	const header = () => app.render(100)[0];
	assert.match(header(), /1\/5/);
	app.handleInput("u");
	assert.match(header(), /1\/5/);
	app.handleInput("d");
	assert.match(header(), /3\/5/);
	app.handleInput("j");
	assert.match(header(), /4\/5/);
	app.handleInput("u");
	assert.match(header(), /1\/5/);
	app.handleInput("d");
	app.handleInput("d");
	assert.match(header(), /未確認的事項 · 5\/5/);
	app.handleInput("d");
	assert.match(header(), /未確認的事項 · 5\/5/);
});

test("Page Up and Page Down scroll the right pane only when the detail overflows", () => {
	const terminal = { rows: 40 };
	const report = parseReport(JSON.stringify({ scope: "Test audit", topics: [{ title: "Queue", findings: [
		{ title: "One finding", effect: Array.from({ length: 20 }, (_, i) => `Detail ${i + 1}.`).join("\n") },
	] }], unverified: [] }));
	const app = new AuditApp({ terminal, requestRender() {} }, report);
	const display = () => app.render(100).join("\n");
	const full = display();
	assert.match(full, /Detail 20\./);
	assert.match(full, /d\/u 跳主題/);
	assert.match(full, /右欄已完整顯示/);
	assert.doesNotMatch(full, /PgUp\/PgDn/);
	app.handleInput("\x1b[6~");
	assert.equal(display(), full);

	terminal.rows = 13;
	const top = display();
	assert.match(top, /Detail 1\./);
	assert.match(top, /PgUp\/PgDn 捲右欄 1–\d+\/\d+/);
	app.handleInput("\x1b[6~");
	const scrolled = display();
	assert.match(scrolled, /1\/1/);
	assert.doesNotMatch(scrolled, /Detail 1\./);
	const position = scrolled.match(/PgUp\/PgDn 捲右欄 (\d+)–\d+\/\d+/);
	assert.ok(position && Number(position[1]) > 1);
	app.handleInput("\x1b[5~");
	assert.equal(display(), top);
});

test("the TUI navigates with j/k and confirms Ctrl+Enter before sending", async () => {
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
	setKittyProtocolActive(true);
	try {
		const calls = [];
		const draft = { id: "note", findingId: "D2", author: "user", status: "draft", text: "My question" };
		const app = new AuditApp({ terminal: { rows: 24 }, requestRender() {} }, parseReport(source), async (method, path) => {
			calls.push([method, path]);
			return { notes: [{ ...draft, status: method === "POST" ? "queued" : "draft" }], workspaceChanged: true };
		});
		assert.match(app.render(100).join("\n"), /1\/3[\s\S]*The job waits/);
		app.handleInput("j");
		assert.match(app.render(100).join("\n"), /2\/3[\s\S]*The budget applies/);
		await app.refresh();
		assert.match(app.render(100).join("\n"), /Git 檔案.*decision-audit-herdr refresh/);
		app.handleInput("\x1b[13;5u");
		assert.match(app.render(100).join("\n"), /Main \(this Pi\).*Enter/);
		assert.deepEqual(calls, [["GET", "/notes"]]);
		app.handleInput("\x1b[13u");
		assert.deepEqual(calls, [["GET", "/notes"], ["POST", "/send"]]);
		app.handleInput("k");
		assert.match(app.render(100).join("\n"), /1\/3/);
	} finally { setKittyProtocolActive(false); }
});
