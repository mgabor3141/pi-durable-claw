// Long-term memory through Hindsight (`hindsight.ts`), against a fake Hindsight server that answers the endpoints the
// real client calls: recall for the message that opens a context (what the context does not hold yet), the memory step after each turn
// (notes the thread's own model writes, stored as the turn's document), and the tools. What the memory step sends a
// prefix-caching engine is in memory-prefix.test.ts.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it } from "vitest";
import { compactionExtension } from "../src/compaction.ts";
import { Hindsight, harnessMemoryHost, hindsightConfig, isChildThread } from "../src/hindsight.ts";
import { MEMORY_NOTES_CONTEXT, MEMORY_NOTES_NO_TOOLS } from "../src/prompts.ts";
import { object } from "../src/schema.ts";

type Seen = { method: string; path: string; auth?: string; body: Record<string, unknown> };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => void (await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))));

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return chunks.length === 0 ? {} : (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
}

/** A Hindsight server that answers `answers[path suffix]` and records every request. */
async function fakeHindsight(answers: Record<string, (seen: Seen) => { status?: number; json: unknown }>) {
	const seen: Seen[] = [];
	const server: Server = createServer(async (request, response) => {
		const entry: Seen = { method: request.method ?? "", path: request.url ?? "", body: await body(request), ...(request.headers.authorization === undefined ? {} : { auth: request.headers.authorization }) };
		seen.push(entry);
		const key = Object.keys(answers).find((suffix) => entry.path.endsWith(suffix) || entry.path.split("?")[0]!.endsWith(suffix));
		const answer = key === undefined ? { status: 404, json: { detail: "not found" } } : answers[key]!(entry);
		response.writeHead(answer.status ?? 200, { "content-type": "application/json" });
		response.end(JSON.stringify(answer.json));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
	const port = (server.address() as { port: number }).port;
	return { url: `http://127.0.0.1:${port}`, seen };
}

const log = () => {
	const warnings: string[] = [];
	const infos: [string, Record<string, unknown> | undefined][] = [];
	return { warnings, infos, log: { info: (message: string, fields?: Record<string, unknown>) => void infos.push([message, fields]), warn: (message: string) => void warnings.push(message) } };
};

describe("hindsightConfig", () => {
	it("is off without HINDSIGHT_URL, and a malformed setting fails loudly", () => {
		expect(hindsightConfig({})).toBeUndefined();
		expect(hindsightConfig({ HINDSIGHT_URL: "  " })).toBeUndefined();
		expect(hindsightConfig({ HINDSIGHT_URL: "http://hindsight:8888/" })).toEqual({ url: "http://hindsight:8888", bank: "claw" });
		expect(hindsightConfig({ HINDSIGHT_URL: "https://m.example", HINDSIGHT_BANK: "gabor", HINDSIGHT_API_KEY: "k" })).toEqual({ url: "https://m.example", bank: "gabor", apiKey: "k" });
		expect(() => hindsightConfig({ HINDSIGHT_URL: "hindsight:8888" })).toThrow(/http\(s\)/);
		expect(() => hindsightConfig({ HINDSIGHT_URL: "not a url" })).toThrow(/not a URL/);
		expect(() => hindsightConfig({ HINDSIGHT_URL: "http://h", HINDSIGHT_BANK: "a/b" })).toThrow(/HINDSIGHT_BANK/);
	});
});

describe("recall for a message", () => {
	/**
	 * A context after a compaction, as the harness derives it: the compaction's entry leads, and what it kept follows.
	 * It still holds entries 10 and 11; entry 10's message carries an earlier recall of `o-old`.
	 */
	const view = {
		head: { id: 12, conversationId: 1, kind: "pi.compaction", head: 10 },
		messages: [],
		contributions: [],
		entries: [
			{ id: 12, conversationId: 1, kind: "pi.compaction", head: 10 },
			{ id: 10, conversationId: 1, kind: "app.user", model: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "text", text: "<memories>\n- old\n</memories>", hidden: true, shownAs: { name: "memory_recall", input: {} }, data: { memories: ["o-old"] } }] }] },
			{ id: 11, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "hello" }] }] },
		],
	};
	const host = { context: async () => view as never, childThread: () => false };
	const fact = (lastEntry: number) => ({ id: `f${lastEntry}`, text: "a fact", metadata: { lastEntry: String(lastEntry) } });
	const request = (text: string, opensContext = true) => ({ threadId: "t", conversationId: 1 as never, text, opensContext, signal: new AbortController().signal });

	it("is the observations Hindsight keeps for the message, less those the context holds already; the row says how many", async () => {
		const server = await fakeHindsight({
			"/memories/recall": () => ({
				json: {
					results: [
						{ id: "o1", text: "The user prefers short answers.", type: "observation", mentioned_at: "2026-10-03T08:00:00Z", source_fact_ids: ["f3"], scores: { reranker: 0.8, final: 0.8 } },
						{ id: "o2", text: "Unrelated.", type: "observation", source_fact_ids: ["f3"], scores: { reranker: 0.005, final: 0.005 } },
						{ id: "o-old", text: "Recalled before.", type: "observation", source_fact_ids: ["f3"], scores: { reranker: 0.9, final: 0.9 } },
						{ id: "o3", text: "Said in this thread.", type: "observation", source_fact_ids: ["f11"], scores: { reranker: 0.5, final: 0.5 } },
						{ id: "o4", text: "The user\nlives in Budapest.", type: "observation", occurred_start: "2026-01-01T00:00:00Z", source_fact_ids: ["f11", "f4"], scores: { reranker: 0.4, final: 0.4 } },
						{ id: "o5", text: "No score.", type: "observation", scores: { reranker: null, final: 0.3 } },
					],
					source_facts: { f3: fact(3), f4: fact(4), f11: fact(11) },
				},
			}),
		});
		const { log: logger, infos } = log();
		const memory = new Hindsight({ url: server.url, bank: "gabor", apiKey: "secret-key" }, logger);
		memory.attach(host);
		const answer = await memory.recallFor(request(`what do I like? ${"x".repeat(2_000)}`));
		// The row: no query (it is the message above it) and nothing but what the model was given.
		expect(answer?.shownAs).toEqual({ name: "memory_recall", input: { memories: 4 } });
		expect(answer?.text).toBe(
			"<memories>\nRecalled from long-term memory for this message. They may be out of date or not apply; the conversation wins where they disagree.\n- [2026-10-03] The user prefers short answers.\n- Unrelated.\n- [2026-01-01] The user lives in Budapest.\n- No score.\n</memories>",
		);
		expect(answer?.data).toEqual({ memories: ["o1", "o2", "o4", "o5"] });
		// What was left out and why is in the log, with how long the search took.
		expect(infos).toEqual([["memory: recalled for a message", { threadId: "t", ms: expect.any(Number), memories: 4, recalledEarlierStillInContext: 1, drawnFromTurnsStillInContext: 1 }]]);
		const [recall] = server.seen;
		expect(recall).toMatchObject({ method: "POST", path: "/v1/default/banks/gabor/memories/recall", auth: "Bearer secret-key" });
		expect((recall!.body.query as string).length).toBe(800);
		// What is relevant is Hindsight's to say: it is asked to drop what its decision model judges no help.
		expect(recall!.body).toMatchObject({ types: ["observation"], max_tokens: 1024, budget: "mid", rerank: { prune: true }, include: { source_facts: {} } });
	});

	it("is nothing when nothing new is recalled or the message is empty, and says so when memory cannot be searched", async () => {
		let status = 200;
		const server = await fakeHindsight({
			"/memories/recall": () => ({ status, json: status === 200 ? { results: [{ id: "o-old", text: "Recalled before.", type: "observation", scores: { reranker: 0.9 } }] } : { detail: "database is down" } }),
		});
		const { log: logger, warnings } = log();
		const memory = new Hindsight({ url: server.url, bank: "b" }, logger);
		memory.attach(host);
		const ask = (text: string) => memory.recallFor(request(text));
		expect(await ask("hello")).toBeUndefined();
		expect(await ask("   ")).toBeUndefined();
		expect(server.seen).toHaveLength(1);
		status = 500;
		const failed = await ask("hello");
		expect(failed?.text).toMatch(/^<memories>\nLong-term memory could not be searched for this message: .*database is down/);
		expect(failed?.shownAs).toEqual({ name: "memory_recall", input: { memories: 0 } });
		expect(warnings).toEqual(["memory: could not be searched for a message"]);
	});

	it("a message that does not open the context, and one in a child thread, are not searched for", async () => {
		const server = await fakeHindsight({ "/memories/recall": () => ({ json: { results: [{ id: "o1", text: "The user prefers short answers.", type: "observation" }] } }) });
		const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
		memory.attach(host);
		expect(await memory.recallFor(request("and what else?", false))).toBeUndefined();
		memory.attach({ ...host, childThread: () => true });
		expect(await memory.recallFor(request("Review commit ad187ea."))).toBeUndefined();
		expect(server.seen).toEqual([]);
	});
});

