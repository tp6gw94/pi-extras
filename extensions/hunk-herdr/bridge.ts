import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { folderIdentity, mainRegistry, privateDirectory } from "./local-main.mjs";
import { basename, join } from "node:path";
import { MAIN_TIMEOUT_MS, MAX_FRAME_BYTES } from "./protocol.mjs";

export type HunkBridge = {
	endpoint: string;
	sessionId: string;
	close(): Promise<void>;
};

export async function startHunkBridge(sessionId: string, receive: (prompt: string, signal: AbortSignal) => Promise<boolean>, main?: { cwd: string; name(): string | undefined }, registry = mainRegistry()): Promise<HunkBridge> {
	const cwd = main && await realpath(main.cwd);
	const identity = cwd && await folderIdentity(cwd);
	if (main) {
		await mkdir(registry, { mode: 0o700, recursive: true });
		if (!privateDirectory(await lstat(registry))) throw new Error("The Pi registry is not a private directory owned by this user.");
	}
	const root = await mkdtemp("/tmp/pi-hunk-");
	const record = join(registry, `${basename(root)}.json`);
	const endpoint = join(root, "pi.sock");
	const clients = new Set<Socket>();
	let live = true;

	const respond = (socket: Socket, status: string) => socket.end(`${JSON.stringify({ status })}\n`);

	const listener: Server = createServer((socket) => {
		clients.add(socket);
		socket.once("close", () => clients.delete(socket));
		socket.on("error", () => socket.destroy());
		const chunks: Buffer[] = [];
		let bytes = 0;
		socket.on("data", async (chunk: Buffer) => {
			const end = chunk.indexOf(0x0a);
			bytes += end === -1 ? chunk.length : end + 1;
			if (bytes > MAX_FRAME_BYTES) return socket.destroy();
			if (end === -1) {
				chunks.push(chunk);
				return;
			}
			socket.removeAllListeners("data");
			chunks.push(chunk.subarray(0, end));
			let request: unknown;
			try {
				request = JSON.parse(Buffer.concat(chunks, bytes - 1).toString("utf8"));
			} catch {
				return respond(socket, "error");
			}
			if (!request || typeof request !== "object" || Array.isArray(request)) return respond(socket, "error");
			const frame = request as { type?: unknown; sessionId?: unknown; cwd?: unknown; identity?: unknown; prompt?: unknown };
			if (!live || frame.sessionId !== sessionId) return respond(socket, "mismatch");
			if ((frame.type === "probe" || frame.cwd !== undefined) && (!cwd || frame.cwd !== cwd || frame.identity !== identity)) return respond(socket, "mismatch");
			if (cwd) {
				const currentIdentity = await folderIdentity(cwd).catch(() => undefined);
				if (socket.destroyed) return;
				if (currentIdentity !== identity || !live) return respond(socket, "mismatch");
			}
			if (frame.type === "probe" && main) {
				return socket.end(`${JSON.stringify({ status: "live", sessionId, cwd, pid: process.pid, name: main.name() })}\n`);
			}
			const { prompt } = frame;
			if (frame.type !== "send" || typeof prompt !== "string") return respond(socket, "error");
			const receipt = new AbortController();
			const abort = () => receipt.abort();
			const timer = setTimeout(abort, MAIN_TIMEOUT_MS);
			socket.once("close", abort);
			try {
				const accepted = await receive(prompt, receipt.signal);
				if (live && !socket.destroyed) respond(socket, receipt.signal.aborted ? "error" : accepted ? "accepted" : "not_submitted");
			} catch {
				if (live && !socket.destroyed) respond(socket, "error");
			} finally {
				clearTimeout(timer);
				socket.off("close", abort);
			}
		});
	});

	async function teardown(registration: string) {
		live = false;
		try {
			if (main) await rm(registration, { force: true });
		} finally {
			for (const socket of clients) socket.destroy();
			try {
				if (listener.listening) await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		}
	}

	try {
		await new Promise<void>((resolve, reject) => {
			listener.once("error", reject);
			listener.listen(endpoint, () => {
				listener.removeListener("error", reject);
				resolve();
			});
		});
		if (main) {
			await writeFile(`${record}.tmp`, JSON.stringify({ sessionId, cwd }), { mode: 0o600, flag: "wx" });
			await rename(`${record}.tmp`, record);
		}
	} catch (error) {
		await teardown(`${record}.tmp`);
		throw error;
	}

	let closing: Promise<void> | undefined;
	return {
		endpoint,
		sessionId,
		close: () => closing ??= teardown(record),
	};
}
