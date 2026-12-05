/**
 * Long-term memory through Hindsight (https://github.com/vectorize-io/hindsight), which you deploy yourself, as with
 * Browserless: `HINDSIGHT_URL` turns it on, `HINDSIGHT_API_KEY` when the server requires one, `HINDSIGHT_BANK` names the
 * memory bank (default `claw`). Without `HINDSIGHT_URL` there is no memory, and the log says so.
 *
 * - Recall: the message that opens a context is searched for (the bridge's `opensContext`: nothing in the model's
 *   context before it was given memories, as for a thread's first message and the first after a compaction), and the
 *   observations that come back (Hindsight's consolidated memories) are stored with the message as a hidden `<memories>`
 *   block (the bridge's `messageContext`), so the provider's prompt cache holds. Once a context, so nothing recalled
 *   has to be checked against what the context holds. After a compaction the search is for what the conversation is
 *   about (the summary's goal) and the message; a message too short to search with waits for the next. What is
 *   relevant is Hindsight's to say: it is asked to drop what its decision model judges no help (`rerank.prune`). T3
 *   shows the block as a `memory_recall` row: how many memories, and what the model was given.
 * - Retain: the moment a run has answered, its thread is asked what in the turn is worth remembering: the request the
 *   agent would send next, to the same model with the same thinking level and options, with one more message that asks
 *   (`on-conversation.ts`). Nothing is written to the thread. That request starts as the turn's last one did, so the
 *   provider's prompt cache answers all of it but the ask; a request of its own (another model, another thinking level,
 *   history cut to fit) would read the whole thread again, which on a local engine takes minutes. The notes, or
 *   nothing, are stored as the turn's document, with its entry range, so a memory can be traced to its turn. Off the
 *   run, one step a thread, beside other threads' steps.
 * - A step the thread overtakes (its next request), or that fails, leaves its turns to the next answer's step, which
 *   asks about them all and stores them as one document under the same name. So a turn is asked about again only right
 *   after an answer, while the cache holds the thread; never later. Turns not yet written when the harness stops are lost.
 * - A child thread (one an agent started for a task, `thread_prompt`'s "new") gets no memories and writes none, as
 *   subagent sessions do in Hindsight's own plugins: "the user" there is another agent, and what the child finds reaches
 *   memory through its report, in its parent's turn. The tools work there as anywhere. A thread a scheduled task or
 *   another client started is not a child, whoever set it up.
 * - A turn a scheduled task started gets memories like any other and writes none, as cron runs do in Hindsight's own
 *   plugins: what it produces is the job's output, not something the user said or settled.
 * - An undo does not reach memory: the notes of turns that were taken back stay, as a record of what happened.
 * - Tools for scripts: `memory_recall`, `memory_reflect`, the page tools, and `memory_retain`, for what the notes cannot
 *   cover: a memory that proved wrong, and what a turn that writes no notes finds worth keeping.
 *
 * Memory never stops a turn: a failed recall says so in the block, a failed retain is logged.
 */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, Model, SimpleStreamOptions, ToolResultMessage } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, GenerationTask, hook, ProviderDoc, type ContextView, type ConversationId, type EntryId, type EntryRecord, type Extension, type HookApi, type RunSummary, type ToolRegistration } from "@earendil-works/pi-durable";
import { HindsightClient } from "@vectorize-io/hindsight-client";
import { scheduledTaskOf, type MessageContextAnswer, type MessageContextRequest, type ThreadOrigin } from "@mgabor3141/pi-durable-t3";
import { arr, int, opt, recursive, type Schema, str } from "@earendil-works/pi-schema";
import { MEMORY_NOTES_CONTEXT, MEMORY_NOTES_NO_TOOLS, MEMORY_PAGE_CREATED_NOTE, MEMORY_PAGE_REWRITTEN_NOTE, MEMORY_RETAIN_CONTEXT, MEMORY_RETAIN_DESCRIPTION, MEMORY_PAGES_CREATE_DESCRIPTION, MEMORY_PAGES_CREATE_FOLDER_DESCRIPTION, MEMORY_PAGES_DELETE_DESCRIPTION, MEMORY_PAGES_LIST_DESCRIPTION, MEMORY_PAGES_READ_DESCRIPTION, MEMORY_PAGES_SEARCH_DESCRIPTION, MEMORY_PAGES_UPDATE_DESCRIPTION, MEMORY_PAGES_CREATE_FOLDER_PARAMETERS, MEMORY_PAGES_CREATE_PARAMETERS, MEMORY_PAGES_DELETE_PARAMETERS, MEMORY_PAGES_READ_PARAMETERS, MEMORY_PAGES_SEARCH_PARAMETERS, MEMORY_PAGES_UPDATE_PARAMETERS, MEMORY_RECALL_DESCRIPTION, MEMORY_RECALL_PARAMETERS, MEMORY_REFLECT_DESCRIPTION, MEMORY_REFLECT_PARAMETERS, MEMORY_RETAIN_PARAMETERS, memoriesBlock, memoriesUnavailable, memoryNotesPrompt } from "./prompts.ts";
import { askMessage, requestMessages, requestPayload } from "./on-conversation.ts";
import { answeredOf, cacheHolds } from "./prompt-cache.ts";
import { object } from "./schema.ts";
import { setting, type Env } from "./env.ts";

