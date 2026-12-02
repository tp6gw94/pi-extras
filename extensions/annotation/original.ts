import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ReviewError } from "./review.ts";

type Dispatch = {
	sessionId: string;
	text: string;
	isCurrent: () => boolean;
	accepted: boolean;
	accept: () => void;
	reply?: string;
	finish: (result: string | ReviewError) => void;
};

export function createOriginalDelivery(pi: ExtensionAPI, { acceptanceTimeoutMs = 8000 } = {}) {
	const origin = new AsyncLocalStorage<Dispatch>();
	let active: Dispatch | undefined;
	let lifetime = 0;

	const observing = (ctx: ExtensionContext) => {
		const dispatch = active;
		if (!dispatch || origin.getStore() !== dispatch || ctx.sessionManager.getSessionId() !== dispatch.sessionId) return;
		if (!dispatch.isCurrent()) dispatch.finish(new ReviewError("Source session changed."));
		else return dispatch;
	};

	pi.on("message_end", ({ message }, ctx) => {
		const dispatch = observing(ctx);
		if (!dispatch) return;
		if (message.role === "user") {
			if (dispatch.accepted) {
				dispatch.finish(new ReviewError("Another user message interrupted this annotation turn."));
			} else {
				const content = message.content;
				let text: string | undefined;
				if (typeof content === "string") text = content;
				else if (content.length === 1 && content[0]?.type === "text") text = content[0].text;
				if (text === dispatch.text) dispatch.accept();
				else dispatch.finish(new ReviewError("Main Pi did not confirm receipt of the annotation."));
			}
		} else if (dispatch.accepted && message.role === "assistant") {
			dispatch.reply = message.stopReason === "stop" || message.stopReason === "length"
				? message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("")
				: undefined;
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		const dispatch = observing(ctx);
		if (!dispatch) return;
		if (event.aborted) dispatch.finish(new ReviewError("The annotation turn was aborted."));
		else if (dispatch.reply?.trim()) dispatch.finish(dispatch.reply);
		else dispatch.finish(new ReviewError("Main Pi returned no final reply for this annotation."));
	});

	pi.on("session_shutdown", (_event, ctx) => {
		lifetime++;
		if (active && active.sessionId === ctx.sessionManager.getSessionId()) active.finish(new ReviewError("Source session closed."));
	});

	return {
		hasPending: () => active !== undefined,
		prepare(ctx: ExtensionContext, prompt: { original: string; reply?: string }, isCurrent: () => boolean, onReceiptDelay?: (delayed: boolean) => void) {
			const sessionId = ctx.sessionManager.getSessionId();
			const preparedAt = lifetime;
			const checkSource = () => {
				if (preparedAt !== lifetime || !isCurrent() || ctx.sessionManager.getSessionId() !== sessionId) throw new ReviewError("Source session changed.");
				if (active || !ctx.isIdle() || ctx.hasPendingMessages()) throw new ReviewError("Main Pi is busy.");
			};
			checkSource();
			const text = `Annotation:\n${prompt.original}` + (prompt.reply === undefined ? "" : `\n\nFollow-up:\n${prompt.reply}`);
			return (signal: AbortSignal) => new Promise<string>((resolve, reject) => {
				checkSource();
				if (signal.aborted) throw new ReviewError("The annotation turn was aborted.");
				const abort = () => dispatch.finish(new ReviewError("The annotation turn was aborted."));
				const timer = setTimeout(() => onReceiptDelay?.(true), acceptanceTimeoutMs);
				const dispatch: Dispatch = {
					sessionId, text, isCurrent, accepted: false,
					accept() {
						dispatch.accepted = true;
						onReceiptDelay?.(false);
						clearTimeout(timer);
					},
					finish(result) {
						if (active !== dispatch) return;
						active = undefined;
						onReceiptDelay?.(false);
						clearTimeout(timer);
						signal.removeEventListener("abort", abort);
						if (typeof result === "string") resolve(result);
						else reject(result);
					},
				};
				active = dispatch;
				signal.addEventListener("abort", abort, { once: true });
				try {
					origin.run(dispatch, () => pi.sendUserMessage(text, { expandPromptTemplates: false }));
				} catch {
					dispatch.finish(new ReviewError("Main Pi could not send the annotation."));
				}
			});
		},
	};
}
