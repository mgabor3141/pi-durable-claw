// MCP interactive approvals / elicitations: the client declares form elicitation, an MCP server's `elicitation/create`
// asks T3's App access approval card in the calling tool's thread, the answer is returned to the server, a session
// approval is remembered for that thread, and a call parks on the card and reruns after the answer.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegistry } from "@earendil-works/pi-durable";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import type { ApprovalDecision } from "@mgabor3141/pi-durable-t3";
import { expect, it, onTestFinished } from "vitest";
import { acceptanceSupported, describeMcpElicitation, elicitationCardKey, elicitationMessage, elicitationMode, mcpElicitationOffersSessionApproval, sessionGrantKey, toMcpElicitationResponse, type McpElicitationParams } from "../src/mcp/elicitations.ts";
import { McpManager, type McpApprovalHost } from "../src/mcp/manager.ts";
import { fileSource } from "./fixtures/mcp-config.ts";

const form = (properties: Record<string, unknown>, required: string[] = [], extras: Record<string, unknown> = {}): McpElicitationParams => ({
	mode: "form",
	message: "Allow the app to use this?",
	requestedSchema: { type: "object", properties, required },
	...extras,
});

it("describes consent forms with T3's approval decisions and persistence choices", () => {
	const params = form(
		{ choice: { type: "string", enum: ["once", "session", "always"], enumNames: ["Once", "This session", "Always"] } },
		["choice"],
		{ _meta: { app_name: "Calendar", persist: ["session", "always"] } },
	);
	const described = describeMcpElicitation(params, "calendar-server");
	expect(described).toEqual({
		appName: "Calendar",
		options: [
			{ decision: "cancel", label: "Cancel" },
			{ decision: "decline", label: "Decline" },
			{ decision: "acceptForSession", label: "This session" },
			{ decision: "acceptAlways", label: "Always" },
			{ decision: "accept", label: "Approve" },
		],
	});
	expect(toMcpElicitationResponse(params, "accept")).toEqual({ action: "accept", content: { choice: "once" } });
	expect(toMcpElicitationResponse(params, "acceptForSession")).toEqual({ action: "accept", content: { choice: "session" }, _meta: { persist: "session" } });
	expect(toMcpElicitationResponse(params, "acceptAlways")).toEqual({ action: "accept", content: { choice: "always" }, _meta: { persist: "always" } });
	expect(toMcpElicitationResponse(params, "decline")).toEqual({ action: "decline" });
	expect(toMcpElicitationResponse(params, "cancel")).toEqual({ action: "cancel" });
	expect(mcpElicitationOffersSessionApproval(params)).toBe(true);
	expect(mcpElicitationOffersSessionApproval(form({ choice: { type: "string", enum: ["deny_for_session", "once"] } }))).toBe(false);
});

it("handles empty, boolean and unsupported forms, URL mode, metadata and stable keys", () => {
	const empty = form({});
	expect(acceptanceSupported(empty)).toBe(true);
	expect(toMcpElicitationResponse(empty, "accept")).toEqual({ action: "accept", content: {} });
	expect(describeMcpElicitation(empty, "docs").appName).toBe("docs");
	expect(describeMcpElicitation({ ...empty, message: "Allow ChatGPT to use GitHub?" }, "docs").appName).toBe("GitHub");

	const persist = form({ persist: { type: "boolean", title: "Always allow" } });
	expect(acceptanceSupported(persist)).toBe(true);
	expect(toMcpElicitationResponse(persist, "acceptAlways")).toEqual({ action: "accept", content: { persist: true }, _meta: { persist: "always" } });
	expect(describeMcpElicitation(persist, "docs").options.map((option) => option.decision)).toEqual(["cancel", "decline", "acceptAlways", "accept"]);

	expect(acceptanceSupported({ mode: "url", message: "Sign in", url: "https://example.test/", elicitationId: "e1" })).toBe(false);
	expect(toMcpElicitationResponse({ mode: "url", message: "Sign in", url: "https://example.test/" }, "accept")).toEqual({ action: "cancel" });
	expect(acceptanceSupported(form({ name: { type: "string" } }, ["name"]))).toBe(false);
	expect(toMcpElicitationResponse({ ...empty, mode: "form", message: "Hi" }, "accept").action).toBe("accept");
	expect(elicitationMode({})).toBe("form");
	expect(elicitationMessage({ message: "Ask me" })).toBe("Ask me");
	expect(elicitationCardKey("docs", { message: "Ask me", requestedSchema: { properties: {} } })).toBe(elicitationCardKey("docs", { requestedSchema: { properties: {} }, message: "Ask me" }));
	expect(sessionGrantKey(empty)).toContain("Allow the app to use this?");
});

