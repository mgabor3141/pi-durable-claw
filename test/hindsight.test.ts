// Long-term memory through Hindsight (`hindsight.ts`), against a fake Hindsight server that answers the endpoints the
// real client calls: recall for the message that opens a context, the memory step after each turn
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
import { catalogSection, summaryOf } from "../src/codemode-catalog.ts";
import { harnessExtensions, MEMORY_NAMESPACE } from "../src/harness.ts";
import { Hindsight, hindsightConfig, isChildThread, recallQuery } from "../src/hindsight.ts";
import { MEMORY_NOTES_CONTEXT, MEMORY_NOTES_NO_TOOLS, MEMORY_RETAIN_CONTEXT } from "../src/prompts.ts";
import { object } from "../src/schema.ts";
import { SecretStore } from "../src/secrets.ts";
import { structuredOf } from "./structured.ts";

/** pi-durable's own wrapper around a compaction's summary, which no prompt text of ours names. */
const COMPACTION_SUMMARY_PREFIX = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";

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

/** A compaction's summary as the model reads it, and as the bridge hands it over (`MessageContextRequest.summary`). */
const summarized = (goal: string) => `${COMPACTION_SUMMARY_PREFIX}## Goal\n${goal}\n\n## Constraints & Preferences\n- Tabs.\n\n## Progress\n### Done\n- [x] The row.\n</summary>`;

describe("what a message is searched for with", () => {
	it("is the message, cut at 800 characters and never through a pair; one too short to say anything is not searched for", () => {
		expect(recallQuery("  what do I like?  ", undefined)).toEqual({ query: "what do I like?", goal: false });
		expect(recallQuery(`what do I like? ${"x".repeat(2_000)}`, undefined)?.query).toBe(`what do I like? ${"x".repeat(784)}`);
		expect(recallQuery(`${"x".repeat(799)}😀 and more`, undefined)?.query, "not half an emoji").toBe("x".repeat(799));
		for (const short of ["ok", "yes", "hi!", "   ", ""]) expect(recallQuery(short, undefined), short).toBeUndefined();
		expect(recallQuery("do it", undefined)).toEqual({ query: "do it", goal: false });
	});

	it("after a compaction is what the conversation is about, then the message, in the same 800 characters", () => {
		const summary = summarized("1. Simplify claw's memory:\n   recall once a context.\n2. Keep the bridge at parity with T3.");
		expect(recallQuery("ok, go on", summary)).toEqual({ query: "Prior context:\n\n1. Simplify claw's memory: recall once a context. 2. Keep the bridge at parity with T3.\n\nok, go on", goal: true });
		// The message is kept whole; the goal takes the room that is left, or none when there is too little.
		const long = recallQuery("m".repeat(400), summarized("g".repeat(2_000)))!;
		expect(long.query).toHaveLength(800);
		expect(long.query.endsWith(`\n\n${"m".repeat(400)}`)).toBe(true);
		expect(recallQuery("m".repeat(750), summary)).toEqual({ query: "m".repeat(750), goal: false });
		// A message with no text of its own (an image) is searched for with the goal alone.
		expect(recallQuery("", summary)?.query).toBe("Prior context:\n\n1. Simplify claw's memory: recall once a context. 2. Keep the bridge at parity with T3.");
		// A summary that names no goal adds nothing, and a short message then waits as it would without one.
		expect(recallQuery("ok", `${COMPACTION_SUMMARY_PREFIX}Some notes.\n</summary>`)).toBeUndefined();
	});
});

