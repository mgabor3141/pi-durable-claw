/**
 * The `mcp-servers` system prompt section: the servers in ~/.mcp.json whose tools scripts can call, each with the
 * description its entry gives. It is rendered with the rest of the prompt and kept for the thread; when the prompt is
 * refreshed (`fixed-prompt.ts`) the section is rendered afresh from the manager's live state, so a server that cannot
 * be used now is marked as such. The `mcp` tool's status has the details.
 */

import { MCP_SERVERS_INTRO } from "../prompts.ts";

export interface McpServerSummary {
	readonly name: string;
	readonly namespace: string;
	readonly description?: string;
	/** Why the server cannot be used now ("needs a sign-in", "not connected"), when it cannot. */
	readonly unavailable?: string;
}

const MAX_DESCRIPTION_CHARS = 250;

function firstLine(text: string): string {
	const line = text.trim().split("\n", 1)[0]?.trim() ?? "";
	return line.length <= MAX_DESCRIPTION_CHARS ? line : `${line.slice(0, MAX_DESCRIPTION_CHARS - 1).trimEnd()}…`;
}

/** Render the section, or undefined without servers. */
export function mcpServersSection(servers: readonly McpServerSummary[]): string | undefined {
	if (servers.length === 0) return undefined;
	const lines = servers
		.toSorted((a, b) => a.name.localeCompare(b.name))
		.map((server) => {
			const description = server.description === undefined ? "" : firstLine(server.description);
			const availability = server.unavailable === undefined || server.unavailable === "" ? "" : ` — not available now: ${server.unavailable}`;
			return `- ${server.name} (${server.namespace})${description === "" ? "" : `: ${description}`}${availability}`;
		});
	return [MCP_SERVERS_INTRO, ...lines].join("\n");
}
