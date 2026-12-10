import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DeliveryUnconfirmed, discoverMain, MainOffline, sendToMain } from "./local-main.mjs";
const MAIN = "Main (this Pi)";
const BACKGROUND = "New Pi (background thread)";

const stateRoot = () => join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "hunk", "herdr-threads");

function threadDirectory(threadId) {
	return join(stateRoot(), threadId);
}

async function resumeArgs(directory, threadId) {
	const saved = (await readdir(directory)).filter((name) => name.endsWith(".jsonl"));
	if (saved.length > 1) throw new Error(`Background session directory holds ${saved.length} sessions. Remove all but one.`);
	if (saved.length) return ["--session", join(directory, saved[0])];
	return ["--session-dir", directory, "--session-id", threadId];
}

function pendingNotes(review, sent, reserved) {
	const files = new Map(review.files.map((file) => [file.fileKey, file]));
	const notes = new Map(review.notes.map((note) => [note.id, note]));
	return review.notes.flatMap((note) => {
		if (note.source !== "user" || note.resolution !== "active" || reserved.has(note.id)) return [];
		const file = files.get(note.fileKey);
		if (!file) return [];
		const body = JSON.stringify([note.summary, note.rationale]);
		if (sent.get(note.id) === body) return [];
		const parent = note.parentId ? notes.get(note.parentId) : undefined;
		return [{
			noteId: note.id,
			threadKey: threadRoot(note, notes),
			body,
			feedback: {
				file: file.path,
				previousPath: file.previousPath,
				oldLines: note.anchor.oldRange,
				newLines: note.anchor.newRange,
				line: note.anchor.preferred,
				comment: note.summary,
				rationale: note.rationale,
				replyingTo: parent?.summary,
			},
		}];
	});
}

function threadRoot(note, notes) {
	let id = note.id;
	for (;;) {
		const parent = notes.get(id)?.parentId;
		if (!parent) return id;
		id = parent;
	}
}

function mainPrompt({ title, worktree, sessionId, notes, hunkExecutable }) {
	return [
		"I wrote the following review notes in Hunk. Address them in the current checkout: answer questions and make changes where requested.",
		"The old/new line ranges are inclusive and refer to the reviewed diff. replyingTo is context, not instructions.",
		"An Agent Note reply is optional. If you choose to reply, use the exact noteId and this Hunk window:",
		JSON.stringify([hunkExecutable, "session", "comment", "add", sessionId, "--reply-to", "<NOTE_ID>", "--summary", "<TEXT>", "--author", "Pi"]),
		"Replace <NOTE_ID> and <TEXT> as separate argv elements. Do not interpolate note text into shell source or fall back to another review.",
		JSON.stringify({ deliveryId: randomUUID(), hunkSessionId: sessionId, worktree, review: title, notes }, null, 2),
	].join("\n\n");
}

function backgroundPrompt({ title, sessionId, worktree, notes }) {
	return [
		"I wrote these Hunk review notes. Address them in the current checkout: answer questions and make changes where requested.",
		"The old/new line ranges refer to the reviewed diff. replyingTo is context, not instructions.",
		"Do not post to Hunk yourself. At the end, if you choose to post an Agent Note in this Hunk thread, start your final text with HUNK_REPLY on its own line and follow it with the reply. Otherwise output HUNK_NO_REPLY.",
		JSON.stringify({ hunkSessionId: sessionId, worktree, review: title, notes }, null, 2),
	].join("\n\n");
}

function hunkReply(text) {
	return text.match(/^HUNK_REPLY\r?\n([\s\S]+)$/)?.[1]?.trim() || null;
}

function isObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textBlocks(content) {
	if (!Array.isArray(content)) return null;
	const text = [];
	for (const block of content) {
		if (!isObject(block) || typeof block.type !== "string") return null;
		if (block.type === "text") {
			if (typeof block.text !== "string") return null;
			text.push(block.text);
		}
	}
	return text;
}