describe("recall for a message", () => {
	const request = (text: string, more: { opensContext?: boolean; summary?: string } = {}) => ({ threadId: "t", conversationId: 1 as never, text, opensContext: true, ...more, signal: new AbortController().signal });

	it("is the observations Hindsight gives for the message that opens a context, then the wiki's pages by name; the row says how many", async () => {
		const server = await fakeHindsight({
			// Folders are a path to their pages; an empty folder is not a page.
			"/knowledge-base/tree": () => ({
				json: {
					roots: [
						{ id: "f1", kind: "folder", name: "People", children: [{ id: "p1", kind: "page", name: "Gábor", description: "Who is Gábor?" }, { id: "f2", kind: "folder", name: "Empty", children: [] }] },
						{ id: "p2", kind: "page", name: "claw's memory", description: "How does claw remember?" },
					],
				},
			}),
			"/memories/recall": () => ({
				json: {
					results: [
						{ id: "o1", text: "The user prefers short answers.", type: "observation", mentioned_at: "2026-10-03T08:00:00Z" },
						{ id: "o4", text: "The user\nlives in Budapest.", type: "observation", occurred_start: "2026-01-01T00:00:00Z" },
						{ id: "o5", text: "No date.", type: "observation" },
					],
				},
			}),
		});
		const { log: logger, infos } = log();
		const memory = new Hindsight({ url: server.url, bank: "gabor", apiKey: "secret-key" }, logger);
		const answer = await memory.recallFor(request(`what do I like? ${"x".repeat(2_000)}`));
		// All that Hindsight gave, as it gave it: the bridge asks only when the context holds no memories, so nothing here
		// can be in the context already. The row: no query (it is the message above it) and what the model was given.
		expect(answer).toEqual({
			text: [
				"<memories>",
				"Recalled from long-term memory for this message. They may be out of date or not apply; the conversation wins where they disagree. When one proves wrong or out of date, store the correction with tools.memory_retain.",
				"- [2026-10-03] The user prefers short answers.",
				"- [2026-01-01] The user lives in Budapest.",
				"- No date.",
				"",
				"Your memory wiki has these pages; tools.memory_pages_search finds the ones on a topic, and tools.memory_pages_read gives one in full:",
				"- People/Gábor",
				"- claw's memory",
				"</memories>",
			].join("\n"),
			shownAs: { name: "memory_recall", input: { memories: 3, pages: 2 } },
		});
		expect(infos).toEqual([["memory: recalled for a message", { threadId: "t", ms: expect.any(Number), memories: 3, pages: 2 }]]);
		expect(server.seen.map((seen) => seen.path.split("/").at(-1)).sort()).toEqual(["recall", "tree"]);
		const recall = server.seen.find((seen) => seen.path.endsWith("/recall"));
		expect(recall).toMatchObject({ method: "POST", path: "/v1/default/banks/gabor/memories/recall", auth: "Bearer secret-key" });
		expect((recall!.body.query as string).length).toBe(800);
		// What is relevant is Hindsight's to say (it is asked to drop what its decision model judges no help), and
		// nothing is asked for that is not used: no source facts, no entities.
		expect(recall!.body).toMatchObject({ types: ["observation"], max_tokens: 1024, budget: "mid", rerank: { prune: true }, include: { entities: null } });
		expect(Object.keys(recall!.body.include as object)).toEqual(["entities"]);
	});

	it("after a compaction is searched for with the summary's goal and the message", async () => {
		const server = await fakeHindsight({ "/knowledge-base/tree": () => ({ json: { roots: [] } }), "/memories/recall": () => ({ json: { results: [{ id: "o1", text: "The user wants recall once a context.", type: "observation" }] } }) });
		const { log: logger, infos } = log();
		const memory = new Hindsight({ url: server.url, bank: "b" }, logger);
		const answer = await memory.recallFor(request("ok", { summary: summarized("Simplify claw's memory.") }));
		expect(answer?.shownAs).toEqual({ name: "memory_recall", input: { memories: 1, pages: 0 } });
		// A wiki without pages is said too: it is the agent's to start.
		expect(answer?.text.endsWith("- The user wants recall once a context.\n\nYour memory wiki has no pages yet.\n</memories>")).toBe(true);
		expect(server.seen.flatMap((seen) => (seen.path.endsWith("/recall") ? [seen.body.query] : []))).toEqual(["Prior context:\n\nSimplify claw's memory.\n\nok"]);
		expect(infos).toEqual([["memory: recalled for a message", { threadId: "t", ms: expect.any(Number), memories: 1, pages: 0, goal: true }]]);
	});

	it("is nothing when nothing is recalled, and says so when memory cannot be searched", async () => {
		let status = 200;
		const server = await fakeHindsight({
			"/knowledge-base/tree": () => ({ json: { roots: [{ id: "p", kind: "page", name: "Profile" }] } }),
			"/memories/recall": () => ({ status, json: status === 200 ? { results: [] } : { detail: "database is down" } }),
		});
		const { log: logger, warnings } = log();
		const memory = new Hindsight({ url: server.url, bank: "b" }, logger);
		// Nothing recalled gives no block, though the wiki has a page: the next message is searched for, and gets both.
		expect(await memory.recallFor(request("hello"))).toBeUndefined();
		expect(server.seen.filter((seen) => seen.path.endsWith("/recall"))).toHaveLength(1);
		status = 500;
		const failed = await memory.recallFor(request("hello"));
		expect(failed?.text).toMatch(/^<memories>\nLong-term memory could not be searched for this message: .*database is down/);
		expect(failed?.shownAs).toEqual({ name: "memory_recall", input: { memories: 0 } });
		expect(warnings).toEqual(["memory: could not be searched for a message"]);
	});

	it("the memories go without the wiki when its pages cannot be listed, and a long wiki is named up to 50 pages", async () => {
		let pages: "down" | number = "down";
		const server = await fakeHindsight({
			"/knowledge-base/tree": () => (pages === "down" ? { status: 500, json: { detail: "no wiki today" } } : { json: { roots: Array.from({ length: pages }, (_, index) => ({ id: `p${index}`, kind: "page", name: `Page ${index + 1}` })) } }),
			"/memories/recall": () => ({ json: { results: [{ id: "o1", text: "The user prefers short answers.", type: "observation" }] } }),
		});
		const { log: logger, warnings } = log();
		const memory = new Hindsight({ url: server.url, bank: "b" }, logger);
		const without = await memory.recallFor(request("what do I like?"));
		expect(without?.shownAs).toEqual({ name: "memory_recall", input: { memories: 1 } });
		expect(without?.text.endsWith("- The user prefers short answers.\n</memories>")).toBe(true);
		expect(warnings).toEqual(["memory: the wiki's pages could not be listed for a message"]);
		pages = 53;
		const long = await memory.recallFor(request("what do I like?"));
		expect(long?.shownAs).toEqual({ name: "memory_recall", input: { memories: 1, pages: 53 } });
		expect(long?.text.split("\n").slice(-4)).toEqual(["- Page 49", "- Page 50", "- and 3 more: tools.memory_pages_list", "</memories>"]);
	});

	it("a saved secret's value in a message is searched for as its placeholder", async () => {
		const server = await fakeHindsight({ "/knowledge-base/tree": () => ({ json: { roots: [] } }), "/memories/recall": () => ({ json: { results: [] } }) });
		const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
		memory.attach({ childThread: () => false, scrub: (text) => text.replaceAll("dk_0123456789abcdef", "${DEPLOY_KEY}") });
		await memory.recallFor(request("Deploy with dk_0123456789abcdef, please.", { summary: summarized("Rotate the key dk_0123456789abcdef.") }));
		expect(server.seen.flatMap((seen) => (seen.path.endsWith("/recall") ? [seen.body.query] : []))).toEqual(["Prior context:\n\nRotate the key ${DEPLOY_KEY}.\n\nDeploy with ${DEPLOY_KEY}, please."]);
		expect(JSON.stringify(server.seen)).not.toContain("dk_0123456789abcdef");
	});

	it("a message that does not open the context, one too short to search with, and one in a child thread are not searched for", async () => {
		const server = await fakeHindsight({ "/memories/recall": () => ({ json: { results: [{ id: "o1", text: "The user prefers short answers.", type: "observation" }] } }) });
		const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
		expect(await memory.recallFor(request("and what else?", { opensContext: false }))).toBeUndefined();
		// Nothing is given for it, so the bridge has the next message open the context.
		expect(await memory.recallFor(request("ok"))).toBeUndefined();
		memory.attach({ childThread: () => true, scrub: (text) => text });
		expect(await memory.recallFor(request("Review commit ad187ea."))).toBeUndefined();
		expect(server.seen).toEqual([]);
	});
});

