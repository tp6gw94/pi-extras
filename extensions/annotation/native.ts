import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { link, lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RpcClient, buildSessionProjection, getPackageDir, parseSessionEntries, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { captureBranch, writeChildSession } from "../rpc-subagents/snapshot.mjs";
import { AGENT_ENDPOINT_TOKEN, AGENT_ENDPOINT_URL, AGENT_TOOL_NAME, type AgentEndpoint } from "./agent.ts";
import { ReviewError, type ChildPublicationAttempt, type Model, type ThreadPrompt } from "./review.ts";

const TURN_TIMEOUT_MS = 600000;
const unpublishedLinkErrors = new Set(["ENOENT", "EACCES", "EPERM", "EROFS"]);

async function failedWithoutPublishing(file: string, error: NodeJS.ErrnoException) {
	if (!error.code || !unpublishedLinkErrors.has(error.code)) return false;
	try {
		await lstat(file);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

function hasOriginalPrompt(file: string, original: string) {
	const [header, ...entries] = parseSessionEntries(readFileSync(file, "utf8"));
	return header?.type === "session" && entries.some((entry) => {
		if (entry.type !== "message" || entry.timestamp <= header.timestamp || entry.message.role !== "user") return false;
		const content = entry.message.content;
		const text = typeof content === "string" ? content : content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
		return text === original || text.startsWith(`${original}\n\n`);
	});
}

export async function childTurn(ctx: ExtensionContext, file: string, model: Model, create: boolean, prompt: ThreadPrompt, signal: AbortSignal, publication: ChildPublicationAttempt, agent?: AgentEndpoint) {
	signal.throwIfAborted();
	let childSessionId = prompt.childSessionId;
	if (create) {
		const template = prompt.destination === "new" ? undefined : captureBranch(ctx.sessionManager, model, buildSessionProjection);
		const staged = `${file}.${randomUUID()}.tmp`;
		try {
			const child = await writeChildSession(staged, { cwd: ctx.cwd, template });
			signal.throwIfAborted();
			childSessionId = child.sessionId;
			publication.recordIntent(child.entryCount, childSessionId);
			try {
				await link(staged, file);
			} catch (error) {
				if (await failedWithoutPublishing(file, error as NodeJS.ErrnoException)) publication.clearUnpublishedIntent();
				throw error;
			}
		} finally {
			await rm(staged, { force: true });
		}
	}
	if (!existsSync(file)) throw new ReviewError("The original child session is unavailable.");
	signal.throwIfAborted();

	const extension = fileURLToPath(new URL("./fork-extension.ts", import.meta.url));
	const client = new RpcClient({
		cliPath: join(getPackageDir(), "dist/cli.js"),
		cwd: ctx.cwd,
		provider: model.provider,
		model: model.id,
		env: agent ? { [AGENT_ENDPOINT_URL]: agent.url, [AGENT_ENDPOINT_TOKEN]: agent.token } : undefined,
		args: [
			"--session", file,
			"--no-extensions",
			"--no-mcp",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"--no-approve",
			"--tools", agent ? `read,grep,find,ls,${AGENT_TOOL_NAME}` : "read,grep,find,ls",
			...(agent ? ["--extension", extension] : []),
		],
	});
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]);
	const liveness = new AbortController();
	const checkLiveness = async () => {
		while (!liveness.signal.aborted) {
			await delay(1000, undefined, { signal: liveness.signal });
			await client.getState();
		}
	};
	let reply: string | undefined;
	let failure = "Background Pi returned no reply.";
	let finish!: () => void;
	const settled = new Promise<void>((resolve) => {
		finish = resolve;
	});

	const unsubscribe = client.onEvent((event) => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			const message = event.message;
			if (message.stopReason === "stop" || message.stopReason === "length") {
				reply = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
			} else {
				reply = undefined;
			}
			if (message.stopReason === "error") {
				const text = message.errorMessage ?? "";
				if (/api key|authenticat|unauthorized|401/i.test(text)) failure = "The model rejected or lacks credentials.";
				else if (/rate limit|429/i.test(text)) failure = "The model rate limit was reached.";
				else failure = "The model reported an error.";
			}
		}
		if (event.type === "agent_settled") {
			if (event.aborted) {
				reply = undefined;
				failure = "The turn was aborted.";
			}
			finish();
		}
	});

	const run = async () => {
		const state = await client.getState();
		deadline.throwIfAborted();
		if (state.sessionFile !== file || (childSessionId !== undefined && state.sessionId !== childSessionId) || state.model?.provider !== model.provider || state.model.id !== model.id) {
			throw new ReviewError("The selected session or model is unavailable.");
		}
		await client.setAutoRetry(false);
		deadline.throwIfAborted();

		let text = prompt.original;
		if (prompt.reply !== undefined) {
			text = !create && hasOriginalPrompt(file, prompt.original) ? prompt.reply : `${prompt.original}\n\n${prompt.reply}`;
		}
		const disposition = await client.prompt(text);
		deadline.throwIfAborted();
		if (disposition !== "started") throw new ReviewError("Background Pi did not start a turn.");
		await Promise.race([settled, checkLiveness()]);

		if (!reply?.trim()) throw new ReviewError(failure);
		return reply;
	};

	let cancel!: () => void;
	const cancelled = new Promise<never>((_resolve, reject) => {
		cancel = () => {
			reject(deadline.reason);
			finish();
		};
	});
	try {
		await client.start();
		deadline.throwIfAborted();
		deadline.addEventListener("abort", cancel, { once: true });
		return await Promise.race([run(), cancelled]);
	} catch (error) {
		if (deadline.aborted && !signal.aborted) throw new ReviewError("The background turn timed out.");
		throw error;
	} finally {
		liveness.abort();
		deadline.removeEventListener("abort", cancel);
		unsubscribe();
		await client.stop();
	}
}
