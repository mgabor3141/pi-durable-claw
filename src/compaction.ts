import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, ModelThinkingLevel, SimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { serializeConversation } from "@earendil-works/pi-coding-agent";
import { askMessage, requestMessages, requestPayload } from "./on-conversation.ts";
import { answeredOf, cacheHolds, sentOf } from "./prompt-cache.ts";
import { COMPACTION_PROMPT, compactionPrompt, withCompactionFocus } from "./prompts.ts";
import {
	CompactionTask,
	LiveDoc,
	ProviderDoc,
	UsageDoc,
	defineExtension,
	hook,
	type CompactionHooks,
	type CompactionResult,
	type ContextView,
	type ConversationId,
	type EntryId,
	type EntryRecord,
	type TaskId,
	type Extension,
	type HookApi,
} from "@earendil-works/pi-durable";

/**
 * The summary of a compaction, written two ways.
 *
 * On the conversation (`summarizeOnConversation`): the conversation's own request prefix up to the compaction cut (its
 * system prompt, tools and messages, through the same request hooks and with the same options), with the DeepSeek
 * harness's instruction as one more user message. A provider's prompt cache matches a request's start byte for byte, so
 * this reads that prefix from the cache the agent's own requests wrote, at a tenth of the input price on Anthropic,
 * where a request of its own (another system prompt, the conversation as text) pays for every token again. Claude Code,
 * opencode and Codex summarize this way. Only the span that is replaced is in the request: the kept tail stays
 * verbatim beside the summary, and describing it twice is what the DeepSeek harness's shape avoids.
 *
 * From a transcript (`summarize`): the same instruction over the span serialized as text. It is what is left when the
 * first way cannot work: the context is already too long for the model (an `overflow` compaction, or a request the
 * provider refuses), the model would not write a summary, or the first way would cost more (`cheaperFromTranscript`:
 * the cache has expired, so the span would be written to it again for one request). All prompt text lives in
 * `prompts.ts`.
 */

/** A compaction hook's `api` is its task's runtime; these are the parts of it used here. */
type CompactionRuntime = HookApi & {
	readonly taskId: TaskId<CompactionResult>;
	readonly signal?: AbortSignal;
	readonly settings: { readonly stream: SimpleStreamOptions & { readonly deferred?: unknown } };
	agent(context: Context): Promise<{
		model?: { provider: string; modelId: string };
		thinkingLevel: ModelThinkingLevel;
		extensions?: readonly Extension[];
	}>;
	entry(id: EntryId, context: Context): Promise<EntryRecord | undefined>;
	context(conversationId: ConversationId, context: Context, options?: { readonly at?: EntryId }): Promise<ContextView>;
	commit(change: (tx: any) => unknown, context: Context): Promise<void>;
};

/** What a summary on the conversation cost, for whoever wants to see that the cache was read. */
export type SummaryUsage = { readonly conversationId: ConversationId; readonly model: string; readonly requests: number; readonly usage: Usage };

export type CompactionOptions = {
	/** Told of each summary written on the conversation: `usage.cacheRead` is what the provider's cache answered. */
	readonly summarized?: (summary: SummaryUsage) => void;
	/** Told why a summary on the conversation was given up for one from a transcript. */
	readonly gaveUp?: (conversationId: ConversationId, why: string) => void;
};

/**
 * A summary request the provider refused with a wait longer than pi waits inside a request (`PROVIDER_RETRY` in
 * `harness.ts`): an exhausted plan, whose `retry-after` can be days. pi-durable's own summarizer would send the
 * request again on its retry policy, which knows nothing of that wait: every try fails, for hours, while the thread
 * shows only "Compacting". The hook declines the compaction instead, at the first such answer, and records it as pi
 * records a compaction that failed (`pi.live`'s `compactionFailure`, the provider's words), for the thread to show.
 */
class ProviderWaitError extends Error {}

/** The provider's error, when it is one that states a wait (pi-ai: "Server requested 314936s retry delay (max: 60s). …"). */
function statedWait(response: AssistantMessage): ProviderWaitError | undefined {
	const error = response.stopReason === "error" ? response.errorMessage : undefined;
	return error !== undefined && /Server requested \d+s retry delay/u.test(error) ? new ProviderWaitError(error) : undefined;
}