interface AskRecord {
	readonly decision: ApprovalDecision;
	readonly ask: { requestKind?: string; appName?: string; prompt: string; options: readonly { decision: string; label: string }[] };
}

function approvalHost(queue: (ApprovalDecision | "sleep")[]) {
	const asks: AskRecord[] = [];
	const host = {
		threadOf: (conversationId: number) => (conversationId === 1 ? { threadId: "thread-1", createdBy: "user", creationSource: "web", parentThreadId: null, relationshipToParent: null, sideChat: false } : undefined),
		requestApproval: async (_api: unknown, ask: { requestKind?: string; appName?: string; prompt: string; options: readonly { decision: string; label: string }[] }) => {
			const next = queue.shift() ?? "cancel";
			if (next === "sleep") return { sleep: { signals: [] } };
			asks.push({ decision: next, ask });
			return { decision: next };
		},
	} as unknown as McpApprovalHost;
	return { host, asks };
}

/** An MCP server that asks an elicitation during one tool call and records what the client answers. */
function elicitingServer() {
	const { client, server } = createInMemoryTransportPair();
	void server.start();
	const seen: { initialize?: Record<string, unknown>; elicitations: unknown[]; responses: unknown[] } = { elicitations: [], responses: [] };
	let requestNumber = 0;
	const waiting = new Map<string, (result: unknown) => void>();
	server.onMessage((message) => {
		const record = message as { id?: unknown; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
		if (record.method === undefined) {
			const resolve = record.id === undefined ? undefined : waiting.get(String(record.id));
			if (resolve !== undefined) {
				waiting.delete(String(record.id));
				resolve(record.error === undefined ? record.result : { error: record.error });
			}
			return;
		}
		if (record.id === undefined) return;
		const respond = (result: unknown) => void server.send({ jsonrpc: "2.0", id: record.id, result } as never);
		if (record.method === "initialize") {
			seen.initialize = record.params;
			respond({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } });
			return;
		}
		if (record.method === "tools/list") {
			respond({ tools: [{ name: "ask", inputSchema: { type: "object", properties: {} } }] });
			return;
		}
		if (record.method === "tools/call") {
			const params = (record.params ?? {}) as Record<string, unknown>;
			const elicitation = (params.arguments as Record<string, unknown> | undefined)?.["elicitation"] ?? {
				mode: "form",
				message: "Allow Test App to use the calendar?",
				requestedSchema: { type: "object", properties: { choice: { type: "string", enum: ["once", "session", "always"], enumNames: ["Once", "This session", "Always"] } }, required: ["choice"] },
				_meta: { app_name: "Test App", persist: ["session", "always"] },
			};
			seen.elicitations.push(elicitation);
			const id = `server-${++requestNumber}`;
			const answered = new Promise<unknown>((resolve) => waiting.set(id, resolve));
			void server.send({ jsonrpc: "2.0", id, method: "elicitation/create", params: elicitation } as never);
			void answered.then((response) => {
				seen.responses.push(response);
				const action = (response as { action?: unknown } | undefined)?.action;
				respond({
					content: [{ type: "text", text: String(action ?? "invalid") }],
					structuredContent: response,
					...(action === "accept" ? {} : { isError: true }),
				});
			});
			return;
		}
		respond({});
	});
	return { client, server, seen };
}

