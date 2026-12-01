// A request that should have read the provider's prompt cache and did not is logged (`cache-misses.ts`): the cache was
// written by the request before, to the same model, within its lifetime, and nothing rewrote the request's start.
// The rule over made-up usage first, then a real Harness against a provider that counts its cache by the prompt's start.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, defineTool, GenerationTask, Harness, hook, type EntryRecord } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, expect, it } from "vitest";
import { cacheMissExtension, cacheMissOf, type CacheMiss, type PromptStartRewrite } from "../src/cache-misses.ts";
import { object } from "../src/schema.ts";
import { answerOf, MINUTE as min, T0 } from "./answers.ts";

const ctx = BACKGROUND_CONTEXT;
const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const model = { provider: "anthropic", id: "opus", promptCache: { short: 300, long: 3600 } };
const answer = (at: number, usage: object, more: object = {}) => answerOf(model, at, usage, more);
let nextId = 1;
const entry = (kind: string, message?: Message): EntryRecord => ({ id: nextId++, conversationId: 1, kind, ...(message === undefined ? {} : { model: [message] }) }) as unknown as EntryRecord;
/** The entries before a response, newest first, as the hook reads them. */
const before = (...entries: EntryRecord[]) => entries.reverse();
const of = (response: AssistantMessage, entries: EntryRecord[], m: Parameters<typeof cacheMissOf>[2] = model) => cacheMissOf(response, entries, m, 7 as never);

it("a miss is a request that read little of what the one before it sent, while the cache held it", () => {
	const first = entry("pi.assistant", answer(T0, { cacheWrite: 100_000, cacheWrite1h: 100_000 }));
	const tool = entry("pi.tool-result", { role: "toolResult", toolCallId: "c", toolName: "bash", content: [], isError: false, timestamp: T0 + 1 } as Message);

	// Read from the cache, with a little more written after it: no miss.
	expect(of(answer(T0 + min, { cacheRead: 100_010, cacheWrite: 2_000 }), before(first, tool))).toBeUndefined();
	// Nothing read ten minutes later, in a cache kept an hour: a miss, with what it cost.
	expect(of(answer(T0 + 10 * min, { cacheRead: 0, cacheWrite: 102_000, cacheWrite1h: 102_000 }), before(first, tool))).toEqual({
		conversationId: 7 as never,
		model: "anthropic/opus",
		expected: 100_010,
		cacheRead: 0,
		cacheWrite: 102_000,
		input: 10,
		sinceLastRequestS: 600,
		lifetimeS: 3600,
		lifetimeKnown: true,
	} satisfies CacheMiss);
	// Only the system prompt and tools read (the messages changed): a miss too.
	expect(of(answer(T0 + min, { cacheRead: 12_000, cacheWrite: 90_000 }), before(first, tool))?.cacheRead).toBe(12_000);

	// Not a miss: the cache had expired (five minutes, here), or was another model's, or the provider has none.
	const short = entry("pi.assistant", answer(T0, { cacheWrite: 100_000 }));
	expect(of(answer(T0 + 4 * min, { cacheWrite: 100_000 }), before(short))?.lifetimeS).toBe(300);
	expect(of(answer(T0 + 6 * min, { cacheWrite: 100_000 }), before(short))).toBeUndefined();
	expect(of(answer(T0 + min, { cacheWrite: 100_000 }), before(first), { ...model, id: "sonnet" })).toBeUndefined();
	expect(of(answer(T0 + min, { input: 100_000 }), before(entry("pi.assistant", answer(T0, { input: 100_000 }))))).toBeUndefined();
	// Not a miss: the first request after a compaction or a rewritten system prompt, whose start is new on purpose.
	expect(of(answer(T0 + min, { cacheRead: 12_000, cacheWrite: 30_000 }), before(first, entry("pi.compaction", { role: "user", content: "summary", timestamp: T0 + 2 })))).toBeUndefined();
	expect(of(answer(T0 + min, { cacheWrite: 100_000 }), before(first, entry("pi.system", { role: "system", content: "", timestamp: T0 + 2 } as Message)))).toBeUndefined();
	// A model that takes a system message in the middle of a conversation is sent the change in place, so the cache
	// must hold over it: a miss there is a miss. A tool change needs the same of the model for tools.
	const takes = { ...model, compat: { supportsMidConvoSystemMessages: true } };
	const update = entry("pi.system", { role: "system", content: "", sections: { "global-agents": "Rule two." }, timestamp: T0 + 2 } as Message);
	expect(of(answer(T0 + min, { cacheWrite: 100_000 }), before(first, update), takes)?.expected).toBe(100_010);
	expect(of(answer(T0 + min, { cacheRead: 100_010, cacheWrite: 900 }), before(first, update), takes)).toBeUndefined();
	const tools = entry("pi.system", { role: "system", content: "", toolsAdded: [{ name: "t" }], timestamp: T0 + 2 } as unknown as Message);
	expect(of(answer(T0 + min, { cacheWrite: 100_000 }), before(first, tools), takes), "the tools the request starts with changed").toBeUndefined();
	expect(of(answer(T0 + min, { cacheWrite: 100_000 }), before(first, tools), { ...model, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } })?.expected).toBe(100_010);
	// A provider that reports reads but no writes, with no lifetime in the catalog, has none to expire against: a low
	// read is a miss (evicted by usage) ten minutes or ten hours later, and says that no lifetime was known.
	const noWrites = entry("pi.assistant", answer(T0, { cacheRead: 100_000, cacheWrite: 0 }));
	const noLifetime = { provider: model.provider, id: model.id };
	expect(of(answer(T0 + 10 * min, { cacheRead: 0, cacheWrite: 100_000 }), before(noWrites), noLifetime)).toMatchObject({ expected: 100_010, lifetimeS: null, lifetimeKnown: false });
	expect(of(answer(T0 + 600 * min, { cacheRead: 0 }), before(noWrites), noLifetime)).toMatchObject({ expected: 100_010, sinceLastRequestS: 36_000, lifetimeS: null, lifetimeKnown: false });
	expect(of(answer(T0 + min, { cacheRead: 0 }), before(noWrites), noLifetime)).toMatchObject({ lifetimeS: null, lifetimeKnown: false });
	// With a lifetime in the catalog (`promptCache` in `models.json`), the clock counts for it as for any provider.
	expect(of(answer(T0 + 4 * min, { cacheRead: 0 }), before(noWrites))).toMatchObject({ expected: 100_010, lifetimeS: 300, lifetimeKnown: true });
	expect(of(answer(T0 + 10 * min, { cacheRead: 0 }), before(noWrites))).toBeUndefined();
	// Not a miss: the first request of a conversation, and a request that failed (nothing was counted).
	expect(of(answer(T0, { cacheWrite: 100_000 }), [])).toBeUndefined();
	expect(of(answer(T0 + min, { input: 0, output: 0 }, { stopReason: "error" }), before(first))).toBeUndefined();
	// A failed request in between is not the request before: the one that was answered is.
	expect(of(answer(T0 + 2 * min, { cacheWrite: 100_000 }), before(first, entry("pi.assistant", answer(T0 + min, { input: 0, output: 0 }, { stopReason: "error" }))))?.expected).toBe(100_010);
});

