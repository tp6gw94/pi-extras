import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { AGENT_TOOL_DEFINITION, AGENT_TOOL_NAME, formatAgentResult } from "./agent.ts";
import { launchTab } from "./herdr-launch.ts";
import { childTurn } from "./native.ts";
import { createOriginalDelivery } from "./original.ts";
import { annotationsText, type Annotation } from "./quote.ts";
import { openReview, publishJson, ReviewError } from "./review.ts";
import { type AnnotateServer, type SessionBinding, preferredPort, SessionSwitchedError, startAnnotateServer } from "./server.ts";
import { buildSnapshot } from "./snapshot.ts";

const ACTIVE = Symbol.for("tp6gw94.pi-extras.annotation.server");

type GlobalWithServer = typeof globalThis & {
	[ACTIVE]?: { server: AnnotateServer; closeReview(): Promise<void>; handoff?: { adopt?: (server: AnnotateServer) => void } };
};
const store = globalThis as GlobalWithServer;

export async function newSessionWithAnnotation(
	ctx: ExtensionCommandContext,
	options?: Parameters<ExtensionCommandContext["newSession"]>[0],
): ReturnType<ExtensionCommandContext["newSession"]> {
	const slot = store[ACTIVE];
	if (!slot) return ctx.newSession(options);
	slot.handoff = {};
	slot.server.park();
	try {
		const result = await ctx.newSession(options);
		if (result.cancelled) slot.server.unpark();
		else if (slot.handoff.adopt) slot.handoff.adopt(slot.server);
		else slot.server.close("session");
		return result;
	} catch (error) {
		slot.server.close("session");
		throw error;
	} finally {
		delete slot.handoff;
	}
}

export interface AnnotationDeps {
	env?: NodeJS.ProcessEnv;
	longPollMs?: number;
	refreshDelayMs?: number;
	sendReceiptTimeoutMs?: number;
	annotationDir?: string;
}