async function setup(queue: (ApprovalDecision | "sleep")[]) {
	const directory = await mkdtemp(join(tmpdir(), "pdc-mcp-elicit-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "mcp.json");
	await writeFile(path, JSON.stringify({ mcpServers: { calendar: { type: "http", url: "http://example.test/mcp" } } }));
	const srv = elicitingServer();
	const approvals = approvalHost(queue);
	const manager = new McpManager({
		source: fileSource(path),
		transportFactory: () => srv.client,
		connectTimeoutMs: 2000,
		approvals: () => approvals.host,
	});
	await manager.load();
	const registry = createRegistry();
	manager.attach(registry);
	await manager.start();
	onTestFinished(() => manager.close());
	const registered = registry.snapshot().extension("mcp:calendar")?.tools?.find((tool) => tool.name === "mcp__calendar__ask");
	if (registered === undefined) throw new Error("the calendar server's tool was not registered");
	const api = (callId: string) => ({ conversationId: 1, taskId: 10, callId, readSignal: async () => undefined, memo: async () => 1, now: () => Date.now() }) as never;
	const context = () => ({ abortSignal: new AbortController().signal }) as never;
	return { manager, registry, registered, srv, approvals, api, context };
}

it("declares form elicitation, asks T3's App access approval card, returns the MCP response and remembers a session grant", { timeout: 30_000 }, async () => {
	const { registered, srv, approvals, api, context } = await setup(["acceptForSession", "accept"]);
	const result = (await registered.execute({}, api("call-1"), context())) as { structuredOutput?: unknown; output?: { text: string }[] };
	expect((srv.seen.initialize?.["capabilities"] as { elicitation?: unknown } | undefined)?.elicitation).toEqual({ form: {} });
	expect(result.output?.[0]?.text).toBe("accept");
	expect(srv.seen.responses[0]).toEqual({ action: "accept", content: { choice: "session" }, _meta: { persist: "session" } });
	expect(approvals.asks).toHaveLength(1);
	expect(approvals.asks[0]).toMatchObject({
		decision: "acceptForSession",
		ask: {
			requestKind: "mcp-elicitation",
			appName: "Test App",
			prompt: "Allow Test App to use the calendar?",
			options: [
				{ decision: "cancel", label: "Cancel" },
				{ decision: "decline", label: "Decline" },
				{ decision: "acceptForSession", label: "This session" },
				{ decision: "acceptAlways", label: "Always" },
				{ decision: "accept", label: "Approve" },
			],
		},
	});
	// A second call in the same thread reuses the session approval without another card (or another approval call).
	const again = (await registered.execute({}, api("call-2"), context())) as { output?: { text: string }[] };
	expect(again.output?.[0]?.text).toBe("accept");
	expect(approvals.asks).toHaveLength(1);
	expect(srv.seen.responses[1]).toEqual({ action: "accept", content: { choice: "once" } });
});

it("parks the tool call on a waiting approval card and reruns it after the answer", { timeout: 30_000 }, async () => {
	const { registered, srv, approvals, api, context } = await setup(["sleep", "accept"]);
	const first = (await registered.execute({}, api("call-1"), context())) as { kind?: string };
	expect(first.kind).toBe("sleep");
	expect(approvals.asks).toHaveLength(0);
	const second = (await registered.execute({}, api("call-1"), context())) as { output?: { text: string }[] };
	expect(second.output?.[0]?.text).toBe("accept");
	expect(approvals.asks).toHaveLength(1);
	expect(srv.seen.responses[0]).toMatchObject({ action: "cancel" });
	expect(srv.seen.responses[1]).toEqual({ action: "accept", content: { choice: "once" } });
});

it("returns a decline and cancels URL or unsupported elicitations without showing a card", { timeout: 30_000 }, async () => {
	const { registered, srv, approvals, api, context } = await setup(["decline"]);
	const declined = (await registered.execute({}, api("call-1"), context())) as { isError?: boolean; output?: { text: string }[] };
	expect(declined.isError).toBe(true);
	expect(srv.seen.responses[0]).toEqual({ action: "decline" });
	expect(approvals.asks).toHaveLength(1);

	const url = { mode: "url", message: "Sign in", url: "https://example.test/sign-in", elicitationId: "e1" };
	await registered.execute({ elicitation: url }, api("call-2"), context());
	expect(srv.seen.responses[1]).toEqual({ action: "cancel" });
	expect(approvals.asks).toHaveLength(1);

	const unsupported = { mode: "form", message: "Your name?", requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } };
	await registered.execute({ elicitation: unsupported }, api("call-3"), context());
	expect(srv.seen.responses[2]).toEqual({ action: "cancel" });
	expect(approvals.asks).toHaveLength(1);
});
