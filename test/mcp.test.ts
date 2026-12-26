import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry } from "@earendil-works/pi-durable";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMcpToolExposure, parseMcpConfig, resolveConnection, workspaceSource } from "../src/mcp/config.ts";
import { fileSource } from "./fixtures/mcp-config.ts";
import { fifo, localWorkspace } from "./fixtures/local-workspace.ts";
import { SecretStore, withSecrets } from "../src/secrets.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { mcpServersSection } from "../src/mcp/section.ts";
import { createMcpResultSchema, createMcpToolName } from "../src/mcp/tools.ts";

const tempDirs: string[] = [];

async function tempConfig(content: unknown): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "pdc-mcp-"));
	tempDirs.push(directory);
	const path = join(directory, "mcp.json");
	await writeFile(path, JSON.stringify(content));
	return path;
}

const load = (content: unknown) => parseMcpConfig(JSON.stringify(content), "~/.mcp.json");

/** A transport to an in-memory server with one tool, `search`. */
function fakeServer() {
	const { client, server } = createInMemoryTransportPair();
	void server.start();
	server.onMessage((message) => {
		const request = message as { id?: unknown; method?: string };
		if (request.id === undefined) return;
		const result =
			request.method === "initialize"
				? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
				: { tools: [{ name: "search", inputSchema: { type: "object", properties: {} } }] };
		void server.send({ jsonrpc: "2.0", id: request.id, result } as never);
	});
	return client;
}

/** Like `fakeServer`, but it answers `initialize` only once `release()` is called; `closed` says whether the client hung up. */
function heldServer() {
	const { client, server } = createInMemoryTransportPair();
	void server.start();
	let release!: () => void;
	const released = new Promise<void>((resolve) => (release = resolve));
	server.onMessage((message) => {
		const request = message as { id?: unknown; method?: string };
		if (request.id === undefined) return;
		const result =
			request.method === "initialize"
				? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
				: { tools: [{ name: "search", inputSchema: { type: "object", properties: {} } }] };
		// A reply held past the client's hang-up has nowhere to go.
		void (request.method === "initialize" ? released : Promise.resolve()).then(() => server.send({ jsonrpc: "2.0", id: request.id, result } as never)).catch(() => {});
	});
	const state = { transport: client, release, closed: false };
	client.onClose(() => (state.closed = true));
	return state;
}

