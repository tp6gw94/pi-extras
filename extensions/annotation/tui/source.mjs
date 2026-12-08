import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

export const TOKEN_HEADER = "x-annotate-token";
export const SOURCE_POLL_MS = 1500;
export const REVIEW_POLL_MS = 1200;
export const REQUEST_TIMEOUT_MS = 5000;
const SEND_TIMEOUT_MS = 10000;

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function safeText(value) {
	return stripVTControlCharacters(String(value ?? ""))
		.replace(/\r\n?/g, "\n")
		.replace(CONTROL, "")
		.replace(/\t/g, "    ");
}

export function agentDir(env = process.env) {
	const configured = env.PI_CODING_AGENT_DIR?.trim();
	if (configured) {
		let expanded = configured;
		if (configured === "~") expanded = homedir();
		else if (configured.startsWith("~/")) expanded = join(homedir(), configured.slice(2));
		return resolve(expanded);
	}
	return join(homedir(), ".pi", "agent");
}

export function canonicalDir(path) {
	const absolute = resolve(path);
	try {
		return realpathSync.native(absolute);
	} catch {
		return absolute;
	}
}

export function sameDir(left, right) {
	const a = canonicalDir(left);
	const b = canonicalDir(right);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function registryFiles(dir) {
	const root = join(dir, "live");
	let names;
	try {
		names = readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}
	return names.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => join(root, entry.name));
}

function parseSource(raw, path) {
	if (!raw || typeof raw !== "object") return undefined;
	const { sessionId, cwd, port, token, label } = raw;
	if (typeof sessionId !== "string" || sessionId === "") return undefined;
	if (typeof cwd !== "string" || cwd === "") return undefined;
	if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
	if (typeof token !== "string" || token === "") return undefined;
	return {
		sessionId,
		cwd: canonicalDir(cwd),
		port,
		token,
		...(typeof label === "string" && label.trim() !== "" ? { label: safeText(label).replace(/\s+/g, " ").trim() } : {}),
		file: path,
	};
}

export function scanRegistry(annotationDir, cwd) {
	const seen = new Set();
	const sources = [];
	for (const file of registryFiles(annotationDir).sort()) {
		let raw;
		try {
			raw = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		const source = parseSource(raw, file);
		if (!source || !sameDir(source.cwd, cwd)) continue;
		const key = `${source.port}\0${source.sessionId}\0${source.token}`;
		if (seen.has(key)) continue;
		seen.add(key);
		sources.push(source);
	}
	return sources;
}

export function fixedUrl(source, endpoint) {
	return `http://127.0.0.1:${source.port}/${encodeURIComponent(source.sessionId)}/api/${endpoint}`;
}

async function request(source, endpoint, init, fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS) {
	const timeout = AbortSignal.timeout(timeoutMs);
	let response;
	try {
		response = await fetchImpl(fixedUrl(source, endpoint), {
			...init,
			redirect: "error",
			signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
			headers: { [TOKEN_HEADER]: source.token, ...(init?.headers ?? {}) },
		});
	} catch (error) {
		throw new Error(`Cannot reach this Pi at 127.0.0.1:${source.port}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const body = await response.json().catch(() => ({}));
	if (!response.ok) {
		const message = typeof body?.error === "string" ? body.error : `HTTP ${response.status}`;
		const failure = new Error(message);
		failure.status = response.status;
		throw failure;
	}
	return body;
}

export async function probeSource(source, fetchImpl = fetch, signal) {
	const body = await request(source, "snapshot", { method: "GET", signal }, fetchImpl);
	if (body?.sessionId !== source.sessionId) throw new Error("Registry session does not match the live Pi.");
	if (!Array.isArray(body.items)) throw new Error("Live Pi returned no transcript.");
	const firstMessage = body.items.find((item) => item.kind === "user")?.text;
	const preview = safeText(firstMessage).trim().split("\n", 1)[0]?.slice(0, 40);
	return { ...source, preview };
}

export async function discoverSources(annotationDir, cwd, fetchImpl = fetch, signal) {
	const scanned = scanRegistry(annotationDir, cwd);
	const results = await Promise.allSettled(scanned.map((source) => probeSource(source, fetchImpl, signal)));
	return results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
}

export function sourceName(source) {
	const named = source.label === source.sessionId ? undefined : source.label;
	const label = named || source.preview || "Pi";
	return `${label} · ${safeText(source.sessionId).slice(0, 8)} · :${source.port}`;
}

export function createReviewClient(source, fetchImpl = fetch, signal) {
	return {
		source,
		async snapshot() {
			const body = await request(source, "snapshot", { method: "GET", signal }, fetchImpl);
			if (body?.sessionId !== source.sessionId || !Array.isArray(body.items)) throw new Error("Live Pi returned an unexpected snapshot.");
			return body;
		},
		async review() {
			const body = await request(source, "review", { method: "GET", signal }, fetchImpl);
			if (!Array.isArray(body?.notes)) throw new Error("Live Pi returned an unexpected review.");
			return body;
		},
		async post(action) {
			const body = await request(
				source,
				"review",
				{ method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify(action) },
				fetchImpl,
				action.action === "send" ? SEND_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
			);
			if (!Array.isArray(body?.notes)) throw new Error("Live Pi returned an unexpected review.");
			return body;
		},
	};
}

export function lineStarts(text) {
	const starts = [0];
	for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) === 10) starts.push(index + 1);
	return starts;
}

export function lineAnchor(item, startLine, endLine) {
	const starts = lineStarts(item.text);
	const first = Math.max(0, Math.min(startLine, starts.length - 1));
	const last = Math.max(first, Math.min(endLine, starts.length - 1));
	const start = starts[first];
	const end = last + 1 < starts.length ? starts[last + 1] - 1 : item.text.length;
	const quote = item.text.slice(start, end);
	return { itemId: item.id, start, end, quote, sourceText: quote };
}

export function quoteLines(quote) {
	return safeText(quote)
		.split("\n")
		.map((line) => `> ${line}`)
		.join("\n");
}

export function noteDestination(note) {
	if (note.status === "sent") return note.destination ?? "original";
	if (note.status === "thread") return note.destination ?? "fork";
	if (note.status === "agent") return note.author?.kind === "main" ? "original" : "fork";
	return undefined;
}
