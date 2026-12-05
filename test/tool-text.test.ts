// What the model reads of every harness tool: each description and parameter schema, and the namespace lines, as one
// file. A change to any of them shows here as a diff of the text itself, and a change that should leave the text as it
// is (moving it between files) shows that it did.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { harnessExtensions, MEMORY_NAMESPACE, THREAD_NAMESPACE } from "../src/harness.ts";
import { Hindsight } from "../src/hindsight.ts";
import { Machines } from "../src/machines.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { fileSource } from "./fixtures/mcp-config.ts";
import { SecretStore } from "../src/secrets.ts";

const dirs: string[] = [];
afterAll(async () => {
	await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

it("every tool's description and parameters, as the model reads them", async () => {
	const dir = await mkdtemp(join(tmpdir(), "claw-tool-text-"));
	dirs.push(dir);
	const quiet = { info() {}, warn() {}, error() {}, debug() {} };
	const memory = new Hindsight({ url: "http://unused", bank: "b" }, quiet as never);
	const machines = new Machines({ dir: join(dir, "machines"), approvalMs: 3_600_000, bridge: new Promise<never>(() => {}) });
	const mcp = new McpManager({ source: fileSource(join(dir, "mcp.json")) });
	const extensions = [
		...harnessExtensions({
			extraTools: memory.tools(),
			web: { searxngUrl: "http://searxng:8080", readerUrl: "http://reader:8000" },
			browser: true,
			secrets: { store: new SecretStore(join(dir, "secrets.json")), log: quiet as never },
			machines,
		}),
		mcp.extension(),
	];
	// codemode's own tools are pi's text, not the harness's.
	const tools = extensions.flatMap((extension) => extension.tools ?? []).filter((tool) => !tool.name.includes("codemode"));
	const text = [
		`## namespace ${MEMORY_NAMESPACE.name}\n${MEMORY_NAMESPACE.description}`,
		`## namespace ${THREAD_NAMESPACE.name}\n${THREAD_NAMESPACE.description}`,
		...tools.map((tool) => `## ${tool.name}\n${tool.description}\n${JSON.stringify(tool.parameters, null, 2)}`),
	].join("\n\n");
	await expect(`${text}\n`).toMatchFileSnapshot("./__snapshots__/tool-text.txt");
});
