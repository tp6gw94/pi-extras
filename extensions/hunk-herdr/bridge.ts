import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAIN_TIMEOUT_MS, MAX_FRAME_BYTES } from "./protocol.mjs";

export type HunkBridge = {
	endpoint: string;
	sessionId: string;
	close(): Promise<void>;
};

export async function startHunkBridge(sessionId: string, receive: (prompt: string, signal: AbortSignal) => Promise<boolean>): Promise<HunkBridge> {
	const root = await mkdtemp(join(tmpdir(), "pi-hunk-"));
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
			const { sessionId: target, prompt } = request as { sessionId?: unknown; prompt?: unknown };
			if (!live || target !== sessionId || typeof prompt !== "string") {
				return respond(socket, "mismatch");
			}
			const receipt = new AbortController();
			const abort = () => receipt.abort();
			const timer = setTimeout(abort, MAIN_TIMEOUT_MS);
			socket.once("close", abort);
			try {
				const accepted = await receive(prompt, receipt.signal);
				if (live && !socket.destroyed) respond(socket, accepted && !receipt.signal.aborted ? "accepted" : "error");
			} catch {
				if (live && !socket.destroyed) respond(socket, "error");
			} finally {
				clearTimeout(timer);
				socket.off("close", abort);
			}
		});
	});

	await new Promise<void>((resolve, reject) => {
		listener.once("error", reject);
		listener.listen(endpoint, () => {
			listener.removeListener("error", reject);
			resolve();
		});
	});

	return {
		endpoint,
		sessionId,
		async close() {
			if (!live) return;
			live = false;
			for (const socket of clients) socket.destroy();
			await new Promise<void>((resolve) => listener.close(() => resolve()));
			await rm(root, { recursive: true, force: true });
		},
	};
}
