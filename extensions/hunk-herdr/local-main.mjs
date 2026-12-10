import { lstatSync } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { MAIN_TIMEOUT_MS, MAX_FRAME_BYTES } from "./protocol.mjs";

export class MainOffline extends Error {}
export class DeliveryUnconfirmed extends Error {
	constructor() { super("Pi did not confirm delivery. Check the Main Pi before retrying."); }
}

export const mainRegistry = () => join(userInfo().homedir, ".pi", "hunk-main");

export async function folderIdentity(folder) {
	const { dev, ino } = await stat(folder, { bigint: true });
	return `${dev}:${ino}`;
}

export function privateDirectory(stat) {
	return stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077);
}

function request(endpoint, body) {
	const frame = `${JSON.stringify(body)}\n`;
	if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) throw new Error("The Hunk message is too large for Pi.");
	return new Promise((resolve, reject) => {
		let connected = false;
		let writing = false;
		let input = "";
		const socket = createConnection(endpoint);
		const timer = setTimeout(fail, MAIN_TIMEOUT_MS);
		function finish() {
			clearTimeout(timer);
			socket.destroy();
		}
		function fail(error) {
			finish();
			const unreachable = !connected && ["ENOENT", "ECONNREFUSED"].includes(error?.code);
			if (unreachable) reject(new MainOffline("The Main Pi is not listening."));
			else if (writing) reject(new DeliveryUnconfirmed());
			else reject(new Error("Could not connect to the Main Pi. Notes were not sent."));
		}
		socket.setEncoding("utf8");
		socket.once("connect", () => {
			connected = true;
			try {
				if (!privateDirectory(lstatSync(dirname(endpoint)))) throw new Error("The Pi socket is no longer in a private directory. Notes were not sent.");
				const entry = lstatSync(endpoint);
				if (!entry.isSocket() || entry.uid !== process.getuid()) throw new Error("The Pi endpoint is not an owned socket. Notes were not sent.");
				writing = true;
				socket.write(frame);
			} catch (error) {
				finish();
				reject(error);
			}
		});
		socket.on("data", (text) => {
			input += text;
			if (input.length > MAX_FRAME_BYTES) return fail();
			const end = input.indexOf("\n");
			if (end === -1) return;
			try {
				resolve(JSON.parse(input.slice(0, end)));
				finish();
			} catch { fail(); }
		});
		socket.once("end", fail);
		socket.once("error", fail);
	});
}

export async function sendToMain(target, prompt) {
	const { endpoint, sessionId, cwd, identity } = target;
	const reply = await request(endpoint, { type: "send", sessionId, prompt, cwd, identity });
	if (reply?.status === "mismatch") throw new MainOffline("The Main Pi changed before delivery.");
	if (reply?.status === "not_submitted") throw new Error("The Main Pi did not accept the handoff. Notes were not sent.");
	if (reply?.status !== "accepted") throw new DeliveryUnconfirmed();
}

function labelText(text) {
	return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
}

export async function discoverMain(folder, registry = mainRegistry()) {
	const cwd = await realpath(folder);
	const identity = await folderIdentity(folder);
	const registryStat = await lstat(registry).catch((error) => { if (error.code !== "ENOENT") throw error; });
	if (!registryStat) return [];
	if (!privateDirectory(registryStat)) throw new Error("The Pi registry is not a private directory owned by this user.");
	const entries = (await readdir(registry)).sort();
	const candidates = await Promise.all(entries.filter((name) => /^pi-hunk-[a-zA-Z0-9]{6}\.json$/.test(name)).map(async (name) => {
		const dir = join("/tmp", name.slice(0, -5));
		try {
			if (!privateDirectory(await lstat(dir))) return;
			const path = join(registry, name);
			const entry = await lstat(path);
			if (!entry.isFile() || entry.uid !== process.getuid() || (entry.mode & 0o077)) return;
			const record = JSON.parse(await readFile(path, "utf8"));
			if (record.cwd !== cwd || typeof record.sessionId !== "string") return;
			const { sessionId } = record;
			const endpoint = join(dir, "pi.sock");
			const reply = await request(endpoint, { type: "probe", sessionId, cwd, identity });
			if (reply?.status !== "live" || reply.sessionId !== sessionId || reply.cwd !== cwd || !Number.isSafeInteger(reply.pid)) return;
			const label = `${labelText(reply.name || "") || "Pi"} · ${labelText(sessionId).slice(0, 8)} · PID ${reply.pid}`;
			return { endpoint, sessionId, cwd, identity, label };
		} catch { return; }
	}));
	return candidates.filter((candidate) => candidate !== undefined);
}