export default function annotation(pi: ExtensionAPI, deps: AnnotationDeps = {}): void {
	const env = deps.env ?? process.env;
	const refreshDelayMs = deps.refreshDelayMs ?? 30;
	const annotationDir = deps.annotationDir ?? join(getAgentDir(), "annotation");
	let mine: AnnotateServer | undefined;
	let starting: Promise<AnnotateServer> | undefined;
	let closeWhenStarted = false;

	const running = () => (mine && !mine.closed && store[ACTIVE]?.server === mine ? mine : undefined);

	const refresh = (ctx: ExtensionContext) => {
		const server = running();
		if (!server) return;
		try {
			if (ctx.sessionManager.getSessionId() !== server.sessionId) return;
			server.update(buildSnapshot(ctx.sessionManager.getBranch()).items);
		} catch {}
	};

	const refreshSoon = (ctx: ExtensionContext) => {
		if (!running()) return;
		setTimeout(() => refresh(ctx), refreshDelayMs).unref?.();
	};

	const prepareEditorAppend = (ctx: ExtensionContext, items: Annotation[]) => {
		const current = ctx.ui.getEditorText();
		const text = annotationsText(items, current);
		if (text === undefined) throw new Error("nothing to insert");
		return () => {
			ctx.ui.setEditorText(current + text);
			try {
				ctx.ui.notify(`annotate: appended ${items.length} annotation${items.length === 1 ? "" : "s"} to the editor`, "info");
			} catch {}
		};
	};

	const bind = (ctx: ExtensionContext): SessionBinding => {
		const sessionId = ctx.sessionManager.getSessionId();
		return {
			sessionId,
			items: buildSnapshot(ctx.sessionManager.getBranch()).items,
			isCurrent: () => {
				try {
					return ctx.sessionManager.getSessionId() === sessionId;
				} catch {
					return false;
				}
			},
		};
	};

	const setMainTool = (active: boolean) => {
		const tools = pi.getActiveTools();
		if (active && !tools.includes(AGENT_TOOL_NAME)) pi.setActiveTools([...tools, AGENT_TOOL_NAME]);
		else if (!active && tools.includes(AGENT_TOOL_NAME)) pi.setActiveTools(tools.filter((name) => name !== AGENT_TOOL_NAME));
	};

	const release = (server: AnnotateServer) => {
		if (store[ACTIVE]?.server === server) delete store[ACTIVE];
		if (mine === server) {
			mine = undefined;
			unpublish(nativeSource);
			setMainTool(false);
		}
	};

	const start = async (ctx: ExtensionContext): Promise<AnnotateServer> => {
		const previous = store[ACTIVE];
		if (previous && !previous.server.closed) {
			const closing = previous.closeReview();
			previous.server.close("replaced");
			await closing;
		}
		const server = await startAnnotateServer({
			...bind(ctx),
			onClose: () => release(server),
			port: preferredPort(env),
			longPollMs: deps.longPollMs,
		});
		mine = server;
		store[ACTIVE] = { server, closeReview };
		return server;
	};

	type NativeSource = {
		sessionId: string;
		controller: AbortController;
		owner?: ReturnType<typeof openReview>;
		registration?: string;
		launching?: Promise<void>;
	};
	type MainDispatch = { source: NativeSource; text: string; accept?: () => void };
	const mainDispatch = new AsyncLocalStorage<MainDispatch>();
	const original = createOriginalDelivery(pi, { acceptanceTimeoutMs: deps.sendReceiptTimeoutMs });
	let legacyPending: MainDispatch | undefined;
	let nativeSource: NativeSource | undefined;
	pi.registerTool({
		...AGENT_TOOL_DEFINITION,
		defaultActive: false,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const source = nativeSource;
			const server = running();
			if (!source?.owner || !server || source.sessionId !== server.sessionId || ctx.sessionManager.getSessionId() !== source.sessionId) {
				throw new Error("No active Herdr review is bound to this source session.");
			}
			const result = source.owner.agent({ kind: "main" })(params);
			return { content: [{ type: "text", text: formatAgentResult(result) }], details: { result } };
		},
	});
	function unpublish(source: NativeSource | undefined) {
		if (source?.registration) {
			rmSync(source.registration, { force: true });
			delete source.registration;
		}
	}

	async function closeReview() {
		const source = nativeSource;
		nativeSource = undefined;
		source?.controller.abort();
		unpublish(source);
		await source?.owner?.close();
	}

	const sourceFor = (ctx: ExtensionContext) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const source: NativeSource = nativeSource ??= { sessionId, controller: new AbortController() };
		if (source.sessionId !== sessionId) throw new SessionSwitchedError();
		return source;
	};

	const connect = async (ctx: ExtensionContext, source: NativeSource) => {
		const { sessionId, controller: { signal } } = source;
		let server = running();
		if (!server && !starting) {
			closeWhenStarted = false;
			starting = start(ctx).finally(() => { starting = undefined; });
		}
		server ??= await starting!;
		if (closeWhenStarted) server.close("end");
		if (signal.aborted || server.closed) return;
		if (server.sessionId !== sessionId) throw new SessionSwitchedError();
		const dir = join(annotationDir, "herdr", createHash("sha256").update(sessionId).digest("hex"));
		const isCurrent = () => !signal.aborted && running()?.sessionId === sessionId && ctx.sessionManager.getSessionId() === sessionId;
		const openOwner = () => {
			if (!isCurrent()) throw new ReviewError("Source session changed.");
			if (source.owner) return source.owner;
			source.owner = openReview(dir, {
				items: () => buildSnapshot(ctx.sessionManager.getBranch()).items,
				prepareDelivery: (items) => prepareEditorAppend(ctx, items),
				prepareOriginal: (prompt, onReceiptDelay) => {
					if (legacyPending) throw new ReviewError("Main Pi is busy.");
					return original.prepare(ctx, prompt, isCurrent, onReceiptDelay);
				},
				prepareSend: (text) => {
					if (!isCurrent()) throw new ReviewError("Source session changed.");
					if (original.hasPending() || !ctx.isIdle() || ctx.hasPendingMessages()) throw new ReviewError("Main Pi is busy.");
					return receiptSignal => {
						const dispatch: MainDispatch = { source, text };
						legacyPending = dispatch;
						let cleanup!: () => void;
						const accepted = new Promise<void>((resolve, reject) => {
							const abort = () => {
								cleanup();
								reject(receiptSignal.reason);
							};
							cleanup = () => {
								if (legacyPending === dispatch) legacyPending = undefined;
								delete dispatch.accept;
								receiptSignal.removeEventListener("abort", abort);
							};
							receiptSignal.addEventListener("abort", abort, { once: true });
							dispatch.accept = () => {
								cleanup();
								resolve();
							};
						});
						try {
							mainDispatch.run(dispatch, () => pi.sendUserMessage(text, { expandPromptTemplates: false }));
						} catch (error) {
							cleanup();
							throw error;
						}
						return accepted;
					};
				},
				sendReceiptTimeoutMs: deps.sendReceiptTimeoutMs,
				model: () => ctx.model,
				run: async (file, model, create, prompt, turnSignal, publication) => {
					const server = running();
					if (!server || !isCurrent()) throw new ReviewError("Source session changed.");
					if (prompt.destination === "new") return childTurn(ctx, file, model, create, prompt, turnSignal, publication);
					const request = source.owner!.agent({ kind: "fork", threadId: prompt.threadId ?? "" });
					const token = server.enableAgent(sessionId, request);
					return childTurn(ctx, file, model, create, prompt, turnSignal, publication, {
						url: `http://127.0.0.1:${server.port}/${encodeURIComponent(sessionId)}/api/agent`,
						token,
					}).finally(() => server.disableAgent(token));
				},
				reportPersistenceError: (message) => {
					try {
						ctx.ui.notify(message, "error");
					} catch {}
				},
			});
			setMainTool(true);
			return source.owner;
		};
		const token = server.enableReview(sessionId, body => openOwner().handle(body));
		const connection = { sessionId, port: server.port, token };
		const live = join(annotationDir, "live");
		mkdirSync(live, { recursive: true, mode: 0o700 });
		source.registration ??= join(live, `${randomUUID()}.json`);
		publishJson(source.registration, { ...connection, cwd: ctx.cwd, label: ctx.sessionManager.getSessionName?.() });
		return { dir, connection, openOwner };
	};

	const advertise = async (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui" || env.SSH_CONNECTION || env.SSH_TTY) return;
		try {
			await connect(ctx, sourceFor(ctx));
		} catch (error) {
			ctx.ui.notify(`Annotation could not publish this Pi: ${error instanceof Error ? error.message : error}`, "warning");
		}
	};

	pi.registerCommand("annotate-herdr", {
		description: "Open the annotation TUI in a local Herdr terminal tab",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			if (env.SSH_CONNECTION || env.SSH_TTY) return ctx.ui.notify("Herdr review requires a local Pi session.", "error");
			const source = sourceFor(ctx);
			const signal = source.controller.signal;
			source.launching ??= (async () => {
				const live = await connect(ctx, source);
				if (!live || signal.aborted) return;
				const { dir, connection, openOwner } = live;
				openOwner();
				setMainTool(true);
				publishJson(join(dir, "connection.json"), connection);
				const tabFile = join(dir, "tui-tab.json");
				let tab: string | undefined;
				try {
					const saved: unknown = JSON.parse(readFileSync(tabFile, "utf8"));
					if (typeof saved === "string") tab = saved;
				} catch (error) {
					if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				const selected = await launchTab(pi, ctx.cwd, annotationDir, signal, env.HC_TERMINAL_ID, tab);
				if (selected && !signal.aborted) publishJson(tabFile, selected);
			})().catch((error) => {
				if (!signal.aborted) throw error;
			}).finally(() => {
				source.launching = undefined;
			});
			await source.launching;
		},
	});

	pi.on("message_end", (event, ctx) => {
		const dispatch = mainDispatch.getStore();
		if (dispatch?.accept && dispatch.source === nativeSource && event.message.role === "user" && ctx.sessionManager.getSessionId() === dispatch.source.sessionId) {
			const accept = dispatch.accept;
			const content = event.message.content;
			let text: string | undefined;
			if (typeof content === "string") text = content;
			else if (content.length === 1 && content[0]?.type === "text") text = content[0].text;
			if (text === dispatch.text) {
				delete dispatch.accept;
				accept();
			}
		}
		refreshSoon(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		refreshSoon(ctx);
	});
	pi.on("session_compact", (_event, ctx) => {
		refreshSoon(ctx);
	});
	pi.on("agent_end", (_event, ctx) => {
		refreshSoon(ctx);
	});

	pi.on("session_start", (_event, ctx) => {
		const handoff = store[ACTIVE]?.handoff;
		if (!handoff) return advertise(ctx);
		handoff.adopt = (server) => {
			server.rebind({ ...bind(ctx), onClose: () => release(server) });
			mine = server;
			const active = store[ACTIVE];
			if (active?.server === server) active.closeReview = closeReview;
			void advertise(ctx);
		};
	});

	pi.on("session_shutdown", async () => {
		if (mine) {
			try {
				setMainTool(false);
			} catch {}
		}
		const source = nativeSource;
		nativeSource = undefined;
		source?.controller.abort();
		unpublish(source);
		const opening = starting;
		if (opening) closeWhenStarted = true;
		const server = mine;
		mine = undefined;
		if (source && server?.sessionId === source.sessionId) server.disableReview();
		const slot = store[ACTIVE];
		if (server && !server.closed && !(slot?.server === server && slot.handoff)) server.close("session");
		await Promise.all([source?.owner?.close(), source?.launching, opening?.catch(() => {})]);
	});
}