/** One request. An answer past this is a runaway, not a summary: measured summaries are 1.5-2.8k tokens, and
 * DeepSeek's own default cap is 65,536. */
const SUMMARY_MAX_TOKENS = 100_000;

type SummaryRequest = {
	readonly api: HookApi;
	readonly context: Context;
	readonly model: NonNullable<ReturnType<HookApi["models"]["getModel"]>>;
	readonly thinkingLevel?: ModelThinkingLevel;
};

/** The exact summary text of a previous compaction, without durable's presentation wrapper. */
export function previousSummary(entry: EntryRecord | undefined): string | undefined {
	if (entry?.kind !== "pi.compaction") return undefined;
	const wrapped = messageText(entry.model?.[0]);
	const start = wrapped.indexOf("<summary>\n");
	const end = wrapped.lastIndexOf("\n</summary>");
	if (start < 0 || end < start) return undefined;
	return wrapped.slice(start + "<summary>\n".length, end);
}

function messageText(message: Message | undefined): string {
	if (message?.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

async function summaryModel(api: CompactionRuntime, context: Context): Promise<{ model: NonNullable<ReturnType<HookApi["models"]["getModel"]>>; thinkingLevel?: ModelThinkingLevel } | undefined> {
	const agent = await api.agent(context);
	if (agent.model === undefined) return undefined;
	const model = api.models.getModel(agent.model.provider, agent.model.modelId);
	return model === undefined ? undefined : { model, thinkingLevel: agent.thinkingLevel };
}

function textOf(message: AssistantMessage): string | undefined {
	if (message.stopReason !== "stop") return undefined;
	if (message.content.some((block) => block.type === "toolCall")) return undefined;
	const text = message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.trim();
	return text.length === 0 ? undefined : text;
}

function addUsage(total: Usage, usage: Usage): void {
	total.input += usage.input;
	total.output += usage.output;
	total.cacheRead += usage.cacheRead;
	total.cacheWrite += usage.cacheWrite;
	total.totalTokens += usage.totalTokens;
	if (usage.cacheWrite1h !== undefined) total.cacheWrite1h = (total.cacheWrite1h ?? 0) + usage.cacheWrite1h;
	if (usage.reasoning !== undefined) total.reasoning = (total.reasoning ?? 0) + usage.reasoning;
	total.cost.input += usage.cost.input;
	total.cost.output += usage.cost.output;
	total.cost.cacheRead += usage.cost.cacheRead;
	total.cost.cacheWrite += usage.cost.cacheWrite;
	total.cost.total += usage.cost.total;
}

/** Summaries are spend, not conversation entries: record them in the conversation's `pi.usage` like durable does. */
async function recordUsage(request: SummaryRequest, response: AssistantMessage): Promise<void> {
	const runtime = request.api as CompactionRuntime;
	try {
		await runtime.commit(async (tx) => {
			const state = await tx.doc(UsageDoc, runtime.conversationId);
			const key = `${response.provider}/${response.model}`;
			const total = Object.hasOwn(state.models, key) ? state.models[key] : undefined;
			if (total === undefined) state.models[key] = JSON.parse(JSON.stringify(response.usage));
			else addUsage(total, response.usage);
		}, request.context);
	} catch {
		// The summary is still useful if the ledger write loses a race with a closing task.
	}
}

async function complete(request: SummaryRequest, prompt: string): Promise<string | undefined> {
	const options: SimpleStreamOptions = {
		cacheRetention: "none",
		maxTokens: SUMMARY_MAX_TOKENS,
		signal: request.context.abortSignal,
		...(request.thinkingLevel === undefined || request.thinkingLevel === "off" ? {} : { reasoning: request.thinkingLevel }),
	};
	const response = await request.api.models.completeSimple(
		request.model,
		{ messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] },
		options,
	);
	const wait = statedWait(response);
	if (wait !== undefined) throw wait;
	const text = textOf(response);
	if (text !== undefined) await recordUsage(request, response);
	return text;
}

async function summarize(
	compaction: Parameters<CompactionHooks["beforeCompact"]>[0],
	api: HookApi,
	context: Context,
): Promise<{ readonly kind: "summary"; readonly summary: string } | undefined> {
	const runtime = api as CompactionRuntime;
	const model = await summaryModel(runtime, context);
	if (model === undefined) return undefined;
	// The previous summary is the conversation's head message, block and all, so the instruction's merge rule sees it.
	const previous = previousSummary(compaction.entries[0]);
	if (compaction.messages.length === 0) return previous === undefined ? undefined : { kind: "summary", summary: previous };
	const request: SummaryRequest = { api: runtime, context, model: model.model, thinkingLevel: model.thinkingLevel };
	const summary = await complete(
		request,
		compactionPrompt(serializeConversation([...compaction.messages]), withCompactionFocus(COMPACTION_PROMPT, compaction.instructions)),
	);
	return summary === undefined ? undefined : { kind: "summary", summary };
}

/**
 * Where the conversation can be asked for a summary: its newest entry, or, while tools still run, the entry before the
 * answer that called them, since a request with a call and no result is refused. That is where the request in flight
 * ended too, so its cache entry is read whole. `null`: nothing before the open call.
 */
function askableEnd(view: ContextView): EntryId | undefined | null {
	const open = new Map<string, number>();
	view.contributions.forEach((messages, index) => {
		for (const message of messages) {
			if (message.role === "assistant") {
				for (const block of message.content) if (block.type === "toolCall") open.set(block.id, index);
			} else if (message.role === "toolResult") open.delete(message.toolCallId);
		}
	});
	if (open.size === 0) return undefined;
	const first = Math.min(...open.values());
	return first === 0 ? null : view.entries[first - 1]!.id;
}

/** A cached token's price against an uncached one's when the model has no prices: Anthropic's. */
const CACHE_READ_RATE = 0.1;

/**
 * Why a summary from a transcript costs less than one asked for on the conversation, or `undefined` when it does not.
 * On the conversation the request reads everything from the provider's cache, at a fraction of the input price, when
 * the cache still holds it (`cacheHolds`). When it does not, the whole context is written to the cache again, at more
 * than the input price, for an entry the compaction then makes useless, where a transcript of the summarized part is
 * shorter and paid once. pi's in-context compaction (earendil-works/pi#10577) decides the same way.
 */
export function cheaperFromTranscript(
	messages: readonly Message[],
	summarized: readonly Message[],
	model: { readonly provider: string; readonly id: string; readonly promptCache?: { readonly short?: number; readonly long?: number }; readonly cost?: unknown },
	now: number,
): string | undefined {
	const cache = cacheHolds(answeredOf(messages), model, now);
	if (!cache.holds) return cache.why;
	const cost = model.cost as { input?: number; cacheRead?: number } | undefined;
	const rate = cost?.input !== undefined && cost.input > 0 && cost.cacheRead !== undefined ? cost.cacheRead / cost.input : CACHE_READ_RATE;
	const cached = (sentOf(cache.last.usage) + cache.last.usage.output) * rate;
	const transcript = summarized.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
	return transcript < cached ? "the part to summarize is small: a transcript of it costs less than reading the whole context from the cache" : undefined;
}

/**
 * The summary, asked for at the end of the conversation itself (see the top of this file). `undefined` when it cannot
 * be had this way, with the reason told to `options.gaveUp`.
 */
async function summarizeOnConversation(
	compaction: Parameters<CompactionHooks["beforeCompact"]>[0],
	runtime: CompactionRuntime,
	context: Context,
	options: CompactionOptions,
): Promise<string | undefined> {
	const gaveUp = (why: string) => {
		options.gaveUp?.(runtime.conversationId, why);
		return undefined;
	};
	// The provider has refused this context as too long already; one more message on it is refused the same.
	if (compaction.reason === "overflow") return gaveUp("the context is over the model's window");
	if (typeof runtime.context !== "function" || runtime.settings === undefined) return gaveUp("the compaction task gives no access to the conversation's context");
	const agent = await runtime.agent(context);
	const model = agent.model === undefined ? undefined : runtime.models.getModel(agent.model.provider, agent.model.modelId);
	if (model === undefined) return gaveUp("the conversation has no model");
	const session = await runtime.snapshot(ProviderDoc, runtime.conversationId, context);
	// Without a provider session nothing was requested yet, so there is no cache to read either.
	if (session === undefined) return gaveUp("the conversation has sent no request yet");

	// Only the span that compaction replaces, as the DeepSeek harness asks: the kept tail stays verbatim beside the
	// summary, so describing it in the summary too would say the same thing twice. The request still starts with the
	// conversation's own prompt, tools and messages, so the provider reads it from the cache the thread wrote.
	const latest = await runtime.context(runtime.conversationId, context);
	const cut = latest.entries.findIndex((entry) => entry.id === compaction.firstKept);
	if (cut <= 0) return gaveUp("there is nothing before the part that is kept");
	let view = await runtime.context(runtime.conversationId, context, { at: latest.entries[cut - 1]!.id });
	const end = askableEnd(view);
	if (end === null) return gaveUp("tools are running and nothing precedes them");
	if (end !== undefined) view = await runtime.context(runtime.conversationId, context, { at: end });
	if (!view.messages.some((message) => message.role !== "system")) return gaveUp("there is nothing to summarize");

	// Whether the cache holds is decided by the last answered request, which is at the end of the conversation and not
	// at the end of the part being summarized.
	const cheaper = cheaperFromTranscript(latest.messages, compaction.messages, model, Date.now());
	if (cheaper !== undefined) return gaveUp(cheaper);

	const extensions = agent.extensions ?? [];
	const prompt = withCompactionFocus(COMPACTION_PROMPT, compaction.instructions);
	const messages: Message[] = [...(await requestMessages(runtime, extensions, view.messages, context)), askMessage(model, prompt)];
	// The agent's own request options (pi-durable's generation task): another retention, thinking level or session
	// would be another cache entry. Not `deferred`: a summary is waited for.
	const { deferred: _deferred, ...stream } = runtime.settings.stream;
	const request: SimpleStreamOptions = {
		...stream,
		maxTokens: SUMMARY_MAX_TOKENS,
		signal: runtime.signal ?? context.abortSignal,
		sessionId: session.sessionId,
		...(agent.thinkingLevel === "off" ? {} : { reasoning: agent.thinkingLevel }),
		onPayload: (payload: unknown) => requestPayload(runtime, extensions, model, payload, context),
	} as SimpleStreamOptions;

	const response = await runtime.models.completeSimple(model, { messages }, request);
	const wait = statedWait(response);
	if (wait !== undefined) throw wait;
	if (response.stopReason === "error" || response.stopReason === "aborted") return gaveUp(`the request failed: ${response.errorMessage ?? response.stopReason}`);
	await recordUsage({ api: runtime, context, model }, response);
	const text = textOf(response);
	if (text === undefined) {
		const calls = response.content.some((block) => block.type === "toolCall");
		return gaveUp(calls ? "the model called a tool instead of writing a summary" : response.stopReason === "length" ? "the summary did not fit the model's answer" : "the model wrote no summary");
	}
	options.summarized?.({ conversationId: runtime.conversationId, model: `${model.provider}/${model.id}`, requests: 1, usage: response.usage });
	return text;
}

export function compactionExtension(options: CompactionOptions = {}): Extension {
	return defineExtension({
		name: "compaction",
		hooks: [
			hook(CompactionTask, {
				beforeCompact: async (compaction, api, context) => {
					const runtime = api as CompactionRuntime;
					const declined = async (wait: ProviderWaitError) => {
						await runtime.commit(async (tx) => {
							(await tx.doc(LiveDoc, runtime.conversationId)).compactionFailure = { taskId: runtime.taskId, trigger: compaction.reason, error: wait.message };
						}, context);
						return { kind: "decline" } as const;
					};
					try {
						const summary = await summarizeOnConversation(compaction, runtime, context, options);
						if (summary !== undefined) return { kind: "summary", summary } as const;
					} catch (error) {
						if (context.abortSignal?.aborted === true) throw error;
						if (error instanceof ProviderWaitError) return declined(error);
						options.gaveUp?.(api.conversationId, error instanceof Error ? error.message : String(error));
					}
					try {
						return await summarize(compaction, api, context);
					} catch (error) {
						if (error instanceof ProviderWaitError) return declined(error);
						// A failed custom summary falls back to the durable task's own summarizer.
						return undefined;
					}
				},
			}),
		],
	});
}