/** A harness on a faux provider, with claw's compaction and `extensions`; `say` sends a message as the bridge stores one. */
async function harnessWith(extensions: Parameters<ReturnType<typeof createRegistry>["install"]>[0][]) {
	const dir = await mkdtemp(join(tmpdir(), "claw-hindsight-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	const registry = createRegistry();
	for (const extension of extensions) registry.install(extension);
	const faux = fauxProvider({ provider: "faux" });
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "durable.db")), { models, registry, env: () => new NodeExecutionEnv({ cwd: dir }) }, ctx);
	cleanups.push(() => harness.close(ctx));
	const conversation = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: faux.models[0]!.id } } });
	const say = async (text: string) => {
		await conversation.submit({ type: "write", entry: { kind: "app.user", model: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }] } }, ctx);
		await conversation.submit({ type: "continue" }, ctx);
		await conversation.waitForIdle(ctx);
	};
	return { harness, conversation, faux, say };
}

it("the first message after a compaction gets memories, whatever the compaction kept of the turns before it", { timeout: 60_000 }, async () => {
	const server = await fakeHindsight({ "/memories/recall": () => ({ json: { results: [{ id: "o1", text: "The user prefers short answers.", type: "observation" }] } }) });
	const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
	const { harness, conversation, faux, say } = await harnessWith([compactionExtension({})]);
	memory.attach(harnessMemoryHost(harness));
	// Turns long enough that the compaction has something to cut, and short ones that it keeps.
	faux.setResponses(Array.from({ length: 8 }, () => (context: { messages: readonly Message[] }) => fauxAssistantMessage(JSON.stringify(context.messages.at(-1)).includes("summar") ? "## Goal\nsummarized" : `ok ${"y".repeat(8_000)}`)));
	await say(`one ${"x".repeat(60_000)}`);
	await say(`two ${"x".repeat(60_000)}`);
	await say("three, short");
	await conversation.compact(undefined, ctx);
	await conversation.waitForIdle(ctx);
	await conversation.submit({ type: "write", entry: { kind: "app.user", model: [{ role: "user", content: [{ type: "text", text: "new topic" }], timestamp: Date.now() }] } }, ctx);
	// The model's context now: the summary first, then the turn the compaction kept, then the message. The bridge says
	// the message opens the context (`opensContext`), since nothing in it was given memories.
	const view = await conversation.context(ctx);
	expect(view.entries[0]!.kind).toBe("pi.compaction");
	expect(view.entries.slice(1).map((entry) => entry.kind), "the compaction kept turns, which lie between it and the message").toEqual(expect.arrayContaining(["app.user", "pi.assistant"]));
	expect(view.entries.at(-1)!.model?.[0]).toMatchObject({ role: "user", content: [{ type: "text", text: "new topic" }] });
	const answer = await memory.recallFor({ threadId: "t", conversationId: conversation.id, text: "new topic", opensContext: true, signal: new AbortController().signal });
	expect(answer?.text).toContain("- The user prefers short answers.");
	expect(server.seen.map((request) => request.body.query)).toEqual(["new topic"]);
});