export interface HindsightConfig {
	readonly url: string;
	readonly apiKey?: string;
	readonly bank: string;
}

interface Log {
	info(message: string, fields?: Record<string, unknown>): void;
	warn(message: string, fields?: Record<string, unknown>): void;
}

/** The longest recall query: a message's start says what it is about (Hindsight's OpenClaw plugin uses 800). */
const QUERY_MAX_CHARS = 800;
/** A message shorter than this says too little to search with ("ok", "yes"); Hindsight's OpenClaw plugin skips them too. */
const QUERY_MIN_CHARS = 5;
/** The least room a query must have left for what the conversation is about, for that to go before the message. */
const QUERY_GOAL_MIN_CHARS = 100;
/** What leads a query's prior context, as Hindsight's OpenClaw plugin writes the turns before the latest message. */
const QUERY_PRIOR_CONTEXT = "Prior context:";
/** Tokens of memories recalled for a message: Hindsight fills this budget with the best it finds. */
const RECALL_MAX_TOKENS = 1_024;
/**
 * What every recall asks for, the one that opens a context and the tool's alike:
 * - observations, what Hindsight consolidated, not the single facts under them;
 * - pruned: with a decision model set up for recall, Hindsight drops the results it judges no help to the query
 *   instead of ranking them last (the best one always stays). Without one it only ranks, and this is ignored;
 * - nothing that is not used: the entities each memory mentions are left out, as Hindsight's coding-agent plugin does.
 */
const recallOptions = () => ({ types: ["observation"], budget: "mid" as const, rerank: { prune: true }, includeEntities: false });
/** The wiki's pages named in the block that opens a context; the rest are counted. */
const PAGES_LISTED_MAX = 50;
/** How long the block waits for the wiki's pages: without them it goes on with the memories alone. */
const PAGES_TIMEOUT_MS = 3_000;
/** How much of a turn's first message the memory step is given to find the turn by. */
const TURN_START_MAX_CHARS = 120;
/** Tool calls the memory step may answer before it gives up on the turn. */
const NOTES_MAX_TOOL_ROUNDS = 2;
/** How long one memory step may take to write its notes, waiting for the provider included. */
const NOTES_TIMEOUT_MS = 10 * 60_000;
/** How long storing the notes may take. */
const RETAIN_TIMEOUT_MS = 30_000;

