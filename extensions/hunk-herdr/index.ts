import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { startHunkBridge, type HunkBridge } from "./bridge.ts";
import { openHunkTab, resolveHerdr, resolveHunk } from "./herdr.ts";

const HUNK_EXTENSION = fileURLToPath(new URL("./hunk-extension.mjs", import.meta.url));
const HERDR_APP_PATH = join(homedir(), ".local", "bin", "herdr-app");

type PendingReceipt = { sessionId: string; prompt: string; accept: () => void };

export default function (pi: ExtensionAPI, registry?: string) {
	let starting: Promise<HunkBridge> | undefined;
	let generation = 0;
	let pending: PendingReceipt | undefined;

	const receive = async (sessionId: string, prompt: string, signal: AbortSignal): Promise<boolean> => {
		if (pending) return false;
		let cancel!: () => void;
		const receipt = new Promise<boolean>((resolve) => {
			cancel = () => resolve(false);
			pending = { sessionId, prompt, accept: () => resolve(true) };
		});
		signal.addEventListener("abort", cancel, { once: true });
		try {
			pi.sendUserMessage(prompt, { deliverAs: "followUp" });
			return await receipt;
		} finally {
			signal.removeEventListener("abort", cancel);
			pending = undefined;
		}
	};

	pi.on("message_end", ({ message }, { sessionManager }) => {
		if (!pending || message.role !== "user" || sessionManager.getSessionId() !== pending.sessionId) return;
		const { content } = message;
		const text = typeof content === "string" ? content
			: content.length === 1 && content[0].type === "text" ? content[0].text : undefined;
		if (text === pending.prompt) pending.accept();
	});

	function ensureBridge(ctx: ExtensionContext) {
		if (starting) return starting;
		const active = generation;
		const sessionId = ctx.sessionManager.getSessionId();
		const receiveIfLive = (prompt: string, signal: AbortSignal) => active === generation
			? receive(sessionId, prompt, signal)
			: Promise.resolve(false);
		const main = ctx.mode === "tui" ? { cwd: ctx.cwd, name: () => ctx.sessionManager.getSessionName() } : undefined;
		const attempt = startHunkBridge(sessionId, receiveIfLive, main, registry);
		starting = attempt;
		attempt.catch(() => { if (starting === attempt) starting = undefined; });
		return attempt;
	}

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode === "tui") await ensureBridge(ctx);
	});

	const exec = (command: string, args: string[]) => pi.exec(command, args, { timeout: 15000 });

	pi.registerCommand("hunk-herdr", {
		description: "Open this working diff in a new Herdr tab.",
		handler: async (_args, ctx) => {
			const terminal = process.env.HC_TERMINAL_ID;
			if (!terminal) {
				ctx.ui.notify("Herdr did not provide HC_TERMINAL_ID. Run /hunk-herdr inside a Herdr terminal.", "error");
				return;
			}
			const active = generation;
			const ended = "This Pi session ended while opening Hunk.";
			const assertActive = () => {
				if (active !== generation) throw new Error(ended);
			};
			try {
				const [hunk, herdr] = await Promise.all([resolveHunk(exec), resolveHerdr(exec, HERDR_APP_PATH)]);
				assertActive();
				const started = await ensureBridge(ctx);
				assertActive();
				const tab = await openHunkTab({
					run: (args) => {
						assertActive();
						return exec(herdr, args);
					},
					herdr,
					terminal,
					cwd: ctx.cwd,
					hunk,
					endpoint: started.endpoint,
					sessionId: started.sessionId,
					extension: HUNK_EXTENSION,
					piArgv: [process.execPath, process.argv[1]],
				});
				if (active !== generation) return;
				ctx.ui.notify(`Hunk opened in Herdr tab ${tab}.`, "info");
			} catch (error) {
				if (active !== generation) return ctx.ui.notify(ended, "warning");
				ctx.ui.notify(`Could not open Hunk in Herdr. ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.on("session_shutdown", async () => {
		generation++;
		const current = starting;
		starting = undefined;
		const started = await current?.catch(() => undefined);
		await started?.close();
	});
}