it("a child thread is one an agent started for a task, not any thread an agent created", () => {
	expect(isChildThread({ relationshipToParent: "subagent" })).toBe(true);
	// A person's fork or side chat, a top-level thread, and the thread of a scheduled task the agent set up (created
	// as the agent, with no parent): all the user's business, with memory.
	expect(isChildThread({ relationshipToParent: "fork" })).toBe(false);
	expect(isChildThread({ relationshipToParent: null })).toBe(false);
	expect(isChildThread({ createdBy: "agent", creationSource: "scheduled_task", parentThreadId: null, relationshipToParent: null } as never)).toBe(false);
	expect(isChildThread(undefined)).toBe(false);
});

it("a child thread writes no notes: no memory step is sent for it", { timeout: 60_000 }, async () => {
	const server = await fakeHindsight({ "/memories": () => ({ json: { success: true, bank_id: "b", items_count: 1, async: true } }) });
	const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
	const { harness, conversation, faux } = await harnessWith([memory.extension()]);
	let child = true;
	memory.attach(harnessMemoryHost(harness, () => child));
	let steps = 0;
	const notes = () => (steps++, fauxAssistantMessage("The user wants a review of every branch."));
	const turn = async (text: string, answer: string) => {
		faux.setResponses([fauxAssistantMessage(answer), notes]);
		await conversation.submit({ type: "input", content: text }, ctx);
		await conversation.waitForIdle(ctx);
		await memory.settled();
	};
	// A child's turn: its "user" is the agent that prompted it, and its report is what its parent remembers from.
	await turn("Review commit ad187ea; never commit to the branch.", "APPROVE.");
	expect(steps).toBe(0);
	expect(server.seen).toEqual([]);
	// The same turn in a thread a person started is asked about, and stored.
	child = false;
	await turn("Review every branch before it lands, please.", "I will.");
	expect(steps).toBe(1);
	expect(server.seen.map((request) => request.path)).toEqual(["/v1/default/banks/b/memories"]);
});