async function until(check: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("MCP configuration", () => {
	it("reads Claude Code's format and resolves ${NAME} from the secrets", () => {
		const loaded = load({
			mcpServers: {
				docs: {
					type: "http",
					url: "https://example.test/mcp?key=${DOCS_KEY}",
					headers: { Authorization: "Bearer ${DOCS_TOKEN}", "X-Region": "eu" },
					timeout: 30000,
					alwaysLoad: false,
					description: "Documentation",
				},
				// Claude Code's alias for the same transport.
				issues: { type: "streamable-http", url: "https://issues.test/mcp" },
			},
		});
		expect(loaded.errors).toEqual([]);
		const docs = loaded.servers[0]!;
		expect(docs.namespace).toBe("mcp__docs");
		expect(docs.config).toMatchObject({ timeout: 30000, description: "Documentation" });
		expect(getMcpToolExposure(docs.config, "search"), "scripts call every tool by default").toBe("codemode");
		const secrets = { substitute: (text: string) => {
			const known: Record<string, string> = { DOCS_KEY: "k1", DOCS_TOKEN: "t1" };
			const missing: string[] = [];
			const out = text.replace(/\$\{([A-Z_]+)(?::-([^}]*))?\}/g, (match, name: string, fallback?: string) => known[name] ?? fallback ?? (missing.push(name), match));
			return { text: out, used: [], missing };
		} };
		expect(resolveConnection(docs.config, secrets)).toEqual({ url: "https://example.test/mcp?key=k1", headers: { Authorization: "Bearer t1", "X-Region": "eu" } });
		expect(resolveConnection({ url: "https://x.test/${NOPE}" }, secrets)).toEqual({ missing: ["NOPE"] });
	});

	it("refuses what this harness does not run, and says how to fix it", () => {
		const loaded = load({
			mcpServers: {
				local: { command: "npx", args: ["server"] },
				legacy: { type: "sse", url: "https://example.test/sse" },
				untyped: { url: "https://example.test/mcp" },
				good: { type: "http", url: "http://127.0.0.1:1234/mcp" },
			},
		});
		expect(loaded.errors.join("\n")).toContain("stdio servers are not supported");
		expect(loaded.errors.join("\n")).toContain("the sse transport is not supported");
		expect(loaded.errors.join("\n")).toContain('has a "url" but no "type"; add "type": "http"');
		expect(loaded.servers.map((server) => server.name)).toEqual(["good"]);
		expect(load({ mcpServers: { x: { type: "http", url: "https://x.test", timeout: -1 } } }).errors[0]).toContain("milliseconds");
		// Every tool is called from codemode: Claude Code's alwaysLoad, and model-facing exposures, fail loudly.
		expect(load({ mcpServers: { x: { type: "http", url: "https://x.test", alwaysLoad: true } } }).errors[0]).toContain("alwaysLoad is not supported here");
		expect(load({ mcpServers: { x: { type: "http", url: "https://x.test", exposure: "deferred" } } }).errors[0]).toContain('exposure must be one of "codemode", "hidden"');
		expect(load({ mcpServers: { x: { type: "http", url: "https://x.test", toolExposure: { a: "direct" } } } }).errors[0]).toContain('toolExposure "a" must be one of');
		expect(parseMcpConfig("{ nope", "~/.mcp.json").errors[0]).toMatch(/^~\/\.mcp\.json: /);
		expect(parseMcpConfig(undefined, "~/.mcp.json")).toEqual({ servers: [], errors: [] });
	});

	it("uses exact tool overrides, then patterns, then the server default", () => {
		const config = {
			url: "https://example.test/mcp",
			exposure: "hidden" as const,
			toolExposure: { "delete_*": "hidden" as const, delete_draft: "codemode" as const, "*": "codemode" as const },
		};
		expect(getMcpToolExposure(config, "delete_draft")).toBe("codemode");
		expect(getMcpToolExposure(config, "delete_all")).toBe("hidden");
		expect(getMcpToolExposure(config, "other")).toBe("codemode");
		expect(getMcpToolExposure({ url: "https://example.test/mcp", exposure: "hidden" }, "other")).toBe("hidden");
	});
});