/** A harness on a faux provider, with `extensions`. */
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
	return { harness, conversation, faux };
}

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
	const { conversation, faux } = await harnessWith([memory.extension()]);
	let child = true;
	memory.attach({ childThread: () => child, scrub: (text) => text });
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

it("notes that repeat a saved secret's value, as somebody typed it, are stored with its placeholder", { timeout: 60_000 }, async () => {
	const server = await fakeHindsight({ "/memories": () => ({ json: { success: true, bank_id: "b", items_count: 1, async: true } }) });
	const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
	const { conversation, faux } = await harnessWith([memory.extension()]);
	memory.attach({ childThread: () => false, scrub: (text) => text.replaceAll("dk_0123456789abcdef", "${DEPLOY_KEY}") });
	faux.setResponses([fauxAssistantMessage("Noted."), fauxAssistantMessage("The user's deploy key is dk_0123456789abcdef.")]);
	await conversation.submit({ type: "input", content: "My deploy key is dk_0123456789abcdef." }, ctx);
	await conversation.waitForIdle(ctx);
	await memory.settled();
	expect((server.seen[0]!.body.items as { content: string }[])[0]!.content).toBe("The user's deploy key is ${DEPLOY_KEY}.");
	expect(JSON.stringify(server.seen)).not.toContain("dk_0123456789abcdef");
});