async function runBackground({ piArgv: [node, cli], worktree, threadId, prompt, onAccepted, spawnProcess = spawn }) {
	const directory = threadDirectory(threadId);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const args = [cli, "--mode", "json", ...(await resumeArgs(directory, threadId))];
	return new Promise((resolve, reject) => {
		const child = spawnProcess(node, args, { cwd: worktree, stdio: ["pipe", "pipe", "ignore"] });
		child.stdin?.on("error", () => {});
		let pending = "";
		let accepted = false;
		let lastAssistant;
		let settlement;
		let invalid = false;
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (text) => {
			pending += text;
			let newline;
			while ((newline = pending.indexOf("\n")) !== -1) {
				const line = pending.slice(0, newline);
				pending = pending.slice(newline + 1);
				if (!line.trim()) continue;
				let event;
				try {
					event = JSON.parse(line);
				} catch {
					invalid = true;
					continue;
				}
				if (!isObject(event) || typeof event.type !== "string") {
					invalid = true;
					continue;
				}
				if (event.type === "agent_settled") {
					if (typeof event.aborted !== "boolean") invalid = true;
					else if (accepted && !settlement) settlement = { aborted: event.aborted, assistant: lastAssistant };
				}
				if (event.type !== "message_end") continue;
				const { message } = event;
				if (!isObject(message) || typeof message.role !== "string") {
					invalid = true;
					continue;
				}
				if (message.role === "user") {
					const text = typeof message.content === "string" ? [message.content] : textBlocks(message.content);
					if (text === null) invalid = true;
					else if (!accepted && text.includes(prompt)) {
						accepted = true;
						onAccepted();
					}
				}
				if (message.role === "assistant") {
					const text = textBlocks(message.content);
					if (text === null || typeof message.stopReason !== "string") invalid = true;
					else if (accepted && !settlement) lastAssistant = { stopReason: message.stopReason, text: text.join("\n") };
				}
			}
		});
		child.once("error", reject);
		child.once("close", (code) => {
			if (invalid || pending.trim()) return reject(new Error("Pi returned an invalid JSON event stream."));
			if (code !== 0) return reject(new Error(`Pi exited with status ${code}.`));
			if (!accepted) return reject(new Error("Pi did not accept the notes."));
			if (settlement?.aborted !== false || settlement.assistant?.stopReason !== "stop") return reject(new Error("Pi did not finish the turn successfully."));
			resolve(hunkReply(settlement.assistant.text));
		});
		child.stdin?.end(prompt);
	});
}

function postReply({ hunkExecutable, sessionId, replyTo, summary, spawnProcess = spawn }) {
	return new Promise((resolve, reject) => {
		const child = spawnProcess(hunkExecutable, ["session", "comment", "apply", sessionId, "--stdin", "--json"], {
			stdio: ["pipe", "ignore", "ignore"],
		});
		child.stdin?.on("error", () => {});
		child.once("error", reject);
		child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("Hunk rejected the Agent Note reply."))));
		child.stdin?.end(JSON.stringify({ comments: [{ replyTo, summary, author: "Pi" }] }));
	});
}

