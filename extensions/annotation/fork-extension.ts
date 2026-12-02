import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	AGENT_TOOL_DEFINITION,
	agentEndpointFromEnv,
	callAgentEndpoint,
	formatAgentResult,
} from "./agent.ts";

export default function forkAnnotationTool(pi: ExtensionAPI): void {
	pi.registerTool({
		...AGENT_TOOL_DEFINITION,
		async execute(_toolCallId, params, signal) {
			const endpoint = agentEndpointFromEnv();
			if (!endpoint) throw new Error("This review turn has no annotation capability.");
			const result = await callAgentEndpoint(endpoint, params, signal);
			return { content: [{ type: "text", text: formatAgentResult(result) }], details: { result } };
		},
	});
}