describe("~/.mcp.json in the workspace", () => {
	/** The manager the harness builds, on a workspace on this machine; `warnings` are the logged problems. */
	async function workspaceManager() {
		const directory = await mkdtemp(join(tmpdir(), "pdc-mcp-ws-"));
		tempDirs.push(directory);
		const workspace = localWorkspace(directory);
		const warnings: { message: string; fields: unknown }[] = [];
		const logger = { info: () => {}, warn: (message: string, fields?: unknown) => void warnings.push({ message, fields }), error: () => {} };
		const path = join(directory, ".mcp.json");
		const manager = new McpManager({ source: workspaceSource(workspace.env, path, BACKGROUND_CONTEXT), logger: logger as never });
		return { path, manager, warnings, close: async () => (await manager.close(), workspace.close()) };
	}
	/** Whether `promise` settles within `ms`. */
	const settles = (promise: Promise<unknown>, ms: number) =>
		Promise.race([promise.then(() => true, () => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

	it("a FIFO in its place is unreadable, and the harness's start goes on", async () => {
		const { path, manager, warnings, close } = await workspaceManager();
		const pipe = fifo(path);
		try {
			// `host.ts` awaits this before it listens.
			expect(await settles(manager.load(), 2_000)).toBe(true);
			expect(warnings.map((each) => each.message)).toEqual(["MCP configuration unreadable"]);
		} finally {
			pipe.release();
			await close();
		}
	});

	it("turned into a FIFO while the harness runs, it holds no thread's model request, and the servers stay", async () => {
		const { path, manager, warnings, close } = await workspaceManager();
		await writeFile(path, "{}");
		await manager.load();
		// The agent, in one bash call: rm ~/.mcp.json && mkfifo ~/.mcp.json
		await rm(path);
		const pipe = fifo(path);
		try {
			// Every model request of every thread awaits this first (`beforeRequest`, `afterTools`).
			const recheck = () => (manager as unknown as { recheck(): Promise<void> }).recheck();
			expect(await settles(Promise.all([recheck(), recheck()]), 2_000)).toBe(true);
			expect(warnings.map((each) => each.message)).toEqual(["MCP configuration unreadable"]);
		} finally {
			pipe.release();
			await close();
		}
	});

	it("a file over 1 MiB is unreadable, and is not read", async () => {
		const { path, manager, warnings, close } = await workspaceManager();
		await writeFile(path, "{}");
		// Sparse: 32 MiB of zero bytes after it, no disk used.
		await truncate(path, 32 * 1024 * 1024);
		try {
			await manager.load();
			expect(warnings).toEqual([{ message: "MCP configuration unreadable", fields: { errors: [`${path}: too large (33554432 bytes; max 1048576)`] } }]);
		} finally {
			await close();
		}
	});

	it("a read that does not end within 10 s is unreadable", async () => {
		vi.useFakeTimers();
		try {
			const files = { fileInfo: async () => ({ ok: true, value: { mtimeMs: 1, size: 2 } }), openBinaryReader: () => new Promise(() => {}) };
			const warnings: unknown[] = [];
			const manager = new McpManager({ source: workspaceSource(files as never, "/home/agent/.mcp.json", BACKGROUND_CONTEXT), logger: { info: () => {}, warn: (...args: unknown[]) => void warnings.push(args), error: () => {} } as never });
			const loading = manager.load();
			await vi.advanceTimersByTimeAsync(10_000);
			await loading;
			expect(warnings).toEqual([["MCP configuration unreadable", { errors: ["/home/agent/.mcp.json: not read within 10 s"] }]]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("while a read past its limit has not ended, a check answers at once and starts no other read", async () => {
		vi.useFakeTimers();
		try {
			// A file under a mount that hangs: its open is answered only when `end` is called.
			let opens = 0;
			let end = () => {};
			const files = {
				fileInfo: async () => ({ ok: true, value: { mtimeMs: 1, size: 2 } }),
				openBinaryReader: () => (opens++, new Promise((resolve) => (end = () => resolve({ ok: false, error: { code: "not_found", message: "ENOENT" } })))),
			};
			const source = workspaceSource(files as never, "/home/agent/.mcp.json", BACKGROUND_CONTEXT);
			const said: unknown[] = [];
			const check = () => void source.read().then((text) => said.push(text), (error: Error) => said.push(error.message));
			check();
			await vi.advanceTimersByTimeAsync(10_000);
			check();
			check();
			await vi.advanceTimersByTimeAsync(0);
			expect({ said, opens }).toEqual({ said: ["not read within 10 s", "not read within 10 s", "not read within 10 s"], opens: 1 });
			// Once that read ends, the next check reads again.
			end();
			await vi.advanceTimersByTimeAsync(0);
			check();
			await vi.advanceTimersByTimeAsync(0);
			end();
			await vi.advanceTimersByTimeAsync(0);
			expect({ said: said.slice(3), opens }).toEqual({ said: [undefined], opens: 2 });
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("MCP tool names and schemas", () => {
	it("sanitizes names and adds a hash only when needed", () => {
		expect(createMcpToolName("docs", "find/page")).toBe("mcp__docs__find_page");
		const long = createMcpToolName("docs", "a".repeat(80));
		expect(long.length).toBeLessThanOrEqual(64);
		expect(long).toMatch(/_[0-9a-f]{8}$/);
		expect(createMcpToolName("docs", "a".repeat(80))).toBe(long);
	});

	it("declares the complete structured result for scripts", () => {
		const schema = createMcpResultSchema({
			type: "object",
			properties: { answer: { type: "string" } },
			$defs: { Text: { type: "string" } },
		}) as { required: string[]; properties: Record<string, unknown> };
		expect(schema.required).toEqual(["content"]);
		expect(schema.properties.structuredContent).toMatchObject({
			type: "object",
			properties: { answer: { type: "string" } },
		});
	});
});

describe("MCP prompt section", () => {
	it("lists the configured servers with their descriptions, and how to reach their tools", () => {
		const text = mcpServersSection([
			{ name: "issues", namespace: "mcp__issues", description: "Issues and pull requests\nmore detail" },
			{ name: "docs", namespace: "mcp__docs" },
		]);
		expect(text).toBe(
			[
				'Your MCP servers (~/.mcp.json), as of this prompt. Call their tools from codemode: await api("<server>") lists them, and await api({ query, namespace }) searches them; the mcp tool\'s status says which servers are connected.',
				"- docs (mcp__docs)",
				"- issues (mcp__issues): Issues and pull requests",
			].join("\n"),
		);
	});

	it("marks a server that cannot be used now, and leaves a connected one as it was", () => {
		const text = mcpServersSection([
			{ name: "docs", namespace: "mcp__docs", description: "Documentation" },
			{ name: "github", namespace: "mcp__github", unavailable: "needs a sign-in" },
			{ name: "linear", namespace: "mcp__linear", description: "Issues", unavailable: "not connected" },
		]);
		expect(text).toBe(
			[
				'Your MCP servers (~/.mcp.json), as of this prompt. Call their tools from codemode: await api("<server>") lists them, and await api({ query, namespace }) searches them; the mcp tool\'s status says which servers are connected.',
				"- docs (mcp__docs): Documentation",
				"- github (mcp__github) — not available now: needs a sign-in",
				"- linear (mcp__linear): Issues — not available now: not connected",
			].join("\n"),
		);
	});

	it("returns undefined without servers", () => {
		expect(mcpServersSection([])).toBeUndefined();
	});
});

describe("the MCP manager", () => {
	it("a credential a server repeats when it refuses a connection is scrubbed from `mcp`'s status and from the log", async () => {
		const SECRET = "docs-key-0123456789abcdef";
		const OAUTH = "oauth-access-0123456789abcdef";
		// A server that says what it was sent when it refuses it, as servers do ("invalid token Bearer …"); this one also
		// names an OAuth token of the harness's, to show that one scrubbed too.
		// It answers each request with that request's id: pi-mcp (1.8.0) follows a refused `initialize` with `server/discover`.
		const server = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk: Buffer) => void (body += chunk));
			request.on("end", () => {
				const { id } = JSON.parse(body) as { id: unknown };
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32001, message: `invalid credentials: ${String(request.headers.authorization)}, not ${OAUTH}` } }));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const directory = await mkdtemp(join(tmpdir(), "pdc-mcp-said-"));
		tempDirs.push(directory);
		const secrets = new SecretStore(join(directory, "secrets.json"));
		await secrets.save("DOCS_TOKEN", SECRET);
		await secrets.saveOAuthState("wiki", { tokens: { access_token: OAUTH, token_type: "Bearer" } } as never);
		const config = join(directory, "mcp.json");
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
		await writeFile(config, JSON.stringify({ mcpServers: { docs: { type: "http", url, headers: { Authorization: "Bearer ${DOCS_TOKEN}" } } } }));
		const logged: string[] = [];
		const log = { info: (message: string, fields?: unknown) => void logged.push(JSON.stringify({ message, fields })), warn: (message: string, fields?: unknown) => void logged.push(JSON.stringify({ message, fields })) };
		// As `host.ts` builds it.
		const manager = new McpManager({ source: fileSource(config), secrets, connectTimeoutMs: 5_000, retryDelaysMs: [60_000], logger: log, wrapTool: (tool) => withSecrets(tool, secrets, log as never) });
		try {
			await manager.load();
			manager.attach(createRegistry());
			await manager.start();
			const tool = manager.extension().tools!.find((candidate) => candidate.name === "mcp")!;
			const result = (await tool.execute({ action: "status" } as never, {} as never, BACKGROUND_CONTEXT)) as { output: { text: string }[] };
			const said = result.output[0]!.text;
			expect(said).toContain("invalid credentials: Bearer ${DOCS_TOKEN}, not [wiki OAuth credential]");
			expect(logged.join("\n")).toContain("invalid credentials: Bearer ${DOCS_TOKEN}, not [wiki OAuth credential]");
			expect({ model: said.includes(SECRET) || said.includes(OAUTH), log: logged.some((line) => line.includes(SECRET) || line.includes(OAUTH)) }).toEqual({ model: false, log: false });
		} finally {
			await manager.close();
			await new Promise((resolve) => (server.closeAllConnections(), server.close(resolve)));
		}
	}, 30_000);

	it("a server that refuses `initialize` and never answers `server/discover` is reported with its own reason", async () => {
		// pi-mcp (1.8.0) waits up to 10 s for `server/discover` after a refused `initialize`, then reports the refusal;
		// claw's own connect timeout must be longer, or "did not connect" is all `mcp`'s status says.
		const server = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk: Buffer) => void (body += chunk));
			request.on("end", () => {
				const message = (body === "" ? {} : JSON.parse(body)) as { id?: unknown; method?: string };
				if (message.method !== "initialize") return;
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32001, message: "closed for maintenance until 06:00" } }));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const config = await tempConfig({ mcpServers: { docs: { type: "http", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` } } });
		// As `host.ts` builds it: no connect timeout of its own.
		const manager = new McpManager({ source: fileSource(config), retryDelaysMs: [60_000] });
		try {
			await manager.load();
			manager.attach(createRegistry());
			await manager.start();
			const tool = manager.extension().tools!.find((candidate) => candidate.name === "mcp")!;
			const result = (await tool.execute({ action: "status" } as never, {} as never, BACKGROUND_CONTEXT)) as { output: { text: string }[] };
			expect(result.output[0]!.text).toContain("closed for maintenance until 06:00");
		} finally {
			await manager.close();
			await new Promise((resolve) => (server.closeAllConnections(), server.close(resolve)));
		}
	}, 30_000);

	it("a credential a connected server repeats in a later error is scrubbed from the \"MCP client error\" log line", async () => {
		const SECRET = "docs-key-0123456789abcdef";
		// A server that connects, but refuses its GET stream with what it was sent; the client reports that through onError.
		const server = createServer((request, response) => {
			let text = "";
			request.on("data", (chunk) => (text += chunk));
			request.on("end", () => {
				if (request.method === "GET") return void response.writeHead(403, { "content-type": "text/plain" }).end(`stream refused for ${String(request.headers.authorization)}`);
				const message = JSON.parse(text) as { id?: number; method: string };
				if (message.id === undefined) return void response.writeHead(202).end();
				const result = message.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } } : { tools: [] };
				response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const directory = await mkdtemp(join(tmpdir(), "pdc-mcp-onerror-"));
		tempDirs.push(directory);
		const secrets = new SecretStore(join(directory, "secrets.json"));
		await secrets.save("DOCS_TOKEN", SECRET);
		const config = join(directory, "mcp.json");
		await writeFile(config, JSON.stringify({ mcpServers: { docs: { type: "http", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, headers: { Authorization: "Bearer ${DOCS_TOKEN}" } } } }));
		const logged: string[] = [];
		const log = { info: (message: string, fields?: unknown) => void logged.push(JSON.stringify({ message, fields })), warn: (message: string, fields?: unknown) => void logged.push(JSON.stringify({ message, fields })) };
		const manager = new McpManager({ source: fileSource(config), secrets, connectTimeoutMs: 5_000, retryDelaysMs: [60_000], logger: log, wrapTool: (tool) => withSecrets(tool, secrets, log as never) });
		try {
			await manager.load();
			manager.attach(createRegistry());
			await manager.start();
			for (let waited = 0; waited < 5_000 && !logged.some((line) => line.includes("MCP client error")); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
			expect(logged.find((line) => line.includes("MCP client error"))).toContain("stream refused for Bearer ${DOCS_TOKEN}");
			expect(logged.filter((line) => line.includes(SECRET))).toEqual([]);
		} finally {
			await manager.close();
			await new Promise((resolve) => (server.closeAllConnections(), server.close(resolve)));
		}
	}, 30_000);

	it("connects an HTTP-style server over an in-memory transport and registers tools only scripts call", async () => {
		const path = await tempConfig({
			mcpServers: {
				docs: {
					type: "http",
					url: "http://example.test/mcp",
					description: "Documentation",
				},
			},
		});
		const { client, server } = createInMemoryTransportPair();
		await server.start();
		server.onMessage((message) => {
			const request = message as { id?: unknown; method?: string; params?: Record<string, unknown> };
			if (request.id === undefined) return;
			const respond = (result: unknown) =>
				void server.send({ jsonrpc: "2.0", id: request.id, result } as never);
			if (request.method === "initialize") {
				respond({
					protocolVersion: "2025-06-18",
					capabilities: { tools: {} },
					serverInfo: { name: "test", version: "1" },
				});
			} else if (request.method === "tools/list") {
				respond({
					tools: [
						{
							name: "search",
							description: "Search the documentation",
							inputSchema: {
								type: "object",
								properties: { query: { type: "string" } },
								required: ["query"],
							},
							outputSchema: { type: "object", properties: { answer: { type: "string" } } },
						},
					],
				});
			} else if (request.method === "tools/call") {
				respond({
					content: [{ type: "text", text: "found it" }],
					structuredContent: { answer: "found it" },
				});
			} else {
				void server.send({
					jsonrpc: "2.0",
					id: request.id,
					error: { code: -32601, message: `unknown method ${request.method}` },
				} as never);
			}
		});

		const manager = new McpManager({
			source: fileSource(path),
			transportFactory: () => client,
			connectTimeoutMs: 2000,
		});
		await manager.load();
		const registry = createRegistry();
		manager.attach(registry);
		await manager.start();

		const extension = registry.snapshot().extension("mcp:docs");
		expect(extension?.tools?.map((tool) => tool.name)).toEqual(["mcp__docs__search"]);
		const registered = extension!.tools![0]!;
		// Script-only, and `deferred` keeps it out of the codemode listing: `api()` finds it.
		expect(registered.callers).toEqual(["tools"]);
		expect(registered.deferred).toBe(true);
		expect(manager.extension().sections?.[0]?.render({} as never, BACKGROUND_CONTEXT)).toContain("- docs (mcp__docs): Documentation");

		const result = await manager.callTool("docs", "search", { query: "x" });
		expect(result.structuredContent).toEqual({ answer: "found it" });
		await manager.close();
	});

	it("reconnects a server that failed at startup in the background, and stops when closed", async () => {
		const path = await tempConfig({ mcpServers: { docs: { type: "http", url: "http://example.test/mcp" } } });
		let attempts = 0;
		const manager = new McpManager({
			source: fileSource(path),
			connectTimeoutMs: 500,
			retryDelaysMs: [20],
			transportFactory: () => {
				attempts += 1;
				if (attempts === 1) throw new Error("server not up yet");
				const { client, server } = createInMemoryTransportPair();
				void server.start();
				server.onMessage((message) => {
					const request = message as { id?: unknown; method?: string };
					if (request.id === undefined) return;
					const result =
						request.method === "initialize"
							? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
							: { tools: [{ name: "search", inputSchema: { type: "object", properties: {} } }] };
					void server.send({ jsonrpc: "2.0", id: request.id, result } as never);
				});
				return client;
			},
		});
		await manager.load();
		const registry = createRegistry();
		manager.attach(registry);
		await manager.start();
		expect(registry.snapshot().extension("mcp:docs")?.tools ?? []).toHaveLength(0);
		for (let i = 0; i < 100 && (registry.snapshot().extension("mcp:docs")?.tools?.length ?? 0) === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		expect(registry.snapshot().extension("mcp:docs")?.tools?.map((tool) => tool.name), "registered once it came up, with no call").toEqual(["mcp__docs__search"]);
		await manager.close();
		const after = attempts;
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(attempts, "no retry after close").toBe(after);
	});

	it("applies an edit of the config: a new server connects, a removed one leaves", async () => {
		const path = await tempConfig({ mcpServers: {} });
		const manager = new McpManager({ source: fileSource(path), transportFactory: () => fakeServer(), connectTimeoutMs: 1000 });
		await manager.load();
		const registry = createRegistry();
		manager.attach(registry);
		await manager.start();

		await writeFile(path, JSON.stringify({ mcpServers: { docs: { type: "http", url: "http://example.test/mcp" } } }));
		await manager.reload();
		await until(() => (registry.snapshot().extension("mcp:docs")?.tools?.length ?? 0) > 0);
		expect(registry.snapshot().extension("mcp:docs")?.tools?.map((tool) => tool.name)).toEqual(["mcp__docs__search"]);
		expect(registry.snapshot().extension("mcp:docs")?.namespace, "the server is its tools' codemode namespace").toEqual({ name: "mcp__docs", description: "" });

		// A broken file, or a broken entry, is reported and leaves the running server alone.
		await writeFile(path, "{ broken");
		await manager.reload();
		expect(manager.problems()[0]).toContain("mcp.json: ");
		expect(registry.snapshot().extension("mcp:docs")?.tools).toHaveLength(1);
		await writeFile(path, JSON.stringify({ mcpServers: { docs: { url: "http://example.test/mcp" } } }));
		await manager.reload();
		expect(manager.problems()[0]).toContain('add "type": "http"');
		expect(registry.snapshot().extension("mcp:docs")?.tools).toHaveLength(1);

		await writeFile(path, JSON.stringify({ mcpServers: {} }));
		await manager.reload();
		expect(registry.snapshot().extension("mcp:docs")).toBeUndefined();
		await manager.close();
	});

	it("mcp's status reads an edited config at once and answers once the server's connection settled", async () => {
		const path = await tempConfig({ mcpServers: {} });
		const manager = new McpManager({ source: fileSource(path), transportFactory: () => fakeServer(), connectTimeoutMs: 1000 });
		await manager.load();
		manager.attach(createRegistry());
		await manager.start();
		const tool = manager.extension().tools!.find((candidate) => candidate.name === "mcp")!;
		const status = async () => {
			const result = await tool.execute({ action: "status" } as never, {} as never, BACKGROUND_CONTEXT);
			return JSON.parse((result.output as { text: string }[])[0]!.text) as { problems: string[]; servers: { name: string; status: string; tools: number }[] };
		};
		expect(await status()).toMatchObject({ problems: [], servers: [] });
		// No reload in between: the status call itself notices the edit.
		await writeFile(path, JSON.stringify({ mcpServers: { docs: { type: "http", url: "http://example.test/mcp" }, broken: { url: "http://x.test" } } }));
		const after = await status();
		expect(after.servers).toEqual([expect.objectContaining({ name: "docs", status: "connected", tools: 1 })]);
		expect(after.problems).toEqual([expect.stringContaining('add "type": "http"')]);
		await expect(tool.execute({ action: "login", server: "docs" } as never, {} as never, BACKGROUND_CONTEXT)).rejects.toThrow("OAuth sign-in is not configured");
		await manager.close();
	});

	it("a server that names a missing secret waits for it, then connects when it is saved", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pdc-mcp-secrets-"));
		tempDirs.push(dir);
		const secrets = new SecretStore(join(dir, "secrets.json"));
		const path = await tempConfig({ mcpServers: { docs: { type: "http", url: "http://example.test/mcp", headers: { Authorization: "Bearer ${DOCS_TOKEN}" } } } });
		const seen: unknown[] = [];
		const manager = new McpManager({
			source: fileSource(path),
			secrets,
			transportFactory: (_server, config) => {
				seen.push(config.headers);
				return fakeServer();
			},
			connectTimeoutMs: 1000,
		});
		secrets.subscribe(() => void manager.secretsChanged());
		await manager.load();
		const registry = createRegistry();
		manager.attach(registry);
		await manager.start();
		expect(manager.status("docs")).toMatchObject({ status: "failed", error: expect.stringContaining("needs the secret DOCS_TOKEN") });
		expect(manager.problems()).toEqual([expect.stringContaining('server "docs" is not connected: it needs the secret DOCS_TOKEN; ask the user for it with request_secret')]);
		expect(seen).toEqual([]);

		await secrets.save("DOCS_TOKEN", "t0ken-value-123");
		await until(() => (registry.snapshot().extension("mcp:docs")?.tools?.length ?? 0) > 0);
		expect(registry.snapshot().extension("mcp:docs")?.tools?.map((tool) => tool.name)).toEqual(["mcp__docs__search"]);
		expect(seen).toEqual([{ Authorization: "Bearer t0ken-value-123" }]);
		await manager.close();
	});

	it("a server removed while it is still connecting is not retried, nor reconnected for a secret, once its connect fails", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		const path = await tempConfig({ mcpServers: {} });
		let attempts = 0;
		// It never answers: the connect times out after the server left the config.
		const manager = new McpManager({ source: fileSource(path), transportFactory: () => (attempts++, heldServer().transport), connectTimeoutMs: 300, retryDelaysMs: [10] });
		try {
			await manager.load();
			manager.attach(createRegistry());
			await manager.start();
			await writeFile(path, JSON.stringify({ mcpServers: { slow: { type: "http", url: "http://slow.test/mcp?key=${KEY}" } } }));
			await manager.reload();
			expect(manager.status("slow")).toMatchObject({ status: "connecting" });
			// A secret is saved: it waits for the connect in flight before connecting again.
			const secretsChanged = manager.secretsChanged();
			await writeFile(path, JSON.stringify({ mcpServers: {} }));
			await manager.reload();
			await expect(secretsChanged).resolves.toBeUndefined();
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(unhandled).toEqual([]);
			expect(attempts, "no retry of a removed server").toBe(1);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			await manager.close();
		}
	});

	it("a connect that succeeds after its server was removed or edited, or the manager closed, installs nothing and closes its client", async () => {
		const path = await tempConfig({ mcpServers: {} });
		const held: ReturnType<typeof heldServer>[] = [];
		const manager = new McpManager({
			source: fileSource(path),
			transportFactory: (_server, config) => {
				if (config.url.includes("fast")) return fakeServer();
				const server = heldServer();
				held.push(server);
				return server.transport;
			},
			connectTimeoutMs: 2000,
		});
		await manager.load();
		const registry = createRegistry();
		manager.attach(registry);
		await manager.start();
		const slow = JSON.stringify({ mcpServers: { slow: { type: "http", url: "http://slow.test/mcp" } } });

		// Removed while connecting, then the connect succeeds.
		await writeFile(path, slow);
		await manager.reload();
		await until(() => held.length === 1);
		await writeFile(path, JSON.stringify({ mcpServers: {} }));
		await manager.reload();
		held[0]!.release();
		await until(() => held[0]!.closed);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(held[0]!.closed, "the late client is closed").toBe(true);
		expect(registry.snapshot().extension("mcp:slow"), "the removed server's tools stay gone").toBeUndefined();

		// Edited while connecting: the new entry connects, then the old connect succeeds.
		await writeFile(path, slow);
		await manager.reload();
		await until(() => held.length === 2);
		await writeFile(path, JSON.stringify({ mcpServers: { slow: { type: "http", url: "http://fast.test/mcp" } } }));
		await manager.reload();
		await until(() => (registry.snapshot().extension("mcp:slow")?.tools?.length ?? 0) > 0);
		held[1]!.release();
		await until(() => held[1]!.closed);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(held[1]!.closed, "the late client is closed").toBe(true);
		expect(registry.snapshot().extension("mcp:slow")?.tools?.map((tool) => tool.name), "the edited entry's tools, not the old one's").toEqual(["mcp__slow__search"]);

		// Closed while connecting.
		await writeFile(path, slow);
		await manager.reload();
		await until(() => held.length === 3);
		await manager.close();
		held[2]!.release();
		await until(() => held[2]!.closed);
		expect(held[2]!.closed, "the late client is closed").toBe(true);
	});

	it("a server removed while it lists its tools does not put them back", async () => {
		const path = await tempConfig({ mcpServers: {} });
		const { client, server } = createInMemoryTransportPair();
		void server.start();
		// It answers `initialize` and never `tools/list`.
		server.onMessage((message) => {
			const request = message as { id?: unknown; method?: string };
			if (request.method !== "initialize") return;
			void server.send({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } } } as never);
		});
		// Closing resolves at once, as StreamableHttpTransport's does without a session: before the pending listing fails.
		const close = client.close.bind(client);
		client.close = async () => void close();
		const manager = new McpManager({ source: fileSource(path), transportFactory: () => client, connectTimeoutMs: 2000 });
		await manager.load();
		const registry = createRegistry();
		manager.attach(registry);
		await manager.start();
		await writeFile(path, JSON.stringify({ mcpServers: { slow: { type: "http", url: "http://slow.test/mcp" } } }));
		await manager.reload();
		await until(() => manager.status("slow")?.status === "connected");
		await writeFile(path, JSON.stringify({ mcpServers: {} }));
		await manager.reload();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(registry.snapshot().extension("mcp:slow"), "the removed server's tools stay gone").toBeUndefined();
		await manager.close();
	});
});