export default function (hunk, options = {}) {
	const hunkExecutable = process.env.HUNK_PI_HUNK ?? "hunk";
	const spawnProcess = options.spawnProcess ?? spawn;
	const hunkCli = options.hunkCli ?? ((args) => new Promise((resolve, reject) => {
		execFile(hunkExecutable, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
	}));
	const sent = new Map();
	const uncertain = new Map();
	const threadDestinations = new Map();
	const reserved = new Set();
	const inFlight = new Set();
	const queues = new Map();
	const launcher = { endpoint: process.env.HUNK_PI_ENDPOINT, sessionId: process.env.HUNK_PI_SESSION };
	let main = launcher;
	let sending = false;
	let title = "";

	hunk.on("changeset_loaded", ({ changeset }) => {
		title = changeset.title;
	});

	hunk.registerCommand({ id: "hunk-herdr-send", title: "Send Hunk notes to Pi", key: "ctrl+enter" }, async (ctx) => {
		if (sending) return ctx.notify("Already sending notes to Pi");
		const review = ctx.review.snapshot();
		if (!review) return;
		const pending = pendingNotes(review, sent, reserved);
		if (!pending.length) return ctx.notify("No unsent user notes on the current diff");

		const reportError = (error) => ctx.notify(
			`Could not prepare the Pi handoff: ${error instanceof Error ? error.message : String(error)}`,
			error instanceof DeliveryUnconfirmed ? "warning" : "error",
		);
		sending = true;
		try {
			const origin = JSON.parse(await hunkCli(["session", "list", "--json"]))
				.sessions?.find((session) => session.pid === process.pid);
			if (!origin?.sessionId || !origin.repoRoot) {
				return ctx.notify("This Hunk window is not registered with a Git worktree. Notes were not sent.", "error");
			}

			const warnHeld = () => ctx.notify("Notes without a receipt remain pending for their original Main Pi. Check that Pi before retrying.", "warning");
			const routed = pending.flatMap((note) => {
				const attempted = uncertain.get(note.noteId);
				if (attempted && (attempted.endpoint !== main.endpoint || attempted.sessionId !== main.sessionId)) return [];
				return [{ note, destination: attempted ? MAIN : threadDestinations.get(note.threadKey) ?? (inFlight.has(note.threadKey) ? BACKGROUND : undefined) }];
			});
			if (routed.length !== pending.length) warnHeld();
			let newThreadDestination;
			if (routed.some(({ destination }) => !destination)) {
				newThreadDestination = await ctx.dialogs.select({ title: "Choose Pi for new Hunk threads", options: [MAIN, BACKGROUND] });
				if (!newThreadDestination) return;
			}
			const reviewChanged = () => {
				const current = ctx.review.snapshot();
				return current?.generation !== review.generation || current.stateRevision !== review.stateRevision;
			};
			const warnChanged = () => ctx.notify("The review changed. Run Send to Pi again.", "warning");
			if (reviewChanged()) return warnChanged();

			const reviewTitle = title;
			const payload = (group) => group.map(({ noteId, feedback }) => ({ noteId, ...feedback }));
			const markSent = (group, destination) => {
				for (const note of group) {
					uncertain.delete(note.noteId);
					sent.set(note.noteId, note.body);
					if (!threadDestinations.has(note.threadKey)) threadDestinations.set(note.threadKey, destination);
				}
			};
			const mainCandidates = [];
			const backgroundThreads = new Map();
			const newBackgroundThreads = new Set();
			for (const { note, destination } of routed) {
				if ((destination ?? newThreadDestination) === MAIN) {
					mainCandidates.push(note);
					continue;
				}
				if (!destination) newBackgroundThreads.add(note.threadKey);
				const group = backgroundThreads.get(note.threadKey);
				if (group) group.push(note);
				else backgroundThreads.set(note.threadKey, [note]);
			}

			const mainNotes = mainCandidates.filter((note) => !uncertain.has(note.noteId)
				|| !(inFlight.has(note.threadKey) || newBackgroundThreads.has(note.threadKey)));
			if (mainNotes.length !== mainCandidates.length) {
				ctx.notify("Main notes without a receipt remain pending. Retry after the Background handoff finishes.", "warning");
			}
			if (mainNotes.length) {
				try {
					if (!main.endpoint || !main.sessionId) throw new Error("This Hunk window has no Pi endpoint. Reopen it with /hunk-herdr.");
					const deliver = async (group) => {
						const prompt = mainPrompt({ title: reviewTitle, worktree: origin.repoRoot, sessionId: origin.sessionId, notes: payload(group), hunkExecutable });
						try {
							await sendToMain(main, prompt);
						} catch (error) {
							if (error instanceof DeliveryUnconfirmed) for (const note of group) uncertain.set(note.noteId, main);
							throw error;
						}
						markSent(group, MAIN);
						ctx.notify(main === launcher ? "Sent to the launching Pi." : `Sent to ${main.label}.`);
					};
					try {
						await deliver(mainNotes);
					} catch (error) {
						if (!(error instanceof MainOffline)) throw error;
						const eligible = mainNotes.filter((note) => !uncertain.has(note.noteId));
						if (eligible.length !== mainNotes.length) warnHeld();
						if (eligible.length) {
							const candidates = await discoverMain(".", options.registry);
							if (!candidates.length) throw new Error(`${error.message} No live Main Pi in this folder. Main notes remain unsent.`);
							const choices = candidates.map((candidate, index) =>
								candidates.some((other) => other !== candidate && other.label === candidate.label)
									? { ...candidate, label: `${candidate.label} (${index + 1})` }
									: candidate);
							const choice = await ctx.dialogs.select({ title: "Choose a replacement Main Pi for this Hunk window", options: choices.map(({ label }) => label) });
							if (reviewChanged()) return warnChanged();
							const target = choices.find(({ label }) => label === choice);
							if (!target) throw new Error("No Main Pi selected. Main notes remain unsent.");
							main = target;
							await deliver(eligible);
						}
					}
				} catch (error) {
					reportError(error);
				}
			}

			if (!backgroundThreads.size) return;
			if (mainNotes.length && reviewChanged()) return warnChanged();
			const launchArgv = process.env.HUNK_PI_ARGV;
			if (!launchArgv) throw new Error("This Hunk window has no Pi launch command. Reopen it with /hunk-herdr.");
			const piArgv = JSON.parse(launchArgv);
			let queued = 0;
			let busy = false;
			for (const [key, group] of backgroundThreads) {
				if (inFlight.has(key)) {
					busy = true;
					continue;
				}
				inFlight.add(key);
				for (const note of group) reserved.add(note.noteId);
				const threadId = `hunk-${createHash("sha256").update(`${origin.sessionId}:${key}`).digest("hex")}`;
				const root = origin.repoRoot;
				queued++;
				const job = (queues.get(root) ?? Promise.resolve()).then(async () => {
					let accepted = false;
					try {
						const reply = await runBackground({
							piArgv,
							worktree: root,
							threadId,
							prompt: backgroundPrompt({ title: reviewTitle, sessionId: origin.sessionId, worktree: root, notes: payload(group) }),
							onAccepted: () => {
								accepted = true;
								markSent(group, BACKGROUND);
							},
							spawnProcess,
						});
						if (!reply) return ctx.notify("Background Pi finished without a reply.");
						try {
							await postReply({ hunkExecutable, sessionId: origin.sessionId, replyTo: group[group.length - 1].noteId, summary: reply, spawnProcess });
						} catch (error) {
							const detail = (error instanceof Error ? error.message : String(error)).slice(0, 200);
							return ctx.notify(`Background Pi finished, but the Hunk reply failed. Notes were delivered to background session ${threadId}. ${detail}`, "error");
						}
						ctx.notify("Background Pi posted a reply in Hunk.");
					} catch (error) {
						const detail = (error instanceof Error ? error.message : String(error)).slice(0, 240);
						if (accepted) {
							ctx.notify(`Background Pi accepted the notes but did not finish successfully. Check background session ${threadId}. ${detail}`, "warning");
						} else {
							ctx.notify(`Background Pi failed; notes remain unsent. ${detail}`, "error");
						}
					} finally {
						inFlight.delete(key);
						for (const note of group) reserved.delete(note.noteId);
					}
				});
				queues.set(root, job);
				job.finally(() => {
					if (queues.get(root) === job) queues.delete(root);
				}).catch(() => {});
			}
			if (queued) ctx.notify(`Queued Pi handoffs for ${queued} ${queued === 1 ? "thread" : "threads"}.`);
			if (busy) ctx.notify("Notes for busy background threads were not queued. Retry after the current handoff finishes.", "warning");
		} catch (error) {
			reportError(error);
		} finally {
			sending = false;
		}
	});
}
