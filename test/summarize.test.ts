import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Context } from "@earendil-works/chord/context";
import { summarizeTools } from "../src/summarize.ts";
import { fifo, localWorkspace } from "./fixtures/local-workspace.ts";

const context = { abortSignal: undefined } as unknown as Context;

function fakeApi(text: string, summary = "a summary") {
	let seen = "";
	return {
		api: {
			env: {
				openBinaryReader: async () => ({ ok: true, value: { info: async () => ({ ok: true, value: { kind: "file", size: Buffer.byteLength(text) } }), close: async () => {} } }),
				readTextFile: async () => ({ ok: true, value: text }),
			},
			agent: async () => ({ model: { provider: "mgabor", modelId: "batch" } }),
			models: {
				getModel: () => ({}),
				completeSimple: async (_model: unknown, prompt: unknown) => {
					seen = JSON.stringify(prompt);
					return { stopReason: "stop", content: [{ type: "text", text: summary }] };
				},
			},
		},
		seen: () => seen,
	};
}

describe("summarize", () => {
	it("reads a workspace file and sends it to the selected model", async () => {
		const { api, seen } = fakeApi("page text", "answer");
		const tool = summarizeTools()[0]!;
		const result = await (tool as any).execute({ path: "/home/agent/long-page.md", instruction: "What changed?" }, api, context);
		expect(result.structuredOutput).toEqual({ summary: "answer" });
		expect(seen()).toContain("page text");
		expect(seen()).toContain("What changed?");
	});

	it("refuses a file too large to summarize before it reads it", async () => {
		const { api } = fakeApi("x".repeat(600_001));
		api.env.readTextFile = async () => {
			throw new Error("read");
		};
		const tool = summarizeTools()[0]!;
		await expect((tool as any).execute({ path: "/home/agent/huge.log" }, api, context)).rejects.toThrow("input is too large (600001 bytes; max 200000 chars)");
	});

	it("still takes a file of up to 3 bytes for each character allowed, which may be within the limit as text", async () => {
		const { api, seen } = fakeApi("é".repeat(150_000));
		const tool = summarizeTools()[0]!;
		await (tool as any).execute({ path: "/home/agent/long.txt" }, api, context);
		expect(seen()).toContain("éééé");
	});

	it("refuses a device or a FIFO by name, instead of reading it without end", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pdc-summarize-"));
		const pipe = fifo(join(dir, "pipe"));
		const workspace = localWorkspace(dir);
		try {
			const { api } = fakeApi("");
			const tool = summarizeTools()[0]!;
			const summarizing = (tool as any).execute({ path: join(dir, "pipe") }, { ...api, env: workspace.env }, context).then(() => "summarized", (error: Error) => error.message);
			expect(await Promise.race([summarizing, new Promise((resolve) => setTimeout(() => resolve("still reading"), 2_000))])).toBe(
				`${join(dir, "pipe")}: not a regular file (a device, a pipe or a socket), so it is not read. Read from it with bash, with a bound such as head -c or timeout.`,
			);
		} finally {
			pipe.release();
			workspace.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("requires exactly one of path or text", async () => {
		const { api } = fakeApi("page text");
		const tool = summarizeTools()[0]!;
		await expect((tool as any).execute({ text: "x", path: "/x" }, api, context)).rejects.toThrow("exactly one");
	});
});