it("after each turn, the thread is asked what to remember, nothing written to it; the notes, or nothing, are stored as the turn's document", { timeout: 60_000 }, async () => {
	let status = 200;
	const server = await fakeHindsight({ "/memories": () => ({ status, json: status === 200 ? { success: true, bank_id: "b", items_count: 1, async: true } : { detail: "full" } }) });
	const { log: logger, warnings } = log();
	const memory = new Hindsight({ url: server.url, bank: "b" }, logger);
	const dir = await mkdtemp(join(tmpdir(), "claw-hindsight-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	const registry = createRegistry();
	registry.install(defineExtension({ name: "tools", tools: [defineTool({ name: "look", description: "Look.", parameters: object({}), execute: async () => ({ output: [{ type: "text" as const, text: "a tool output" }] }) })] }));
	registry.install(memory.extension());
	const faux = fauxProvider({ provider: "faux" });
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "durable.db")), { models, registry, env: () => new NodeExecutionEnv({ cwd: dir }) }, ctx);
	cleanups.push(() => harness.close(ctx));
	memory.attach(harnessMemoryHost(harness));
	const conversation = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: faux.models[0]!.id } } });
	const asked: Message[][] = [];
	const notes = (text: string) => (context: { messages: readonly Message[] }) => {
		asked.push([...context.messages]);
		return fauxAssistantMessage(text);
	};
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("look", {}, { id: "c1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("I looked."),
		// The memory step: a tool call is turned down, then the notes.
		(context) => (asked.push([...context.messages]), fauxAssistantMessage([fauxToolCall("look", {}, { id: "c2" })], { stopReason: "toolUse" })),
		notes("The user likes tea."),
	]);
	await conversation.submit({ type: "input", content: [{ type: "text", text: "Look around." }, { type: "text", text: "<memories>\n- recalled\n</memories>", hidden: true }] as never }, ctx);
	await conversation.waitForIdle(ctx);
	await memory.settled();
	// The copy is the conversation as the model saw it, then the memory step's message; nothing was written to it.
	const prompt = asked[0]!.at(-1) as { role: string; content: { text: string }[] };
	expect(prompt.role).toBe("user");
	expect(prompt.content[0]!.text).toContain('from the message that begins "Look around."');
	expect(JSON.stringify(asked[0])).toContain("a tool output");
	expect(asked[1]!.slice(-2)).toMatchObject([{ role: "assistant", content: [{ type: "toolCall", id: "c2" }] }, { role: "toolResult", toolCallId: "c2", isError: true, content: [{ text: MEMORY_NOTES_NO_TOOLS }] }]);
	expect((await conversation.context(ctx)).messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "I looked." }] });
	const retains = () => server.seen.filter((request) => request.path === "/v1/default/banks/b/memories");
	expect(retains()).toHaveLength(1);
	const [item] = retains()[0]!.body.items as { content: string; document_id: string; context: string; metadata: Record<string, string> }[];
	expect(item!.content).toBe("The user likes tea.");
	expect(item!.context).toBe(MEMORY_NOTES_CONTEXT);
	expect(item!.document_id).toBe(`conversation-${conversation.id}-entry-${item!.metadata.firstEntry}`);
	expect(Number(item!.metadata.lastEntry)).toBeGreaterThan(Number(item!.metadata.firstEntry));
	expect(retains()[0]!.body.async).toBe(true);

	// Nothing worth remembering: nothing is stored.
	faux.setResponses([fauxAssistantMessage("Hi."), notes("NOTHING")]);
	await conversation.submit({ type: "input", content: "Hello." }, ctx);
	await conversation.waitForIdle(ctx);
	await memory.settled();
	expect(retains()).toHaveLength(1);

	// A run continued without a message (`/continue` after an undone step) starts at the agent's answer: the turn that
	// is remembered starts at the message it answers.
	await conversation.submit({ type: "write", entry: { kind: "app.user", model: [{ role: "user", content: "Which tea?", timestamp: Date.now() }] } }, ctx);
	const question = (await conversation.context(ctx)).entries.at(-1)!.id;
	asked.length = 0;
	faux.setResponses([fauxAssistantMessage("Green."), notes("The user asked which tea.")]);
	await conversation.submit({ type: "continue" }, ctx);
	await conversation.waitForIdle(ctx);
	await memory.settled();
	expect((asked[0]!.at(-1) as { content: { text: string }[] }).content[0]!.text).toContain('from the message that begins "Which tea?"');
	expect(retains()).toHaveLength(2);
	expect((retains()[1]!.body.items as { content: string; document_id: string }[])[0]).toMatchObject({ content: "The user asked which tea.", document_id: `conversation-${conversation.id}-entry-${question}` });

	// A failure to store is logged, never fatal.
	status = 500;
	faux.setResponses([fauxAssistantMessage("Noted."), notes("The user moved to Vienna.")]);
	await conversation.submit({ type: "input", content: "I moved." }, ctx);
	await conversation.waitForIdle(ctx);
	await memory.settled();
	expect(retains()).toHaveLength(3);
	expect(warnings).toEqual(["memory: a turn was not stored; the next answer's memory step asks about it"]);
});

