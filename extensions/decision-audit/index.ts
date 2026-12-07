import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { openHerdrTab, resolveHerdr } from "../hunk-herdr/herdr.ts";
import { startReview } from "./review.ts";

const viewer = fileURLToPath(new URL("./view.mjs", import.meta.url));
const skill = fileURLToPath(new URL("./skills/pi-decision-audit/SKILL.md", import.meta.url));
const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

type Review = Awaited<ReturnType<typeof startReview>>;

export default function (pi: ExtensionAPI) {
	const reviews = new Map<string, Review>();
	const starting = new Map<string, Promise<Review>>();
	let generation = 0;

	pi.on("resources_discover", () => ({ skillPaths: [skill] }));
	pi.registerCommand("decision-audit", {
		description: "Run the bundled Decision Audit skill.",
		handler: async (args) => { pi.sendUserMessage(`/skill:pi-decision-audit ${args}`.trimEnd(), { expandPromptTemplates: true }); },
	});

	async function open(path: string, ctx: ExtensionContext) {
		const terminal = process.env.HC_TERMINAL_ID;
		if (!terminal) throw new Error("Open Decision Audit from a local Pi session in Herdr Desktop.");
		const active = generation;
		const assertActive = () => {
			if (active !== generation) throw new Error("The source Pi session ended while opening the report.");
		};
		const exec = (command: string, args: string[]) => pi.exec(command, args, { timeout: 15000 });
		const absolute = await realpath(resolve(ctx.cwd, path.replace(/^@/, "")));
		const [source, herdr] = await Promise.all([
			readFile(absolute, "utf8"),
			resolveHerdr(exec, join(homedir(), ".local", "bin", "herdr-app")),
		]);
		assertActive();
		const hash = createHash("sha256").update(JSON.stringify([ctx.sessionManager.getSessionId(), absolute, source])).digest("hex");
		let started = starting.get(hash);
		if (!started) {
			const notesFile = ctx.sessionManager.getSessionFile() ? join(getAgentDir(), "decision-audit", `${hash}.json`) : undefined;
			started = startReview({ source, notesFile, deliver(prompt) {
				assertActive();
				pi.sendUserMessage(prompt, { deliverAs: "followUp" });
			} });
			starting.set(hash, started);
			const attempt = started;
			void attempt.catch(() => { if (starting.get(hash) === attempt) starting.delete(hash); });
		}
		const review = await started;
		assertActive();
		reviews.set(review.id, review);
		return openHerdrTab({
			run(args) { assertActive(); return exec(herdr, args); },
			terminal, cwd: ctx.cwd, name: "Decision Audit",
			argv: [process.execPath, viewer, review.snapshotPath, review.endpoint],
		});
	}

	pi.registerCommand("decision-audit-herdr", {
		description: "Open an existing Decision Audit JSON in a new Herdr tab.",
		async handler(args, ctx) {
			if (!args.trim()) return ctx.ui.notify("Usage: /decision-audit-herdr <report.json>", "warning");
			try {
				const tab = await open(args.trim(), ctx);
				ctx.ui.notify(`Decision Audit opened in Herdr tab ${tab}.`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerTool({
		name: "decision_audit_open",
		label: "Open Decision Audit",
		description: "Open a completed JSON report in a new Herdr TUI tab connected to this Pi session.",
		parameters: Type.Object({ path: Type.String({ minLength: 1 }) }),
		async execute(_id, { path }, _signal, _update, ctx) {
			const tab = await open(path, ctx);
			return result(`Decision Audit opened in Herdr tab ${tab}.`);
		},
	});

	pi.registerTool({
		name: "decision_audit_reply",
		label: "Reply to Decision Audit note",
		description: "Optionally post an answer beside a delivered Decision Audit user note from this Pi session. Use the reviewId and noteId from the delivered message.",
		parameters: Type.Object({ reviewId: Type.String(), noteId: Type.String(), text: Type.String({ minLength: 1, maxLength: 4000 }) }),
		async execute(_id, { reviewId, noteId, text }) {
			const review = reviews.get(reviewId);
			if (!review) throw new Error("This Decision Audit review is not open in the source session.");
			return result(`Posted Decision Audit reply ${review.reply(noteId, text)}.`);
		},
	});

	pi.on("message_end", ({ message }) => {
		if (message.role !== "user") return;
		const { content } = message;
		const text = typeof content === "string" ? content
			: content.length === 1 && content[0].type === "text" ? content[0].text : undefined;
		if (text) for (const review of reviews.values()) review.accept(text);
	});
	pi.on("session_shutdown", async () => {
		generation++;
		const active = [...starting.values()];
		starting.clear();
		reviews.clear();
		await Promise.allSettled(active.map(async (pending) => (await pending).close()));
	});
}
