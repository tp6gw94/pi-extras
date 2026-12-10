import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reviewArgv } from "../../../lib/herdr-review.mjs";

const review = { pane: "pane-review", terminal: "term-review" };
const other = { pane: "pane-other", terminal: "term-other" };
const mod = { pane: "pane-mod" };
const original = { "tab-other": [other], "tab-review": [review] };

function run(t, { startup = original, layout = original, exitCode = 0, terminal = review.terminal } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "herdr-review-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const state = join(dir, "layout.json");
	const herdr = join(dir, "Herdr CLI");
	writeFileSync(state, JSON.stringify(startup));
	writeFileSync(herdr, `#!/usr/bin/env node
const fs = require("node:fs");
const file = process.env.REVIEW_LAYOUT;
const tabs = JSON.parse(fs.readFileSync(file, "utf8"));
const [verb, command, json] = process.argv.slice(2);
if (verb === "ls") {
	console.log(JSON.stringify({ spaces: [{ id: "local", tabs: Object.entries(tabs).map(([id, panes]) => ({
		id, active: id === "tab-other", terminals: panes.filter((pane) => pane.terminal),
	})) }] }));
} else if (verb === "do" && command === "pane.close") {
	const { pane } = JSON.parse(json);
	const tab = Object.keys(tabs).find((id) => tabs[id].some((entry) => entry.pane === pane));
	if (!tab) process.exit(2);
	tabs[tab] = tabs[tab].filter((entry) => entry.pane !== pane);
	if (!tabs[tab].length) delete tabs[tab];
	fs.writeFileSync(file, JSON.stringify(tabs));
	console.log("{}");
} else {
	process.exit(2);
}
`, { mode: 0o700 });
	const child = `
const fs = require("node:fs");
const [layout, code, label] = process.argv.slice(1);
const key = fs.readFileSync(0, "utf8");
if (key !== "q") process.exit(2);
fs.writeFileSync(process.env.REVIEW_LAYOUT, layout);
console.log(label);
if (Number(code)) console.error("review failed");
process.exitCode = Number(code);
`;
	const [node, ...argv] = reviewArgv(herdr, [process.execPath, "-e", child, JSON.stringify(layout), String(exitCode), "review finished"]);
	const result = spawnSync(node, argv, {
		env: { ...process.env, HC_TERMINAL_ID: terminal, REVIEW_LAYOUT: state },
		cwd: dir, input: "q", encoding: "utf8", timeout: 6000,
	});
	assert.ifError(result.error);
	return { ...result, tabs: JSON.parse(readFileSync(state, "utf8")) };
}

test("quitting the review removes its single-pane tab, not the focused tab", (t) => {
	const result = run(t);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, "review finished\n");
	assert.deepEqual(result.tabs, { "tab-other": [other] });
});

test("quitting closes only the review pane when Herdr did not list it at startup", (t) => {
	const startup = { "tab-other": [other] };
	const layout = { "tab-other": [other, review], "tab-user": [mod] };
	const result = run(t, { startup, layout });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.tabs, { "tab-other": [other], "tab-user": [mod] });
});

test("quitting leaves other panes alone when Herdr never lists the review terminal", (t) => {
	const layout = { "tab-other": [other], "tab-user": [mod] };
	const result = run(t, { startup: layout, layout });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.tabs, layout);
});

test("quitting the review preserves a mod pane the user added", (t) => {
	const result = run(t, { layout: { ...original, "tab-review": [review, mod] } });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.tabs, { "tab-other": [other], "tab-review": [mod] });
});

test("quitting a moved review removes its pane and preserves its new sibling", (t) => {
	const result = run(t, { layout: { "tab-other": [other, review] } });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.tabs, { "tab-other": [other] });
});

test("quitting does not close a pane if either of its review IDs changed", (t) => {
	for (const replacement of [{ ...review, pane: "pane-new" }, { ...review, terminal: "term-new" }]) {
		const layout = { ...original, "tab-review": [replacement] };
		const result = run(t, { layout });
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(result.tabs, layout);
	}
});

test("quitting without a known Herdr terminal does not close any tab", (t) => {
	const result = run(t, { terminal: "" });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.tabs, original);
});

test("a failed review keeps its tab open with its diagnostics and exit status", (t) => {
	const result = run(t, { exitCode: 23 });
	assert.equal(result.status, 23);
	assert.match(result.stderr, /review failed/);
	assert.deepEqual(result.tabs, original);
});
