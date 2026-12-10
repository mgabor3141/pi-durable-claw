import { describe, expect, it } from "vitest";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { compactionExtension, previousSummary } from "../src/compaction.ts";

const model = { provider: "fake", id: "fake", api: "fake", maxTokens: 8192 } as never;

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "fake" as never,
		provider: "fake" as never,
		model: "fake",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	};
}

function user(text: string): Message {
	return { role: "user", content: text, timestamp: 0 };
}

function assistant(text: string): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "fake" as never,
		provider: "fake" as never,
		model: "fake",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	};
}

function entry(id: string, kind: string, messages: readonly Message[]) {
	return { id, kind, conversationId: 1, model: messages } as never;
}

function fakeApi(summary = "## Goal\nsummarized", entries: Record<string, unknown> = {}) {
	const prompts: string[] = [];
	const api = {
		models: {
			getModel: () => model,
			completeSimple: async (_model: unknown, context: { messages: readonly Message[] }) => {
				const content = context.messages.at(-1)?.content;
				const text = typeof content === "string" ? content : content?.flatMap((block) => ("text" in block ? [block.text] : [])).join("") ?? "";
				prompts.push(text);
				return reply(summary);
			},
		},
		agent: async () => ({ model: { provider: "fake", modelId: "fake" }, thinkingLevel: "off" }),
		entry: async (id: string) => entries[id],
	};
	return { api, prompts };
}

async function run(compaction: unknown, api: unknown): Promise<{ summary: string } | undefined> {
	const handlers = compactionExtension().hooks?.[0]?.handlers as { beforeCompact: Function };
	return (await handlers.beforeCompact(compaction, api, { abortSignal: undefined })) as { summary: string } | undefined;
}

describe("compaction", () => {
	it("asks with the DeepSeek harness's instruction, verbatim", async () => {
		const messages = [user("fix the tests"), assistant("done")];
		const { api, prompts } = fakeApi("summarized");
		const result = await run({ firstKept: "keep", instructions: undefined, entries: [entry("u", "pi.user", [user("fix")])], messages }, api);

		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("You are performing a CONTEXT CHECKPOINT COMPACTION.");
		expect(prompts[0]).toContain("- Current progress and key decisions made");
		expect(prompts[0]).toContain("- Any critical data, examples, or references needed to continue");
		expect(prompts[0]).toContain("- Output only the checkpoint text: do not call any tool.");
		expect(prompts[0]).toContain("preserve facts that are still true and merge newer information");
		// Nothing of pi's own format survives.
		expect(prompts[0]).not.toContain("## Goal");
		expect(prompts[0]).not.toContain("Keep each section concise");
		expect(result?.summary).toBe("summarized");
	});

	it("leaves the previous summary in the conversation, for the merge rule", async () => {
		const wrapped = "The conversation history before this point was compacted into the following summary:\n\n<summary>\nold goal\n</summary>";
		const messages = [user(wrapped), user("next"), assistant("done")];
		const { api, prompts } = fakeApi("new");
		const result = await run(
			{ firstKept: "keep", instructions: undefined, entries: [entry("c", "pi.compaction", [user(wrapped)]), entry("u", "pi.user", [user("next")])], messages },
			api,
		);

		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("<summary>");
		expect(prompts[0]).toContain("old goal");
		expect(prompts[0]).not.toContain("<previous-summary>");
		expect(result?.summary).toBe("new");
	});

	it("keeps the previous-summary helper usable independently", () => {
		expect(previousSummary(entry("c", "pi.compaction", [user("x<summary>\nhi\n</summary>")]))).toBe("hi");
		expect(previousSummary(entry("u", "pi.user", [user("hi")]))).toBeUndefined();
	});
});
