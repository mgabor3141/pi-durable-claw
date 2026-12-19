// Tool-result ergonomics and the confirmation text of write and edit: concise validation errors, an expected call
// signature, warnings for unknown fields of open schemas without failing the call, and counts instead of paths.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { createRegistry, defineTool, Harness, type ToolRegistration } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { afterEach, expect, it } from "vitest";
import { harnessExtensions } from "../src/harness.ts";
import { onMachine } from "../src/machines.ts";
import { object } from "../src/schema.ts";
import { conciseValidation, expectedSignature, toolResultsExtension, unknownArgumentWarning } from "../src/tool-results.ts";
import { workspaceTools } from "../src/tools.ts";

const dirs: string[] = [];
afterEach(async () => void (await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))));

it("the expected signature, the concise error, and the warning", () => {
	const closed = { parameters: obj({ path: str(), content: str() }) };
	const open = { parameters: obj({ path: str(), content: str(), machine: opt(str()) }, { open: true }) };
	expect(expectedSignature("write", closed)).toBe("write(args: { path: string; content: string })");
	expect(conciseValidation('Validation failed for tool "write":\n  - path: missing\n\nReceived arguments:\n{"content":"x"}', "write", closed)).toBe(
		"Invalid arguments for write:\n  - path: missing\nExpected: write(args: { path: string; content: string })",
	);
	expect(unknownArgumentWarning("write", open, { path: "a", content: "b", timeout: 5 })).toBe('Warning: write has no parameter "timeout"; ignored. Valid parameters: path, content, machine.');
	expect(unknownArgumentWarning("write", open, { path: "a", content: "b" })).toBeUndefined();
	expect(unknownArgumentWarning("write", closed, { path: "a", content: "b", timeout: 5 })).toBeUndefined();
});

it("the harness shows concise invalid arguments, warns about ignored open fields but still runs, and fails closed schemas", { timeout: 60_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "claw-tool-results-"));
	dirs.push(dir);
	const probe = defineTool({
		name: "probe",
		description: "Probe.",
		parameters: object({ value: str() }),
		structuredOutputSchema: object({ ok: bool(), value: str() }),
		callers: ["tools"],
		execute: async (args: { value: string }) => ({ output: [{ type: "text", text: "probe" }], structuredOutput: { ok: true, value: args.value } }),
	}) as ToolRegistration;
	const strict = defineTool({
		name: "strict",
		description: "Strict.",
		parameters: obj({ value: str() }),
		execute: async () => ({ output: [{ type: "text", text: "strict" }] }),
	}) as ToolRegistration;
	const registry = createRegistry();
	for (const extension of harnessExtensions({ extraTools: [probe, strict] })) registry.install(extension);
	registry.install(toolResultsExtension(registry));
	const faux = fauxProvider({ provider: "faux" });
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("write", { path: join(dir, "invalid.txt") }, { id: "invalid" }),
				fauxToolCall("write", { path: join(dir, "warn.txt"), content: "a\nb\n", timeout: 5 }, { id: "warn" }),
				fauxToolCall("strict", { value: "ok", junk: true }, { id: "strict" }),
				fauxToolCall("codemode", { code: 'return await tools.probe({ value: "x", unexpected: true });' } as never, { id: "probe" }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
	]);
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "durable.db")), { models, registry, env: () => new NodeExecutionEnv({ cwd: dir }) }, ctx);
	try {
		const conversation = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: faux.models[0]!.id }, cwd: dir } });
		await conversation.submit({ type: "input", content: "go" }, ctx);
		await conversation.waitForIdle(ctx);
		const results = (await conversation.context(ctx)).messages.filter((message): message is Extract<Message, { role: "toolResult" }> => message.role === "toolResult");
		const textOf = (message: (typeof results)[number]) => message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(results.map((message) => message.toolName)).toEqual(["write", "write", "strict", "codemode"]);
		const invalid = results[0]!;
		expect(invalid.isError).toBe(true);
		expect(textOf(invalid)).toContain("Invalid arguments for write:");
		expect(textOf(invalid)).toContain("content: missing");
		expect(textOf(invalid)).toContain("Expected: write(args: {");
		expect(textOf(invalid)).not.toContain("Received arguments");
		await expect(readFile(join(dir, "invalid.txt"), "utf8")).rejects.toThrow();
		const warned = results[1]!;
		expect(warned.isError).not.toBe(true);
		expect(textOf(warned)).toContain("Successfully wrote 2 lines (4 chars) in your workspace.");
		expect(textOf(warned)).toContain('Warning: write has no parameter "timeout"; ignored. Valid parameters: path, content.');
		await expect(readFile(join(dir, "warn.txt"), "utf8")).resolves.toBe("a\nb\n");
		const closed = results[2]!;
		expect(closed.isError).toBe(true);
		expect(textOf(closed)).toContain("Invalid arguments for strict:");
		expect(textOf(closed)).not.toContain("Warning: strict has no parameter");
		const scripted = results[3]!;
		expect(textOf(scripted)).toContain("_warning");
		expect(textOf(scripted)).toContain("probe has no parameter");
		expect(textOf(scripted)).toContain("unexpected");
	} finally {
		await harness.close(ctx);
	}
});

it("write and edit count lines and blocks, and a machine call drops the workspace suffix and records the machine", async () => {
	const dir = await mkdtemp(join(tmpdir(), "claw-confirm-"));
	dirs.push(dir);
	const env = new NodeExecutionEnv({ cwd: dir });
	const tools = workspaceTools();
	const write = tools.find((tool) => tool.name === "write")!;
	const edit = tools.find((tool) => tool.name === "edit")!;
	const textOf = (result: { output?: readonly { type: string; text?: string }[] }) => (result.output ?? []).flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("");
	const wrote = await write.execute({ path: "note.txt", content: "a\nb\n" } as never, { conversationId: 1, env } as never, ctx as never);
	expect(textOf(wrote)).toBe("Successfully wrote 2 lines (4 chars) in your workspace.");
	const edited = await edit.execute({ path: "note.txt", edits: [{ oldText: "a\nb\n", newText: "a\nb\nc\n" }] } as never, { conversationId: 1, env } as never, ctx as never);
	expect(textOf(edited)).toBe("Successfully replaced 1 block (+1/-0 lines) in your workspace.");
	expect(await readFile(join(dir, "note.txt"), "utf8")).toBe("a\nb\nc\n");
	const remote = onMachine(write, { env: async () => env } as never);
	const remoteWrote = await remote.execute({ path: "remote.txt", content: "remote\n", machine: "box" } as never, { conversationId: 1, env } as never, ctx as never);
	expect(textOf(remoteWrote)).toBe("Successfully wrote 1 line (7 chars).");
	expect(remoteWrote.details).toEqual({ machine: "box" });
	expect(await readFile(join(dir, "remote.txt"), "utf8")).toBe("remote\n");
});