/** The configuration from the environment; `undefined` without `HINDSIGHT_URL`. A malformed value fails loudly. */
export function hindsightConfig(env: Env): HindsightConfig | undefined {
	const url = setting(env, "HINDSIGHT_URL");
	if (url === undefined) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`HINDSIGHT_URL is not a URL: ${url}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`HINDSIGHT_URL must be http(s): ${url}`);
	const bank = setting(env, "HINDSIGHT_BANK") ?? "claw";
	if (!/^[A-Za-z0-9_.-]+$/u.test(bank)) throw new Error(`HINDSIGHT_BANK may hold only letters, digits, ".", "_" and "-": ${bank}`);
	const apiKey = setting(env, "HINDSIGHT_API_KEY");
	return { url: url.replace(/\/+$/u, ""), bank, ...(apiKey === undefined ? {} : { apiKey }) };
}

/** What memory needs from its host once the bridge is there. */
export interface MemoryHost {
	/** Whether the conversation's thread is a child thread (`isChildThread`): no memories there, and none written. */
	childThread(conversationId: ConversationId): boolean;
	/**
	 * `text` with every saved secret's value in it replaced by its placeholder (`SecretStore.scrub`). What the model
	 * reads has them scrubbed already; a value somebody typed into a message has not, and neither the notes written
	 * from that message nor the search for it may carry it out of the harness.
	 */
	scrub(text: string): string;
}

/**
 * Whether a thread is a child: one an agent started for a task and that reports back to it. By what the thread is to
 * its parent, not by who created it: a scheduled task the agent set up starts its threads as the agent too, and those
 * are the user's business like any other.
 */
export const isChildThread = (origin: Pick<ThreadOrigin, "relationshipToParent"> | undefined): boolean => origin?.relationshipToParent === "subagent";

type Recalled = { text: string; mentioned_at?: string | null; occurred_start?: string | null };

/** One memory as a line: its date (when it happened, else when it was learned) and its text. */
function memoryLine(memory: Recalled): string {
	const date = (memory.occurred_start ?? memory.mentioned_at ?? "").slice(0, 10);
	return `- ${date === "" ? "" : `[${date}] `}${memory.text.replace(/\s+/gu, " ").trim()}`;
}

/** `text` cut to `max` characters, never through a surrogate pair: half of one is not text a server has to take. */
function cut(text: string, max: number): string {
	if (text.length <= max) return text;
	const last = text.charCodeAt(max - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** What a compaction's summary says the conversation is about: its "Goal" section, on one line; "" without one. */
function goalOf(summary: string): string {
	const heading = /^## Goal[^\n]*\n/mu.exec(summary);
	if (heading === null) return "";
	const rest = summary.slice(heading.index + heading[0].length);
	const end = /^(?:## |<\/summary>)/mu.exec(rest);
	return (end === null ? rest : rest.slice(0, end.index)).replace(/\s+/gu, " ").trim();
}

/**
 * What a message is searched for with, or `undefined` when there is nothing to search with.
 * - The message, whole up to `QUERY_MAX_CHARS`.
 * - After a compaction (`summary`: what the model's context begins with), what the conversation is about goes before
 *   it, in the room that is left: the first message after a compaction is often a few words ("ok, go on"), which alone
 *   would find whatever is least unlike them. Hindsight's OpenClaw plugin puts earlier turns before the latest message
 *   the same way.
 * - Without a summary, a message under `QUERY_MIN_CHARS` is not searched for: the next one opens the context instead.
 */
export function recallQuery(text: string, summary: string | undefined): { readonly query: string; readonly goal: boolean } | undefined {
	const message = cut(text.trim(), QUERY_MAX_CHARS);
	const goal = summary === undefined ? "" : goalOf(summary);
	const room = QUERY_MAX_CHARS - message.length - QUERY_PRIOR_CONTEXT.length - 4;
	if (goal !== "" && room >= QUERY_GOAL_MIN_CHARS) return { query: [QUERY_PRIOR_CONTEXT, cut(goal, room), ...(message === "" ? [] : [message])].join("\n\n"), goal: true };
	return message.length < QUERY_MIN_CHARS ? undefined : { query: message, goal: false };
}

/** A message's visible text: its text blocks, without hidden ones (memories, attachment lists). */
function visibleText(message: Message | undefined): string {
	if (message === undefined || (message.role !== "user" && message.role !== "assistant")) return "";
	if (typeof message.content === "string") return message.content.trim();
	return (message.content as { type: string; text?: string; hidden?: boolean }[])
		.flatMap((block) => (block.type === "text" && block.hidden !== true && block.text !== undefined ? [block.text] : []))
		.join("\n")
		.trim();
}

/** The start of a turn's first message with text, for the memory step to find the turn by. */
function turnStart(entries: readonly EntryRecord[]): { text: string; at?: number } | undefined {
	for (const entry of entries) {
		const message = entry.model?.[0];
		if (message?.role !== "user") continue;
		const text = visibleText(message).replace(/\s+/gu, " ");
		if (text !== "") return { text: cut(text, TURN_START_MAX_CHARS), at: message.timestamp };
	}
	return undefined;
}

function signalWithin(ms: number, signal?: AbortSignal): AbortSignal {
	return signal === undefined ? AbortSignal.timeout(ms) : AbortSignal.any([AbortSignal.timeout(ms), signal]);
}

/** For a tool's request to Hindsight: it stops when the call does. */
const stoppedWith = (context: Context): { signal?: AbortSignal } => (context.abortSignal === undefined ? {} : { signal: context.abortSignal });

/** A node of Hindsight's page tree, as far as it is read here. A page's question is its `description` there. */
type WikiNode = { readonly id: string; readonly kind: string; readonly name: string; readonly description?: string | null; readonly children?: readonly WikiNode[] | null };

/**
 * A node as the page tools answer with it: its id, kind and name, a page's question under the name the tools take it
 * by (`sourceQuery`), and in the tree a folder's children. Not the rest of Hindsight's record (the refresh settings,
 * the backing model's id, tags, timestamps): no tool here takes any of it, and it is several times the size, for
 * every page of every listing.
 */
function nodeShown(node: WikiNode, tree: boolean): ShownNode {
	return {
		id: node.id,
		kind: node.kind,
		name: node.name,
		...(typeof node.description === "string" ? { sourceQuery: node.description } : {}),
		...(tree && node.kind === "folder" ? { children: (node.children ?? []).map((child) => nodeShown(child, true)) } : {}),
	};
}

/** A node as `nodeShown` gives it, outside a tree and in one (with a folder's children), for the page tools' schemas. */
const NODE_FIELDS = { id: str(), kind: str(), name: str(), sourceQuery: opt(str()) };
type ShownNode = { id: string; kind: string; name: string; sourceQuery?: string; children?: ShownNode[] };
const SHOWN_NODE = object(NODE_FIELDS);
const SHOWN_TREE: Schema<ShownNode> = recursive<ShownNode>("MemoryNode", (node) => object({ ...NODE_FIELDS, children: opt(arr(node)) }));

/** The turns a thread's next memory step asks about: from `first`, the oldest not yet stored, `turns` runs. */
type Pending = { readonly first: EntryId; readonly turns: number };

/** The parts of the generation task's runtime (an `afterRun` hook's api) a memory step reads, as compaction does. */
type RunRuntime = HookApi & {
	readonly settings: { readonly stream: SimpleStreamOptions & { readonly deferred?: unknown } };
	agent(context: Context): Promise<{ readonly thinkingLevel?: string; readonly extensions?: readonly Extension[] }>;
	context(conversationId: ConversationId, context: Context, options?: { readonly at?: EntryId }): Promise<ContextView>;
};

/** A memory step ready to send: the thread's own next request, with the ask after it. */
type Step = {
	readonly conversationId: ConversationId;
	readonly pending: Pending;
	/** The turns' first entry with a message, and the run's last entry: the document's range. */
	readonly first: EntryId;
	readonly last: EntryId;
	readonly startedAt?: number;
	readonly model: Model<never>;
	readonly messages: readonly Message[];
	readonly options: SimpleStreamOptions;
	readonly api: HookApi;
};

/** A turn's document: named by the conversation it ran in and its first entry. */
const documentOf = (conversationId: number, first: number): string => `conversation-${conversationId}-entry-${first}`;

export class Hindsight {
	readonly config: HindsightConfig;
	readonly #client: HindsightClient;
	readonly #log: Log;
	#host: MemoryHost | undefined;
	/** Per thread, the turns whose notes are not stored yet. */
	readonly #pending = new Map<ConversationId, Pending>();
	/** Per thread, the memory step in flight; the thread's next request stops it. */
	readonly #steps = new Map<ConversationId, { readonly stop: AbortController; readonly done: Promise<void> }>();
	readonly #closed = new AbortController();

	constructor(config: HindsightConfig, log: Log, client?: HindsightClient) {
		this.config = config;
		this.#log = log;
		this.#client = client ?? new HindsightClient({ baseUrl: config.url, userAgent: "pi-durable-claw", ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }) });
	}

	/** Once the harness is open: what memory asks its host. */
	attach(host: MemoryHost): void {
		this.#host = host;
	}

	/** At startup: say whether the server answers. Not fatal; it may come up after the harness. */
	async check(): Promise<void> {
		try {
			const version = await this.#client.getVersion({ signal: AbortSignal.timeout(5_000) });
			this.#log.info("memory on: Hindsight answers", { url: this.config.url, bank: this.config.bank, version: (version as { api_version?: string }).api_version });
		} catch (error) {
			this.#log.warn("memory: Hindsight does not answer yet; recalls will say so until it does", { url: this.config.url, error: (error as Error).message });
		}
	}

	/**
	 * The bridge's `messageContext`: the observations recalled for a message that opens a context, or a note that
	 * memory could not be searched. T3 shows it after the message as a `memory_recall` row, whose input says how many
	 * memories there are (the query is the message above it, with the summary's goal before it after a compaction).
	 */
	async recallFor(request: MessageContextRequest): Promise<MessageContextAnswer | undefined> {
		// Memories once a context, as Hindsight's coding-agent plugins give them: a later message gets none, and the
		// agent calls `memory_recall` when it needs to. The bridge says which message that is, and counts a message
		// whose memories are still in the context, so nothing recalled here can be in the context already.
		if (!request.opensContext || this.#host?.childThread(request.conversationId) === true) return undefined;
		const scrub = (text: string) => this.#host?.scrub(text) ?? text;
		const search = recallQuery(scrub(request.text), request.summary === undefined ? undefined : scrub(request.summary));
		if (search === undefined) return undefined;
		const started = performance.now();
		const ms = () => Math.round(performance.now() - started);
		// Beside the search, not after it: the wiki's pages are one quick read, and the model's answer waits for both.
		const listed = this.#pages(request.signal);
		let memories: Recalled[];
		try {
			const response = await this.#client.recall(this.config.bank, search.query, { ...recallOptions(), maxTokens: RECALL_MAX_TOKENS, signal: request.signal });
			memories = (response.results ?? []) as Recalled[];
		} catch (error) {
			if (request.signal.aborted) throw error;
			this.#log.warn("memory: could not be searched for a message", { threadId: request.threadId, ms: ms(), error: (error as Error).message });
			return { text: memoriesUnavailable((error as Error).message), shownAs: { name: "memory_recall", input: { memories: 0 } } };
		}
		// Nothing recalled gives no block, wiki or not: the next message is searched for, and gets both.
		const pages = memories.length === 0 ? undefined : await listed;
		const count: { pages?: number } = pages === undefined ? {} : { pages: pages.names.length + pages.more };
		// How long the model's answer waited, and whether the search was for more than the message.
		this.#log.info("memory: recalled for a message", { threadId: request.threadId, ms: ms(), memories: memories.length, ...count, ...(search.goal ? { goal: true } : {}) });
		if (memories.length === 0) return undefined;
		return { text: memoriesBlock(memories.map(memoryLine), pages), shownAs: { name: "memory_recall", input: { memories: memories.length, ...count } } };
	}

	/**
	 * The wiki's pages by name, folders as a path, for the block that opens a context: what is always in front of the
	 * agent is what it keeps in order. `undefined` when they could not be listed in time, which is logged and no more.
	 */
	async #pages(stopped: AbortSignal): Promise<{ names: string[]; more: number } | undefined> {
		try {
			const tree = await this.#client.getKnowledgeBaseTree(this.config.bank, { signal: signalWithin(PAGES_TIMEOUT_MS, stopped) });
			const names: string[] = [];
			const walk = (nodes: readonly WikiNode[] | null | undefined, path: readonly string[]): void => {
				for (const node of nodes ?? []) {
					if (node.kind === "page") names.push([...path, node.name].join("/"));
					walk(node.children, [...path, node.name]);
				}
			};
			walk(tree.roots as readonly WikiNode[], []);
			return { names: names.slice(0, PAGES_LISTED_MAX), more: Math.max(0, names.length - PAGES_LISTED_MAX) };
		} catch (error) {
			if (!stopped.aborted) this.#log.warn("memory: the wiki's pages could not be listed for a message", { error: (error as Error).message });
			return undefined;
		}
	}

	/** Wait for the memory steps in flight (tests). */
	async settled(): Promise<void> {
		while (this.#steps.size > 0) await Promise.all([...this.#steps.values()].map((step) => step.done));
	}

	/** Stop writing: steps in flight are abandoned, and turns not yet stored are dropped. */
	close(): void {
		this.#closed.abort();
		this.#pending.clear();
	}

	/**
	 * After a run answered: its thread's memory step, at once, before anything else is sent on the thread. What is
	 * read from the run is read here, while its runtime is live; the request itself runs off the run.
	 */
	async #afterRun(run: RunSummary, api: RunRuntime, context: Context): Promise<void> {
		if (this.#closed.signal.aborted) return;
		const conversationId = api.conversationId;
		if (this.#host?.childThread(conversationId) === true) return;
		// A turn a scheduled task started writes no notes: what it produces is the job's output, not something the user
		// said or settled. What such a run finds worth keeping, it stores itself (`memory_retain`). Turns that still wait
		// for a step stay as they are: the next answer somebody asked for has them looked at, this turn lying between.
		if (scheduledTaskOf(await api.entry(run.first, context)) !== undefined) return;
		this.#steps.get(conversationId)?.stop.abort();
		const before = this.#pending.get(conversationId);
		const pending: Pending = { first: before?.first ?? run.first, turns: (before?.turns ?? 0) + 1 };
		this.#pending.set(conversationId, pending);
		let step: Step | undefined;
		try {
			step = await this.#prepare(run, pending, api, context);
		} catch (error) {
			this.#log.warn("memory: a turn was not looked at; the next answer's memory step asks about it", { conversationId, first: pending.first, error: (error as Error).message });
			return;
		}
		if (step !== undefined) this.#start(step);
	}

	/** The thread's next request with the ask after it, or `undefined` when there is nothing to ask now. */
	async #prepare(run: RunSummary, pending: Pending, api: RunRuntime, context: Context): Promise<Step | undefined> {
		const conversationId = api.conversationId;
		// The model and thinking level the run's answer was written with: the request whose cache this one reads.
		const answer = (await api.entry(run.answer, context))?.model?.findLast((message): message is AssistantMessage => message.role === "assistant");
		if (answer === undefined) throw new Error("the run's answer has no message");
		const model = api.models.getModel(answer.provider, answer.model) as Model<never> | undefined;
		if (model === undefined) throw new Error(`cannot resolve ${answer.provider}/${answer.model}`);
		const view = await api.context(conversationId, context, { at: run.last });
		// Right after an answer the provider's cache holds the thread, unless it keeps none or the answer took longer than
		// the cache lasts (`cacheHolds`); a request that would read the whole thread again is not sent, and its turns wait
		// for an answer that writes the cache.
		const cache = cacheHolds(answeredOf(view.messages), model, api.now());
		if (!cache.holds && cache.known) {
			this.#log.info("memory: the prompt cache does not hold the thread, so its turns wait for the next answer", { conversationId, first: pending.first, why: cache.why });
			return undefined;
		}
		// A run continued without a message (`/continue` after an undone step) starts at the agent's answer: its turn
		// starts at the message that answer is to, the last one before it.
		const within = (from: number) => view.entries.filter((entry) => entry.id >= from && entry.id <= run.last);
		const first = turnStart(within(pending.first)) !== undefined ? pending.first : view.entries.findLast((entry) => entry.id < pending.first && turnStart([entry]) !== undefined)?.id;
		const start = first === undefined ? undefined : turnStart(within(first));
		if (first === undefined || start === undefined) {
			this.#pending.delete(conversationId);
			return undefined;
		}
		const agent = await api.agent(context);
		const extensions = agent.extensions ?? [];
		const messages = [...(await requestMessages(api, extensions, view.messages, context)), askMessage(model, memoryNotesPrompt(start.text, pending.turns))];
		const session = await api.snapshot(ProviderDoc, conversationId, context);
		const thinkingLevel = (answer as { thinkingLevel?: string }).thinkingLevel ?? agent.thinkingLevel;
		// The agent's own request options (pi-durable's generation task); not `deferred`: the notes are waited for.
		const { deferred: _deferred, ...stream } = api.settings.stream;
		const options: SimpleStreamOptions = {
			...stream,
			...(session === undefined ? {} : { sessionId: session.sessionId }),
			...(thinkingLevel === undefined || thinkingLevel === "off" ? {} : { reasoning: thinkingLevel as never }),
			// Sent after the run has ended: a payload hook gets the run's api, for what it reads (t3-priority, the
			// conversation id); one that wrote through it would fail the step, which leaves its turns to the next.
			onPayload: (payload: unknown) => requestPayload(api, extensions, model, payload, BACKGROUND_CONTEXT),
		} as SimpleStreamOptions;
		return { conversationId, pending, first, last: run.last, ...(start.at === undefined ? {} : { startedAt: start.at }), model, messages, options, api };
	}

	/** Send a step off the run. Stored, or nothing worth storing: its turns are done. Otherwise they wait. */
	#start(step: Step): void {
		const stop = new AbortController();
		const signal = AbortSignal.any([stop.signal, this.#closed.signal, AbortSignal.timeout(NOTES_TIMEOUT_MS)]);
		const done = (async () => {
			try {
				await this.#write(step, signal);
				if (this.#pending.get(step.conversationId) === step.pending) this.#pending.delete(step.conversationId);
			} catch (error) {
				if (this.#closed.signal.aborted) return;
				if (stop.signal.aborted) this.#log.info("memory: the thread went on before its turn was written; the next answer's memory step asks about it", { conversationId: step.conversationId, first: step.first });
				else this.#log.warn("memory: a turn was not stored; the next answer's memory step asks about it", { conversationId: step.conversationId, first: step.first, error: (error as Error).message });
			} finally {
				if (this.#steps.get(step.conversationId)?.stop === stop) this.#steps.delete(step.conversationId);
			}
		})();
		this.#steps.set(step.conversationId, { stop, done });
	}

	/** Ask, answer the model's tool calls with a refusal, and store the notes as the turns' document. */
	async #write(step: Step, signal: AbortSignal): Promise<void> {
		const messages = [...step.messages];
		let reply: AssistantMessage | undefined;
		const started = performance.now();
		const used = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
		for (let round = 0; round <= NOTES_MAX_TOOL_ROUNDS; round++) {
			reply = await step.api.models.completeSimple(step.model, { messages }, { ...step.options, signal });
			if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage ?? reply.stopReason);
			for (const key of ["input", "cacheRead", "cacheWrite", "output"] as const) used[key] += reply.usage[key];
			const calls = reply.content.filter((block) => block.type === "toolCall");
			if (calls.length === 0) break;
			if (round === NOTES_MAX_TOOL_ROUNDS) throw new Error("the model kept calling tools in the memory step");
			messages.push(reply, ...calls.map((call): ToolResultMessage => ({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: MEMORY_NOTES_NO_TOOLS }], isError: true, timestamp: Date.now() })));
		}
		const written = reply!.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("").trim();
		const notes = this.#host?.scrub(written) ?? written;
		// What the step cost, for both outcomes: nearly all of its input should be `cacheRead`.
		const cost = { conversationId: step.conversationId, first: step.first, turns: step.pending.turns, ms: Math.round(performance.now() - started), ...used };
		if (notes === "" || /^NOTHING\.?$/iu.test(notes)) {
			this.#log.info("memory: nothing to remember from a turn", cost);
			return;
		}
		signal.throwIfAborted();
		// Storing is not the provider's work: the thread going on does not stop it.
		await this.#client.retain(this.config.bank, notes, {
			documentId: documentOf(step.conversationId, step.first),
			context: MEMORY_NOTES_CONTEXT,
			metadata: { conversationId: String(step.conversationId), firstEntry: String(step.first), lastEntry: String(step.last) },
			...(step.startedAt === undefined ? {} : { timestamp: new Date(step.startedAt) }),
			async: true,
			signal: signalWithin(RETAIN_TIMEOUT_MS, this.#closed.signal),
		});
		this.#log.info("memory: notes stored for a turn", { ...cost, lines: notes.split("\n").filter((line) => line.trim() !== "").length });
	}

	/** The memory step after each run that answered; the thread's next request stops one still in flight. */
	extension(): Extension {
		return defineExtension({
			name: "hindsight",
			hooks: [
				hook(GenerationTask, {
					beforeRequest: async (_request, api) => {
						this.#steps.get(api.conversationId)?.stop.abort();
						return undefined;
					},
					afterRun: async (run, api, context) => {
						await this.#afterRun(run, api as RunRuntime, context);
						return undefined;
					},
				}),
			],
		});
	}

	/** `memory_recall`, `memory_retain`, `memory_reflect` and the page tools, for scripts. */
	tools(): ToolRegistration[] {
		const bank = this.config.bank;
		const client = this.#client;
		// A page tool's answer: JSON text, and the same value for a script.
		const json = <T>(value: T) => ({ output: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], structuredOutput: value });
		return [
			defineTool({
				name: "memory_recall",
				description: MEMORY_RECALL_DESCRIPTION,
				parameters: object({
					query: str({ minLength: 1, maxLength: 2_000, description: MEMORY_RECALL_PARAMETERS.query }),
					maxTokens: opt(int({ minimum: 100, maximum: 8_192, description: MEMORY_RECALL_PARAMETERS.maxTokens })),
				}),
				callers: ["tools"],
				async execute(args, _api, context) {
					const response = await client.recall(bank, args.query, { ...recallOptions(), maxTokens: args.maxTokens ?? 2_048, ...stoppedWith(context) });
					const memories = (response.results ?? []) as Recalled[];
					return { output: [{ type: "text" as const, text: memories.length === 0 ? "No memories found." : memories.map(memoryLine).join("\n") }] };
				},
			}),
			defineTool({
				name: "memory_retain",
				description: MEMORY_RETAIN_DESCRIPTION,
				parameters: object({ content: str({ minLength: 1, maxLength: 20_000, description: MEMORY_RETAIN_PARAMETERS.content }) }),
				callers: ["tools"],
				async execute(args, api, context) {
					const conversationId = (api as { conversationId?: ConversationId } | undefined)?.conversationId;
					await client.retain(bank, args.content, {
						context: MEMORY_RETAIN_CONTEXT,
						metadata: { source: "memory_retain", ...(conversationId === undefined ? {} : { conversationId: String(conversationId) }) },
						async: true,
						...stoppedWith(context),
					});
					return { output: [{ type: "text" as const, text: "Saved to long-term memory." }] };
				},
			}),
			defineTool({
				name: "memory_reflect",
				description: MEMORY_REFLECT_DESCRIPTION,
				parameters: object({
					query: str({ minLength: 1, maxLength: 2_000, description: MEMORY_REFLECT_PARAMETERS.query }),
					context: opt(str({ maxLength: 2_000, description: MEMORY_REFLECT_PARAMETERS.context })),
				}),
				callers: ["tools"],
				async execute(args, _api, context) {
					const answer = await client.reflect(bank, args.query, { ...(args.context === undefined ? {} : { context: args.context }), budget: "mid", ...stoppedWith(context) });
					return { output: [{ type: "text" as const, text: answer.text }] };
				},
			}),
			defineTool({
				name: "memory_pages_list",
				description: MEMORY_PAGES_LIST_DESCRIPTION,
				parameters: object({}),
				structuredOutputSchema: object({ roots: arr(SHOWN_TREE) }),
				callers: ["tools"],
				async execute(_args, _api, context) {
					const tree = await client.getKnowledgeBaseTree(bank, stoppedWith(context));
					return json({ roots: (tree.roots as readonly WikiNode[]).map((node) => nodeShown(node, true)) });
				},
			}),
			defineTool({
				name: "memory_pages_search",
				description: MEMORY_PAGES_SEARCH_DESCRIPTION,
				parameters: object({
					query: str({ minLength: 1, maxLength: 2_000, description: MEMORY_PAGES_SEARCH_PARAMETERS.query }),
					limit: opt(int({ minimum: 1, maximum: 50, description: MEMORY_PAGES_SEARCH_PARAMETERS.limit })),
				}),
				structuredOutputSchema: object({ results: arr(object({ id: str(), name: str(), sourceQuery: opt(str()), snippet: str() })) }),
				callers: ["tools"],
				async execute(args, _api, context) {
					const found = await client.searchKnowledgeBase(bank, args.query, {
						...(args.limit === undefined ? {} : { limit: args.limit }),
						...stoppedWith(context),
					});
					// As a node is shown; not the score, which says where a page ranked among these and not how well it fits.
					const results = found.results.map((result) => ({ id: result.id, name: result.name, ...(typeof result.source_query === "string" ? { sourceQuery: result.source_query } : {}), snippet: result.snippet }));
					return json({ results });
				},
			}),
			defineTool({
				name: "memory_pages_read",
				description: MEMORY_PAGES_READ_DESCRIPTION,
				parameters: object({ pageId: str({ minLength: 1, description: MEMORY_PAGES_READ_PARAMETERS.pageId }) }),
				callers: ["tools"],
				async execute(args, _api, context) {
					const page = await client.getKnowledgePage(bank, args.pageId, stoppedWith(context));
					return { output: [{ type: "text" as const, text: page.markdown }] };
				},
			}),
			// The page tools give a page a name, a question and a place. Not Hindsight's tags: a page with tags is written
			// only from memories that carry every one of them, and nothing stored here carries any, so it would come out
			// empty. Not its token budget either: nothing tells the agent what to choose, and the default is a page's size.
			defineTool({
				name: "memory_pages_create",
				description: MEMORY_PAGES_CREATE_DESCRIPTION,
				parameters: object({
					name: str({ minLength: 1, maxLength: 200, description: MEMORY_PAGES_CREATE_PARAMETERS.name }),
					sourceQuery: str({ minLength: 1, maxLength: 2_000, description: MEMORY_PAGES_CREATE_PARAMETERS.sourceQuery }),
					parentId: opt(str({ minLength: 1, description: MEMORY_PAGES_CREATE_PARAMETERS.parentId })),
				}),
				structuredOutputSchema: object({ id: str(), note: str() }),
				callers: ["tools"],
				async execute(args, _api, context) {
					const created = await client.createKnowledgePage(bank, args.name, args.sourceQuery, {
						...(args.parentId === undefined ? {} : { parentId: args.parentId }),
						...stoppedWith(context),
					});
					// Hindsight writes the page after it has answered: an agent that reads it back at once is told why it is empty.
					return json({ id: created.page_id, note: MEMORY_PAGE_CREATED_NOTE });
				},
			}),
			defineTool({
				name: "memory_pages_create_folder",
				description: MEMORY_PAGES_CREATE_FOLDER_DESCRIPTION,
				parameters: object({
					name: str({ minLength: 1, maxLength: 200, description: MEMORY_PAGES_CREATE_FOLDER_PARAMETERS.name }),
					parentId: opt(str({ minLength: 1, description: MEMORY_PAGES_CREATE_FOLDER_PARAMETERS.parentId })),
				}),
				structuredOutputSchema: SHOWN_NODE,
				callers: ["tools"],
				async execute(args, _api, context) {
					const created = await client.createKnowledgeFolder(bank, args.name, {
						...(args.parentId === undefined ? {} : { parentId: args.parentId }),
						...stoppedWith(context),
					});
					return json(nodeShown(created, false));
				},
			}),
			defineTool({
				name: "memory_pages_update",
				description: MEMORY_PAGES_UPDATE_DESCRIPTION,
				parameters: object({
					nodeId: str({ minLength: 1, description: MEMORY_PAGES_UPDATE_PARAMETERS.nodeId }),
					name: opt(str({ minLength: 1, maxLength: 200, description: MEMORY_PAGES_UPDATE_PARAMETERS.name })),
					parentId: opt(str({ minLength: 1, description: MEMORY_PAGES_UPDATE_PARAMETERS.parentId })),
					sourceQuery: opt(str({ minLength: 1, maxLength: 2_000, description: MEMORY_PAGES_UPDATE_PARAMETERS.sourceQuery })),
				}),
				structuredOutputSchema: object({ ...NODE_FIELDS, note: opt(str()) }),
				callers: ["tools"],
				async execute(args, _api, context) {
					const updated = await client.updateKnowledgeNode(bank, args.nodeId, {
						...(args.name === undefined ? {} : { name: args.name }),
						...(args.parentId === undefined ? {} : { parentId: args.parentId }),
						...(args.sourceQuery === undefined ? {} : { sourceQuery: args.sourceQuery }),
						...stoppedWith(context),
					});
					// A new question is answered after Hindsight has: the page shows its old text until then.
					return json({ ...nodeShown(updated, false), ...(args.sourceQuery === undefined ? {} : { note: MEMORY_PAGE_REWRITTEN_NOTE }) });
				},
			}),
			defineTool({
				name: "memory_pages_delete",
				description: MEMORY_PAGES_DELETE_DESCRIPTION,
				parameters: object({ nodeId: str({ minLength: 1, description: MEMORY_PAGES_DELETE_PARAMETERS.nodeId }) }),
				callers: ["tools"],
				async execute(args, _api, context) {
					await client.deleteKnowledgeNode(bank, args.nodeId, stoppedWith(context));
					return { output: [{ type: "text" as const, text: "Deleted." }] };
				},
			}),
		];
	}
}
