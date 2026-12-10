import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { startHunkBridge } from "../bridge.ts";
import extension from "../index.ts";
import { discoverMain, sendToMain } from "../local-main.mjs";

function runtime(mode: ExtensionContext["mode"], cwd: string, id: string, registry: string) {
	type Handler = (event: unknown, ctx: ExtensionContext) => Promise<void>;
	const events = new Map<string, Handler>();
	const submitted: unknown[] = [];
	const ctx = { mode, cwd, sessionManager: { getSessionId: () => id, getSessionName: () => id } } as ExtensionContext;
	extension({
		on: (name: string, handler: Handler) => events.set(name, handler), registerCommand: () => {},
		sendUserMessage: (text: unknown) => submitted.push(text),
	} as unknown as ExtensionAPI, registry);
	return {
		start: () => events.get("session_start")!({}, ctx),
		shutdown: () => events.get("session_shutdown")!({}, ctx),
		submitted,
	};
}

test("only a live interactive Pi in the same canonical folder advertises itself, before opening any review", async (t) => {
	const root = await mkdtemp("/tmp/hunk-discover-");
	const registry = join(root, "registry");
	const previous = process.env.TMPDIR;
	process.env.TMPDIR = root;
	t.after(async () => {
		if (previous === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previous;
		await rm(root, { recursive: true, force: true });
	});
	const cwd = join(root, "worktree");
	await mkdir(cwd);
	const alias = join(root, "alias");
	await symlink(cwd, alias);
	const launcher = await startHunkBridge("launcher", async () => true);
	await launcher.close();
	process.env.TMPDIR = cwd;
	const lookup = () => discoverMain(cwd, registry);
	const main = runtime("tui", alias, "main", registry);
	const others = (["rpc", "print", "json"] as const).map((mode) => runtime(mode, cwd, mode, registry));
	others.push(runtime("tui", root, "parent", registry));
	try {
		await Promise.all([main, ...others].map((pi) => pi.start()));
		const matches = await lookup();
		assert.deepEqual(matches.map(({ sessionId }) => sessionId), ["main"]);
		const [{ endpoint }] = matches;
		const dir = dirname(endpoint);
		const parent = dirname(dir);
		assert.equal(parent, "/tmp");
		assert.notEqual(dir, dirname(launcher.endpoint));
		const stat = await lstat(registry);
		assert.ok(stat.isDirectory());
		assert.equal(stat.uid, process.getuid!());
		assert.equal(stat.mode & 0o777, 0o700);
		await chmod(dir, 0o755);
		assert.deepEqual(await lookup(), []);
		await chmod(dir, 0o700);
		const moved = `${endpoint}.old`;
		await rename(endpoint, moved);
		const [wrong] = await discoverMain(root, registry);
		await symlink(wrong.endpoint, endpoint);
		assert.deepEqual(await lookup(), []);
		await rm(endpoint);
		await rename(moved, endpoint);
		assert.deepEqual((await lookup()).map(({ sessionId }) => sessionId), ["main"]);
		await rename(cwd, `${cwd}.old`);
		await mkdir(cwd);
		assert.deepEqual(await lookup(), []);
		await assert.rejects(sendToMain(matches[0], "notes for the old checkout"), /changed before delivery/);
	} finally {
		await Promise.all([main, ...others].map((pi) => pi.shutdown()));
	}
	assert.deepEqual(await lookup(), []);
	assert.deepEqual([main, ...others].flatMap((pi) => pi.submitted), []);
	const loading = main.start();
	await Promise.all([loading, main.shutdown()]);
	assert.deepEqual(await lookup(), []);
});