it("a Harness tells of a request whose start changed, and of no other", { timeout: 60_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "claw-cache-misses-"));
	dirs.push(dir);
	const missed: CacheMiss[] = [];
	let rewrite = false;
	const registry = createRegistry();
	registry.install(cacheMissExtension((miss) => missed.push(miss)));
	// Something that changes the first message of a request: what breaks a cache.
	registry.install(
		defineExtension({
			name: "rewriter",
			hooks: [hook(GenerationTask, { beforeRequest: ({ messages }) => (rewrite ? { messages: messages.map((message, index) => (index === 0 && message.role === "user" ? { ...message, content: "changed " + "y".repeat(8_000) } : message)) } : undefined) })],
		}),
	);
	const faux = fauxProvider({ provider: "faux" });
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("answer " + "x".repeat(4_000))));
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "durable.db")), { models, registry, env: () => new NodeExecutionEnv({ cwd: dir }), settings: { stream: { cacheRetention: "long" } } } as never, ctx);
	try {
		const conversation = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: faux.models[0]!.id } } } as never);
		const turn = async (text: string) => {
			await conversation.submit({ type: "input", content: text }, ctx);
			await conversation.waitForIdle(ctx);
		};
		await turn("one " + "z".repeat(8_000));
		await turn("two");
		await turn("three");
		expect(missed, "each request starts with the one before it").toEqual([]);
		rewrite = true;
		await turn("four");
		expect(missed).toHaveLength(1);
		expect(missed[0]).toMatchObject({ conversationId: conversation.id, model: `faux/${faux.models[0]!.id}` });
		expect(missed[0]!.cacheRead).toBeLessThan(missed[0]!.expected * 0.9);
		// The changed start is the cache's now: the next request reads it.
		await turn("five");
		expect(missed).toHaveLength(1);
	} finally {
		await harness.close(ctx);
	}
});

// A tool change at a start the model cannot keep rewrites it: told once, with the response that paid for it. Not the
// system entry a conversation starts with, before which nothing was cached, and not again after a restart.
it("a Harness tells of a tool change that rewrote a request's start once, and never of a conversation's first request", { timeout: 60_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "claw-prompt-rewrites-"));
	dirs.push(dir);
	const rewrites: PromptStartRewrite[] = [];
	const tool = (name: string) => defineTool({ name, description: "Nothing.", parameters: object({}), execute: async () => ({ output: [{ type: "text" as const, text: "done" }] }) });
	const faux = fauxProvider({ provider: "faux" });
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("ok")));
	// Each opening is a start of the harness, as after a deploy; the tools are what its extensions offer then.
	const open = async (...names: string[]) => {
		const registry = createRegistry();
		registry.install(cacheMissExtension(() => undefined, (rewrite) => rewrites.push(rewrite)));
		registry.install(defineExtension({ name: "tools", tools: names.map(tool) }));
		const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "durable.db")), { models, registry, env: () => new NodeExecutionEnv({ cwd: dir }) } as never, ctx);
		const conversation = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: faux.models[0]!.id } } } as never);
		const turn = async (text: string) => {
			await conversation.submit({ type: "input", content: text }, ctx);
			await conversation.waitForIdle(ctx);
		};
		return { harness, turn };
	};
	let opened = await open("first");
	await opened.turn("one");
	await opened.turn("two");
	expect(rewrites, "the conversation's own start rewrote nothing").toEqual([]);
	await opened.harness.close(ctx);

	opened = await open("first", "second");
	await opened.turn("three");
	expect(rewrites).toEqual([expect.objectContaining({ model: `faux/${faux.models[0]!.id}`, toolsAdded: 1, toolsRemoved: 0 })]);
	await opened.turn("four");
	expect(rewrites, "paid for once").toHaveLength(1);
	await opened.harness.close(ctx);

	opened = await open("first", "second");
	await opened.turn("five");
	expect(rewrites, "a restart changed nothing").toHaveLength(1);
	await opened.harness.close(ctx);
});