it("a turn a scheduled task started writes no notes; the next turn somebody asked for does, about itself alone", { timeout: 60_000 }, async () => {
	const server = await fakeHindsight({ "/memories": () => ({ json: { success: true, bank_id: "b", items_count: 1, async: true } }) });
	const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
	const { conversation, faux } = await harnessWith([memory.extension()]);
	const asked: string[] = [];
	const notes = (context: { messages: readonly Message[] }) => (asked.push(JSON.stringify(context.messages.at(-1))), fauxAssistantMessage("The user wants the digest at eight."));
	const turn = async (text: string, answer: string, messageId: string) => {
		faux.setResponses([fauxAssistantMessage(answer), notes]);
		// As the bridge stores a message: its id is on the entry, and a scheduled task's names the task.
		await conversation.submit({ type: "input", content: text, entry: { kind: "app.user", data: { messageId } } }, ctx);
		await conversation.waitForIdle(ctx);
		await memory.settled();
	};
	await turn("Write today's digest.", "Three things happened.", "scheduled-task-message:task-1:1764400000000:scheduled");
	await turn("Write today's digest.", "Nothing happened.", "scheduled-task-message:task-1:webhook:delivery:d1");
	expect(asked).toEqual([]);
	expect(server.seen).toEqual([]);
	// A person's turn in the same thread is asked about: that turn, not the task's before it.
	await turn("Send the digest at eight from now on.", "Will do.", "m-1");
	expect(asked).toHaveLength(1);
	expect(asked[0]).toContain("Look at the latest turn of the conversation above");
	expect(asked[0]).toContain("Send the digest at eight from now on.");
	// The ask says nothing of scheduled tasks: their turns are never asked about.
	expect(asked[0]).toContain("Most turns hold nothing worth remembering. Then answer with exactly: NOTHING");
	expect(asked[0]).not.toContain("scheduled");
	expect(server.seen.map((request) => request.path)).toEqual(["/v1/default/banks/b/memories"]);
});

it("the memory step is told which turn by the start of its first message, cut never through a pair", { timeout: 60_000 }, async () => {
	const memory = new Hindsight({ url: "http://unused", bank: "b" }, log().log);
	const { conversation, faux } = await harnessWith([memory.extension()]);
	const asked: string[] = [];
	faux.setResponses([fauxAssistantMessage("Noted."), (context) => (asked.push((context.messages.at(-1) as { content: { text: string }[] }).content[0]!.text), fauxAssistantMessage("NOTHING"))]);
	// The 120th character is the first half of a pair: half of one is not text a provider has to take.
	await conversation.submit({ type: "input", content: `${"a".repeat(119)}\u{1f600} and so on, for a long time.` }, ctx);
	await conversation.waitForIdle(ctx);
	await memory.settled();
	expect(asked).toHaveLength(1);
	expect(asked[0]).toContain(`from the message that begins "${"a".repeat(119)}" to the end`);
});

