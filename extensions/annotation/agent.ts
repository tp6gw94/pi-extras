import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";

export const AGENT_TOOL_NAME = "annotate_review";
export const AGENT_ENDPOINT_URL = "PI_ANNOTATE_AGENT_URL";
export const AGENT_ENDPOINT_TOKEN = "PI_ANNOTATE_AGENT_TOKEN";
export const AGENT_TOKEN_HEADER = "x-annotate-agent-token";
export const MAX_AGENT_LIST_ITEMS = 40;
export const MAX_AGENT_LIST_NOTES = 40;
export const MAX_AGENT_PREVIEW_TEXT = 240;
export const MAX_AGENT_NOTE_TEXT = 300;
export const MAX_AGENT_AUTHORED_TEXT = 4000;
export const MAX_AGENT_LINE_TEXT = 512;
export const MAX_AGENT_INSPECT_LINES = 200;

export type AgentAuthor = { kind: "main" } | { kind: "fork"; threadId: string };

export const AGENT_TOOL_PARAMETERS = Type.Object({
	action: StringEnum(["list", "inspect", "add", "reply"] as const),
	itemId: Type.Optional(Type.String({ description: "Source item ID returned by action=list." })),
	line: Type.Optional(Type.Integer({ minimum: 1, description: "1-based raw line number inside the selected source item." })),
	offset: Type.Optional(Type.Integer({ minimum: 1, description: "First 1-based transcript item for action=list (defaults to the latest page), or first raw line for action=inspect." })),
	noteOffset: Type.Optional(Type.Integer({ minimum: 1, description: "First 1-based anchored note for action=list (defaults to the latest page)." })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_AGENT_INSPECT_LINES, description: "Maximum raw lines to return from action=inspect." })),
	expectedText: Type.Optional(Type.String({ description: "The exact, unclipped source line returned by action=inspect." })),
	lineVersion: Type.Optional(Type.String({ description: "The SHA-256 version returned by action=inspect for a clipped source line, used instead of expectedText." })),
	noteId: Type.Optional(Type.String({ description: "Anchored note ID returned by action=list, for action=reply." })),
	text: Type.Optional(Type.String({ maxLength: MAX_AGENT_AUTHORED_TEXT, description: "The new note or reply text." })),
});

export const AGENT_TOOL_DEFINITION = {
	name: AGENT_TOOL_NAME,
	label: "Annotate Review",
	description: "Inspect the reviewed source transcript and add an anchored note or reply for the human reviewer. This tool writes only to the bound Herdr review.",
	promptSnippet: "Inspect source items and anchored notes, then add a line-anchored note or reply to an anchored note in the bound review.",
	promptGuidelines: [
		"Use annotate_review when the review asks for a note on a specific original source line or a reply to an anchored review note.",
		"Inspect the chosen 1-based source line before adding a note. Pass its exact expectedText or, for a clipped line, its lineVersion from inspect.",
	],
	parameters: AGENT_TOOL_PARAMETERS,
};

export type AgentToolInput = Static<typeof AGENT_TOOL_PARAMETERS>;

export type AgentEndpoint = { url: string; token: string };

export interface SourceLine {
	number: number;
	start: number;
	end: number;
	text: string;
}

export function sourcePage(text: string, offset: number, limit: number) {
	const lines: SourceLine[] = [];
	for (let start = 0, number = 1; ; number++) {
		const newline = text.indexOf("\n", start);
		if (number >= offset && lines.length < limit) {
			const rawEnd = newline === -1 ? text.length : newline;
			const end = rawEnd > start && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
			lines.push({ number, start, end, text: text.slice(start, end) });
		}
		if (newline === -1) return { lines, totalLines: number };
		start = newline + 1;
	}
}

export function lineAt(text: string, number: number): SourceLine | undefined {
	return sourcePage(text, number, 1).lines[0];
}

export function agentEndpointFromEnv(env: NodeJS.ProcessEnv = process.env): AgentEndpoint | undefined {
	const url = env[AGENT_ENDPOINT_URL];
	const token = env[AGENT_ENDPOINT_TOKEN];
	return url && token ? { url, token } : undefined;
}

export async function callAgentEndpoint(endpoint: AgentEndpoint, input: AgentToolInput, signal?: AbortSignal): Promise<unknown> {
	const response = await fetch(endpoint.url, {
		method: "POST",
		headers: { "content-type": "application/json", [AGENT_TOKEN_HEADER]: endpoint.token },
		body: JSON.stringify(input),
		signal,
	});
	const payload: unknown = await response.json().catch(() => undefined);
	const error = payload && typeof payload === "object" && "error" in payload ? String(payload.error) : `Annotation request failed with HTTP ${response.status}.`;
	if (!response.ok) throw new Error(error);
	return payload;
}

export function formatAgentResult(value: unknown): string {
	return JSON.stringify(value, null, 2);
}
