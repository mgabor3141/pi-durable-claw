// The host's shutdown closes the harness before the parts its tool calls use, so a call in flight is cut off as by a
// restart, not failed on a connection closed under it. Over real HTTP against the fake MCP server, with a faux model.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, expect, it } from "vitest";
import { fileSource } from "./fixtures/mcp-config.ts";
import { fakeMcpServer } from "./fixtures/mcp-http-server.ts";
import { HARNESS_SETTINGS, harnessExtensions } from "../src/harness.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { closeHarnessFirst } from "../src/shutdown.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

it("an MCP call in flight at shutdown is told it was interrupted after the restart, not that its connection closed", { timeout: 60_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "claw-shutdown-"));
	cleanup.push(() => rm(dir, { recursive: true, force: true }));
	const server = await fakeMcpServer();
	cleanup.push(server.close);
	server.fake.valid.add("t0ken");
	const config = join(dir, "mcp.json");
	await writeFile(config, JSON.stringify({ mcpServers: { docs: { type: "http", url: `${server.base}/mcp`, headers: { Authorization: "Bearer t0ken" } } } }));
	const faux = fauxProvider({ provider: "faux" });
	const models = createModels();
	models.setProvider(faux.provider);
	// The host's parts, as it opens them: the MCP servers' tools in the harness's registry.
	const open = async () => {
		const registry = createRegistry();
		for (const extension of harnessExtensions({})) registry.install(extension);
		const mcp = new McpManager({ source: fileSource(config), connectTimeoutMs: 5000, retryDelaysMs: [60_000] });
		await mcp.load();
		mcp.attach(registry);
		await mcp.start();
		const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "durable.db")), { models, registry, env: () => new NodeExecutionEnv({ cwd: dir }), settings: HARNESS_SETTINGS }, ctx);
		return { harness, mcp };
	};
	faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code: "return await tools.mcp__docs__whoami({})" }, { id: "call" })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
	let { harness, mcp } = await open();
	const conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: faux.models[0]!.id }, cwd: dir } }, ctx);
	// The server holds the call until the shutdown is over.
	let answer!: () => void;
	server.fake.nextCallAfter = new Promise((resolve) => (answer = resolve));
	await conversation.submit({ type: "input", content: "go" }, ctx);
	await expect.poll(() => server.fake.nextCallAfter === undefined, { timeout: 10_000 }).toBe(true);

	// The host's shutdown, with the parts this test has.
	await closeHarnessFirst(() => harness.close(ctx), () => mcp.close());
	answer();

	({ harness, mcp } = await open());
	cleanup.push(async () => {
		await harness.close(ctx);
		await mcp.close();
	});
	harness.resume();
	const again = (await harness.conversation(conversation.id, ctx))!;
	await again.waitForIdle(ctx);
	const results = (await again.context(ctx)).messages.filter((message): message is ToolResultMessage => message.role === "toolResult");
	const text = results.flatMap((result) => result.content.flatMap((block) => (block.type === "text" ? [block.text] : []))).join("\n");
	expect(text).toContain("Tool mcp__docs__whoami was interrupted and may have partially run");
	expect(text).not.toContain("MCP connection closed");
});