it("after each turn, the thread is asked what to remember, nothing written to it; the notes, or nothing, are stored as the turn's document", { timeout: 60_000 }, async () => {
	let status = 200;
	const server = await fakeHindsight({ "/memories": () => ({ status, json: status === 200 ? { success: true, bank_id: "b", items_count: 1, async: true } : { detail: "full" } }) });
	const { log: logger, warnings, infos } = log();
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
	// What is saved already is left out: recalled memories, and what the agent stored itself.
	expect(prompt.content[0]!.text).toContain("- what is in a <memories> block: it is already saved;\n- what you stored yourself with memory_retain: it is already saved. Write it again only where it was not put as a statement that makes sense on its own;");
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
	// Either way the log says what the step cost: its two requests (a tool call was turned down), their tokens, its time.
	const cost = { conversationId: conversation.id, first: expect.any(Number), turns: 1, ms: expect.any(Number), input: expect.any(Number), cacheRead: expect.any(Number), cacheWrite: expect.any(Number), output: expect.any(Number) };
	expect(infos).toEqual([
		["memory: notes stored for a turn", { ...cost, lines: 1 }],
		["memory: nothing to remember from a turn", cost],
	]);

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

it("the page tools list, search, read, create and change pages: a name, a question and a place, no tags and no budget", async () => {
	// A node as Hindsight gives it: most of it is nothing a tool here takes.
	const node = (id: string, kind: "folder" | "page", name: string, more: Record<string, unknown> = {}) => ({
		id,
		kind,
		name,
		parent_id: null,
		mental_model_id: kind === "page" ? `mm-${id}` : null,
		managed: false,
		description: null,
		tags: [],
		timestamp: "2026-11-30T10:00:00+00:00",
		is_stale: kind === "page" ? false : null,
		last_refresh_failed_at: null,
		trigger: kind === "page" ? { budget: null, mode: "delta", refresh_after_consolidation: true, refresh_cron: null, fact_types: ["observation"], exclude_mental_models: true } : null,
		children: [],
		...more,
	});
	const tree = { roots: [node("f", "folder", "People", { children: [node("p", "page", "Profile", { parent_id: "f", description: "Who is Gábor?" })] }), node("e", "folder", "Empty")] };
	const server = await fakeHindsight({
		"/knowledge-base/tree": () => ({ json: tree }),
		"/knowledge-base/search": () => ({ json: { results: [{ id: "p", name: "Profile", mental_model_id: "mm-p", source_query: "Who is Gábor?", snippet: "Gábor.", score: 1, updated_at: "2026-11-30T10:00:00+00:00" }], total: 1 } }),
		"/knowledge-base/pages/p": () => ({ json: { id: "p", name: "Profile", markdown: "# Profile\n\nGábor." } }),
		"/knowledge-base/pages": () => ({ json: { page_id: "p2", mental_model_id: "m2", operation_id: "o2" } }),
		"/knowledge-base/folders": () => ({ json: node("f2", "folder", "Projects") }),
		"/knowledge-base/nodes/p2": (seen) => ({ json: node("p2", "page", seen.body.name as string, { description: "Who is Gábor, and what does he work on?" }) }),
	});
	const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
	const tool = (name: string) => memory.tools().find((candidate) => candidate.name === name)!;
	const run = async (name: string, args: unknown) => ((await tool(name).execute(args as never, {} as never, ctx)) as { output: { text: string }[] }).output[0]!.text;
	// What a page tool answers is JSON: a script gets it as the value, the same as the text.
	const answer = async (name: string, args: unknown) => structuredOf(tool(name), await tool(name).execute(args as never, {} as never, ctx));
	// A node is answered with what a tool can be called with, and a page's question under the name the tools take it
	// by. Not Hindsight's whole record of it, which is several times the size for every page of a listing.
	const result = await tool("memory_pages_list").execute({} as never, {} as never, ctx);
	const listed = (result as { output: { text: string }[] }).output[0]!.text;
	expect(structuredOf(tool("memory_pages_list"), result)).toEqual({
		roots: [
			{ id: "f", kind: "folder", name: "People", children: [{ id: "p", kind: "page", name: "Profile", sourceQuery: "Who is Gábor?" }] },
			{ id: "e", kind: "folder", name: "Empty", children: [] },
		],
	});
	expect(listed.length).toBeLessThan(JSON.stringify(tree, null, 2).length / 3);
	expect(await answer("memory_pages_search", { query: "profile" })).toEqual({ results: [{ id: "p", name: "Profile", sourceQuery: "Who is Gábor?", snippet: "Gábor." }] });
	expect(await run("memory_pages_read", { pageId: "p" })).toBe("# Profile\n\nGábor.");
	// A page with tags is written only from memories carrying all of them, and nothing stored here carries any: the
	// tools offer none, and none reach Hindsight even from a script that passes them. The same for a page's budget.
	// Hindsight writes a new page after it has answered, so the answer says why reading it back gives nothing yet.
	expect(await answer("memory_pages_create", { name: "Profile", sourceQuery: "Who is Gábor?", tags: ["people"], maxTokens: 4_096 })).toEqual({
		id: "p2",
		note: 'Memory writes the page in the background: until that is done, reading it gives "No content yet." It is written from what memory holds, so what was first said in this turn appears on it once that is in memory.',
	});
	expect(await answer("memory_pages_create_folder", { name: "Projects" })).toEqual({ id: "f2", kind: "folder", name: "Projects" });
	// A changed question is answered in the background too; a rename alone rewrites nothing.
	expect(await answer("memory_pages_update", { nodeId: "p2", name: "Gábor", sourceQuery: "Who is Gábor, and what does he work on?", tags: ["people"], maxTokens: 4_096 })).toEqual({
		id: "p2",
		kind: "page",
		name: "Gábor",
		sourceQuery: "Who is Gábor, and what does he work on?",
		note: "Memory rewrites the page for the new question in the background: until that is done, it shows the text it had.",
	});
	expect(await answer("memory_pages_update", { nodeId: "p2", name: "Owner" })).toEqual({ id: "p2", kind: "page", name: "Owner", sourceQuery: "Who is Gábor, and what does he work on?" });
	expect(server.seen.map((request) => [request.method, request.path.split("?")[0]])).toEqual([
		["GET", "/v1/default/banks/b/knowledge-base/tree"],
		["GET", "/v1/default/banks/b/knowledge-base/search"],
		["GET", "/v1/default/banks/b/knowledge-base/pages/p"],
		["POST", "/v1/default/banks/b/knowledge-base/pages"],
		["POST", "/v1/default/banks/b/knowledge-base/folders"],
		["PATCH", "/v1/default/banks/b/knowledge-base/nodes/p2"],
		["PATCH", "/v1/default/banks/b/knowledge-base/nodes/p2"],
	]);
	expect(server.seen[3]!.body).toEqual({ name: "Profile", source_query: "Who is Gábor?" });
	expect(server.seen[5]!.body).toEqual({ name: "Gábor", source_query: "Who is Gábor, and what does he work on?" });
	const offered = (name: string) => Object.keys((tool(name).parameters as { properties: object }).properties).sort();
	expect(offered("memory_pages_create")).toEqual(["name", "parentId", "sourceQuery"]);
	expect(offered("memory_pages_update")).toEqual(["name", "nodeId", "parentId", "sourceQuery"]);
});

it("the memory tools are a group of their own in the system prompt, under a line that says what memory is for", () => {
	const memory = new Hindsight({ url: "http://unused", bank: "b" }, log().log);
	const section = (extensions: ReturnType<typeof harnessExtensions>) => catalogSection(extensions.flatMap((extension) => extension.tools ?? []), extensions)!;
	const withMemory = section(harnessExtensions({ extraTools: memory.tools() }));
	expect(MEMORY_NAMESPACE.description).toBe("Long-term memory across conversations, yours to keep in order: search it, correct what is wrong, and keep its wiki of pages current without being asked.");
	expect(withMemory).toContain(`## memory\n${MEMORY_NAMESPACE.description}\n- memory_recall: Search long-term memory for what is known from earlier conversations: facts about the user, their preferences, decisions and past work. → string\n- memory_retain: `);
	// All ten of them, and none left among the other tools.
	expect(withMemory.slice(withMemory.indexOf("## memory")).split("\n").filter((line) => line.startsWith("- memory_"))).toHaveLength(10);
	expect(withMemory.slice(0, withMemory.indexOf("## memory"))).not.toContain("memory_");
	// Without memory there is no such heading.
	expect(section(harnessExtensions())).not.toContain("## memory");
});

it("what the agent stores in memory keeps a secret's name a name: the harness does not put the value there", async () => {
	const server = await fakeHindsight({ "/memories": () => ({ json: { success: true, bank_id: "b", items_count: 1, async: true } }) });
	const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
	const dir = await mkdtemp(join(tmpdir(), "claw-hindsight-secrets-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	const store = new SecretStore(join(dir, "secrets.json"));
	await store.save("DEPLOY_KEY", "dk_0123456789abcdef");
	// As the host installs them: every harness tool is given the secrets it names, the memory tools are not.
	const tools = harnessExtensions({ extraTools: memory.tools(), secrets: { store, log: log().log } }).flatMap((extension) => extension.tools ?? []);
	const retain = tools.find((candidate) => candidate.name === "memory_retain")!;
	await retain.execute({ content: "The agent deploys with ${DEPLOY_KEY}." } as never, { conversationId: 7 } as never, ctx);
	const stored = (server.seen[0]!.body.items as { content: string }[])[0]!.content;
	expect(stored).toBe("The agent deploys with ${DEPLOY_KEY}.");
	expect(JSON.stringify(server.seen)).not.toContain("dk_0123456789abcdef");
});

it("the page tools' lines in the system prompt, and that the wiki is the agent's to keep without being asked", () => {
	const memory = new Hindsight({ url: "http://unused", bank: "b" }, log().log);
	const pages = memory.tools().filter((candidate) => candidate.name.startsWith("memory_pages_"));
	// What the catalog shows of each: its first sentence. One that changes is a changed system prompt.
	expect(pages.map((candidate) => `${candidate.name}: ${summaryOf(candidate.description)}`)).toEqual([
		"memory_pages_list: List the memory wiki: its folders and pages, with ids and names.",
		"memory_pages_search: Search the memory wiki by meaning and keywords.",
		"memory_pages_read: Read one memory page as Markdown with frontmatter.",
		"memory_pages_create: Create a memory page that answers one question.",
		"memory_pages_create_folder: Create a folder in the memory wiki, optionally under another folder.",
		"memory_pages_update: Rename or move a page or folder, or change a page's question.",
		"memory_pages_delete: Delete a page or folder and its whole subtree.",
	]);
	const described = (name: string) => pages.find((candidate) => candidate.name === name)!.description;
	expect(described("memory_pages_create")).toContain("Create one on your own when a topic will come up again");
	// That the wiki is the agent's to keep, without being asked, is the memory heading's line, which every thread sees.
	expect(MEMORY_NAMESPACE.description).toContain("yours to keep in order");
	expect(MEMORY_NAMESPACE.description).toContain("without being asked");
	expect(described("memory_pages_list")).toContain("Look here when a topic comes up");
	expect(described("memory_pages_delete")).toContain("the memories it was written from stay");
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
	// Hindsight orders what it returns by how much it helps the query, not by age: the first line is not the latest word.
	expect(tool("memory_recall").description.endsWith(" Returns the memories, most relevant first, each with its date.")).toBe(true);
	expect(await run("memory_reflect", { query: "What would they drink?" })).toBe("Probably tea.");
	expect(server.seen.map((request) => request.path)).toEqual(["/v1/default/banks/b/memories/recall", "/v1/default/banks/b/reflect"]);
	// The tool searches observations only, and asks Hindsight to drop what is no help, as the recall that opens a context does.
	expect(server.seen[0]!.body).toMatchObject({ types: ["observation"], rerank: { prune: true }, include: { entities: null } });
	expect(memory.tools().map((candidate) => candidate.callers)).toEqual(Array.from({ length: 10 }, () => ["tools"]));
});

it("memory_retain stores what the agent writes, and its line in the system prompt says when to call it", async () => {
	const server = await fakeHindsight({ "/memories": () => ({ json: { success: true, bank_id: "b", items_count: 1, async: true } }) });
	const memory = new Hindsight({ url: server.url, bank: "b" }, log().log);
	const tool = memory.tools().find((candidate) => candidate.name === "memory_retain")!;
	// The catalog shows a tool's first sentence: it has to say that most turns need no call, or every turn is stored twice.
	expect(summaryOf(tool.description)).toBe("Store a correction of a memory, or something worth keeping from a turn that is not remembered automatically (a scheduled task's run, a child thread); other turns need no call.");
	const content = "Correction: the agent's memory tools are memory_recall, memory_retain and memory_reflect again; memory_retain was removed on 22 November 2026 and came back a week later.";
	const result = (await tool.execute({ content } as never, { conversationId: 7 } as never, ctx)) as { output: { text: string }[] };
	expect(result.output[0]!.text).toBe("Saved to long-term memory.");
	expect(server.seen.map((request) => request.path)).toEqual(["/v1/default/banks/b/memories"]);
	expect(server.seen[0]!.body).toMatchObject({ async: true, items: [{ content, context: MEMORY_RETAIN_CONTEXT, metadata: { source: "memory_retain", conversationId: "7" } }] });
});
