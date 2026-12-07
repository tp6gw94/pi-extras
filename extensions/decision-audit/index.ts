import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { openHerdrTab, resolveHerdr } from "../hunk-herdr/herdr.ts";
import { startReview } from "./review.ts";
import { workspaceSha } from "./workspace.ts";

const viewer = fileURLToPath(new URL("./view.mjs", import.meta.url));
const skill = fileURLToPath(new URL("./skills/pi-decision-audit/SKILL.md", import.meta.url));
const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

type Review = Awaited<ReturnType<typeof startReview>>;
type Latest = { sessionId: string; path: string; reviewKey: string; workspace?: string };
const latestType = "decision-audit/latest";
const subcommands = [
	{ value: "refresh", label: "refresh", description: "Run a new audit of the current task" },
	{ value: "load ", label: "load", description: "Open an existing report: load <filename>" },
];

function latest(ctx: ExtensionContext, reviewKey?: string): Latest | undefined {
	const sessionId = ctx.sessionManager.getSessionId();
	for (const entry of ctx.sessionManager.getBranch().slice().reverse()) {
		if (entry.type !== "custom" || entry.customType !== latestType) continue;
		const record = entry.data as Partial<Latest> | undefined;
		if (record?.sessionId === sessionId && typeof record.path === "string" && typeof record.reviewKey === "string"
			&& (reviewKey === undefined || record.reviewKey === reviewKey)) {
			return record as Latest;
		}
	}
}

async function loadReport(cwd: string, path: string) {
	const absolute = await realpath(resolve(cwd, path.replace(/^@/, "")));
	return { absolute, source: await readFile(absolute, "utf8") };
}

export default function (pi: ExtensionAPI) {
	const reviews = new Map<string, Review>();
	const starting = new Map<string, Promise<Review>>();
	const tabs = new Map<string, Promise<string>>();
	let generation = 0;

	pi.on("resources_discover", () => ({ skillPaths: [skill] }));

	async function open({ absolute, source }: Awaited<ReturnType<typeof loadReport>>, ctx: ExtensionContext) {
		const terminal = process.env.HC_TERMINAL_ID;
		if (!terminal) throw new Error("Open Decision Audit from a local Pi session in Herdr Desktop.");
		const active = generation;
		const assertActive = () => {
			if (active !== generation) throw new Error("The source Pi session ended while opening the report.");
		};
		const exec = (command: string, args: string[]) => pi.exec(command, args, { cwd: ctx.cwd, timeout: 15000 });
		const [herdr, workspace] = await Promise.all([
			resolveHerdr(exec, join(homedir(), ".local", "bin", "herdr-app")),
			workspaceSha(ctx.cwd, (args) => exec("git", ["--no-optional-locks", ...args])).catch(() => undefined),
		]);
		assertActive();
		const sessionId = ctx.sessionManager.getSessionId();
		const hash = createHash("sha256").update(JSON.stringify([sessionId, absolute, source])).digest("hex");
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
		const previous = latest(ctx);
		const recorded = previous?.reviewKey === hash ? previous : latest(ctx, hash);
		const baseline = recorded ? recorded.workspace : workspace;
		if (previous?.reviewKey !== hash) pi.appendEntry<Latest>(latestType, { sessionId, path: absolute, reviewKey: hash, workspace: baseline });
		review.setWorkspaceChanged(baseline !== undefined && workspace !== undefined && baseline !== workspace);
		const opened = (tabs.get(hash) ?? Promise.resolve(undefined)).catch(() => undefined).then((reuseTab) => openHerdrTab({
			run(args) { assertActive(); return exec(herdr, args); },
			terminal, cwd: ctx.cwd, name: "Decision Audit", reuseTab,
			argv: [process.execPath, viewer, review.snapshotPath, review.endpoint],
		}));
		tabs.set(hash, opened);
		const tab = await opened;
		assertActive();
		return tab;
	}

	pi.registerCommand("decision-audit-herdr", {
		description: "Open this Pi session's audit. Options: refresh | load <filename>.",
		getArgumentCompletions(prefix) {
			const matches = subcommands.filter(({ label }) => label.startsWith(prefix.trimStart()));
			return matches.length ? matches : null;
		},
		async handler(args, ctx) {
			const input = args.trim();
			if (input === "load") return ctx.ui.notify("Usage: /decision-audit-herdr load <filename>", "warning");
			const active = generation;
			const generate = () => {
				if (active !== generation) return;
				pi.sendUserMessage("/skill:pi-decision-audit Run a fresh audit of the current task and write the report to a new file.", {
					deliverAs: "followUp", expandPromptTemplates: true,
				});
			};
			try {
				if (!process.env.HC_TERMINAL_ID) throw new Error("Open Decision Audit from a local Pi session in Herdr Desktop.");
				if (input === "refresh") return generate();
				let report;
				if (input) {
					const path = input.replace(/^load\s+/, "").replace(/^(@?)(["'])(.*)\2$/, "$1$3");
					report = await loadReport(ctx.cwd, path);
				} else {
					const previous = latest(ctx);
					if (!previous) return generate();
					try { report = await loadReport(ctx.cwd, previous.path); }
					catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") return generate();
						throw error;
					}
				}
				if (active !== generation) return;
				const tab = await open(report, ctx);
				ctx.ui.notify(`Decision Audit opened in Herdr tab ${tab}.`, "info");
			} catch (error) {
				if (active === generation) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerTool({
		name: "decision_audit_open",
		label: "Open Decision Audit",
		description: "Open a completed JSON report in a Herdr TUI tab connected to this Pi session.",
		parameters: Type.Object({ path: Type.String({ minLength: 1 }) }),
		async execute(_id, { path }, _signal, _update, ctx) {
			const active = generation;
			const report = await loadReport(ctx.cwd, path);
			if (active !== generation) throw new Error("The source Pi session ended while opening the report.");
			const tab = await open(report, ctx);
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
		tabs.clear();
		await Promise.allSettled(active.map(async (pending) => (await pending).close()));
	});
}