it("the page tools list, search, read and create pages", async () => {
	const server = await fakeHindsight({
		"/knowledge-base/tree": () => ({ json: { nodes: [{ id: "p", name: "Profile" }] } }),
		"/knowledge-base/search": () => ({ json: { results: [{ id: "p", name: "Profile", score: 1 }], total: 1 } }),
		"/knowledge-base/pages/p": () => ({ json: { id: "p", name: "Profile", markdown: "# Profile\n\nGábor." } }),
		"/knowledge-base/pages": () => ({ json: { page_id: "p2", mental_model_id: "m2" } }),
	});
	const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
	const tool = (name: string) => memory.tools().find((candidate) => candidate.name === name)!;
	const run = async (name: string, args: unknown) => ((await tool(name).execute(args as never, {} as never, ctx)) as { output: { text: string }[] }).output[0]!.text;
	expect(await run("memory_pages_list", {})).toContain("Profile");
	expect(await run("memory_pages_search", { query: "profile" })).toContain("Profile");
	expect(await run("memory_pages_read", { pageId: "p" })).toBe("# Profile\n\nGábor.");
	expect(await run("memory_pages_create", { name: "Profile", sourceQuery: "Who is Gábor?" })).toContain("p2");
	expect(server.seen.map((request) => request.path.split("?")[0])).toEqual([
		"/v1/default/banks/b/knowledge-base/tree",
		"/v1/default/banks/b/knowledge-base/search",
		"/v1/default/banks/b/knowledge-base/pages/p",
		"/v1/default/banks/b/knowledge-base/pages",
	]);
});

it("the tools recall and reflect in the configured bank", async () => {
	const server = await fakeHindsight({
		"/memories/recall": () => ({ json: { results: [{ id: "1", text: "Likes tea.", mentioned_at: "2026-11-01T00:00:00Z" }] } }),
		"/memories": () => ({ json: { success: true, bank_id: "b", items_count: 1, async: true } }),
		"/reflect": () => ({ json: { text: "Probably tea." } }),
	});
	const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
	const tool = (name: string) => memory.tools().find((candidate) => candidate.name === name)!;
	const run = async (name: string, args: unknown) => ((await tool(name).execute(args as never, {} as never, ctx)) as { output: { text: string }[] }).output[0]!.text;
	expect(await run("memory_recall", { query: "drinks" })).toBe("- [2026-11-01] Likes tea.");
	expect(await run("memory_reflect", { query: "What would they drink?" })).toBe("Probably tea.");
	expect(server.seen.map((request) => request.path)).toEqual(["/v1/default/banks/b/memories/recall", "/v1/default/banks/b/reflect"]);
	// The tool searches observations only, and asks Hindsight to drop what is no help, as the recall that opens a context does.
	expect(server.seen[0]!.body).toMatchObject({ types: ["observation"], rerank: { prune: true } });
	expect(memory.tools().map((candidate) => candidate.callers)).toEqual(Array.from({ length: 9 }, () => ["tools"]));
});
