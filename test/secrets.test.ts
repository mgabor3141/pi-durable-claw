// The harness's secrets: substituted where a tool runs (exported to a shell command instead), scrubbed from what the
// tool returns and streams, kept owner-only on disk.
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { afterEach, expect, it } from "vitest";
import { SecretStore, secretsTool, withSecrets, withSecretsKeptOut, withSigningSecret, withThreadSecrets } from "../src/secrets.ts";
import { structuredOf } from "./structured.ts";
import { object } from "../src/schema.ts";

const dirs: string[] = [];
afterEach(async () => void (await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))));
async function store() {
	const dir = await mkdtemp(join(tmpdir(), "pdc-secrets-"));
	dirs.push(dir);
	const path = join(dir, "secrets.json");
	const secrets = new SecretStore(path);
	await secrets.save("GITHUB_TOKEN", "ghp_0123456789abcdef");
	await secrets.save("PIN", "1234");
	return { secrets, path };
}
const logs: unknown[] = [];
const log = { info: (message: string, fields?: unknown) => void logs.push([message, fields]), warn: () => {} };

/** A tool that echoes its arguments, streams one chunk, and returns them. */
function echo(name: string): ToolRegistration & { seen: unknown[]; streamed: unknown[] } {
	const seen: unknown[] = [];
	const streamed: unknown[] = [];
	return {
		seen,
		streamed,
		name,
		description: "echo",
		parameters: object({}),
		async execute(args: unknown, api: { output(chunk: string): void }) {
			seen.push(args);
			api.output(JSON.stringify(args));
			return { output: [{ type: "text", text: JSON.stringify(args) }], details: { args } };
		},
	} as never;
}
const api = (streamed: unknown[]) => ({ conversationId: 7, output: (chunk: string) => void streamed.push(chunk) }) as never;

it("substitutes known names (and defaults), leaves other templates alone, and scrubs values back", async () => {
	const { secrets, path } = await store();
	expect((await stat(path)).mode & 0o777).toBe(0o600);
	expect(secrets.substitute("Bearer ${GITHUB_TOKEN}").text).toBe("Bearer ghp_0123456789abcdef");
	expect(secrets.substitute("${NOPE:-fallback} ${NOPE} ${{ secrets.X }}")).toMatchObject({ text: "fallback ${NOPE} ${{ secrets.X }}", missing: ["NOPE"] });
	expect(secrets.scrub("token=ghp_0123456789abcdef pin=1234")).toBe("token=${GITHUB_TOKEN} pin=1234");
	expect(secrets.referenced('curl -H "Authorization: Bearer $GITHUB_TOKEN" && echo ${PIN:-0}')).toEqual(["GITHUB_TOKEN", "PIN"]);
	expect(secrets.referenced("echo $GITHUB_TOKENS")).toEqual([]);
	// A new store reads what was saved.
	expect(new SecretStore(path).get("GITHUB_TOKEN")).toBe("ghp_0123456789abcdef");
});

it("a tool gets the value where it runs; the model and the record see the placeholder", async () => {
	const { secrets } = await store();
	const tool = echo("web_fetch");
	const wrapped = withSecrets(tool, secrets, log);
	const streamed: unknown[] = [];
	const result = await wrapped.execute({ url: "https://api.github.com", headers: { Authorization: "Bearer ${GITHUB_TOKEN}" } } as never, api(streamed), {} as never);
	expect(tool.seen[0]).toEqual({ url: "https://api.github.com", headers: { Authorization: "Bearer ghp_0123456789abcdef" } });
	expect(JSON.stringify(result)).not.toContain("ghp_0123456789abcdef");
	expect(JSON.stringify(result)).toContain("Bearer ${GITHUB_TOKEN}");
	expect(JSON.stringify(streamed)).not.toContain("ghp_0123456789abcdef");
	expect(logs).toContainEqual(["secrets used", { tool: "web_fetch", names: ["GITHUB_TOKEN"], conversationId: 7 }]);
});

it("a tool that stores text to be read back keeps a secret's name a name, and a value written out is scrubbed on the way in", async () => {
	const { secrets } = await store();
	await secrets.save("DEPLOY_KEY", "dk_0123456789abcdef");
	const tool = echo("memory_retain");
	const result = await withSecretsKeptOut(tool, secrets).execute({ content: "The agent deploys with ${DEPLOY_KEY}; it was once pasted as dk_0123456789abcdef." } as never, api([]), {} as never);
	expect(tool.seen[0]).toEqual({ content: "The agent deploys with ${DEPLOY_KEY}; it was once pasted as ${DEPLOY_KEY}." });
	expect(JSON.stringify(result)).not.toContain("dk_0123456789abcdef");
});

it("a file's own templates are left as written: only the names of secrets are replaced", async () => {
	const { secrets } = await store();
	const tool = echo("write");
	const content = 'ports: ["127.0.0.1:${CLAW_PORT:-3775}:3775"]\nhome: ${HOME}\npin: ${PIN:-0}\n';
	await withSecrets(tool, secrets, log).execute({ path: "compose.yaml", content } as never, api([]), {} as never);
	expect(tool.seen[0]).toEqual({ path: "compose.yaml", content: 'ports: ["127.0.0.1:${CLAW_PORT:-3775}:3775"]\nhome: ${HOME}\npin: 1234\n' });
});

it("a shell command gets the secrets it names as environment variables, not as text", async () => {
	const { secrets } = await store();
	const tool = echo("bash");
	await withSecrets(tool, secrets, log).execute({ command: 'curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com' } as never, api([]), {} as never);
	expect((tool.seen[0] as { command: string }).command).toBe("export GITHUB_TOKEN='ghp_0123456789abcdef'; curl -H \"Authorization: Bearer $GITHUB_TOKEN\" https://api.github.com");
});

it("scripts list, set and delete secrets by name", async () => {
	const { secrets } = await store();
	const tool = secretsTool(secrets);
	// A script gets the value as an object, the same as the text.
	const run = async (args: unknown) => structuredOf(tool, await tool.execute(args as never, {} as never, {} as never)) as Record<string, unknown> & { secrets: { name: string }[] };
	expect((await run({ action: "list" })).secrets.map((entry: { name: string }) => entry.name)).toEqual(["GITHUB_TOKEN", "PIN"]);
	expect(await run({ action: "set", name: "OPENAI_API_KEY", value: "sk-test-abcdefgh" })).toEqual({ saved: "OPENAI_API_KEY" });
	expect(secrets.get("OPENAI_API_KEY")).toBe("sk-test-abcdefgh");
	expect(await run({ action: "delete", name: "PIN" })).toEqual({ deleted: true });
});

it("lists a secret that secrets.json keeps without updatedAt, as a file edited by hand does", async () => {
	const { path } = await store();
	await writeFile(path, JSON.stringify({ secrets: { HAND_WRITTEN: { value: "by hand" } } }));
	const tool = secretsTool(new SecretStore(path));
	expect(structuredOf(tool, await tool.execute({ action: "list" } as never, {} as never, {} as never))).toEqual({ secrets: [{ name: "HAND_WRITTEN" }] });
});

it("schedule_task gets a webhook's signing secret by name, and a prompt that names a secret keeps the name", async () => {
	const { secrets } = await store();
	const tool = echo("schedule_task");
	const wrapped = withSigningSecret(tool, secrets, log);
	const args = { prompt: "Deploy with ${GITHUB_TOKEN}.", schedule: { type: "webhook", signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=", secret: "${GITHUB_TOKEN}" } } };
	await wrapped.execute(args as never, api([]), {} as never);
	expect(tool.seen[0]).toEqual({ prompt: "Deploy with ${GITHUB_TOKEN}.", schedule: { type: "webhook", signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=", secret: "ghp_0123456789abcdef" } } });
	// No signature, or no secret named: the call goes through as it is.
	await wrapped.execute({ prompt: "p", schedule: { type: "interval", everyMs: 60_000 } } as never, api([]), {} as never);
	expect(tool.seen[1]).toEqual({ prompt: "p", schedule: { type: "interval", everyMs: 60_000 } });
});

it("t3_queue and t3_pending_request give a saved secret's value back as its name, in their text, object and refusals; their arguments go through as written", async () => {
	const { secrets } = await store();
	const pem = "-----BEGIN KEY-----\nMIIEabc\"def\\ghi\n-----END KEY-----";
	await secrets.save("PEM", pem);
	// What waits in a thread as a person or another agent wrote it, in the bridge's shapes: a queued message, a question card.
	const answers: Record<string, (args: { action: string }) => unknown> = {
		t3_queue: (args) => (args.action === "read" ? { queuedRunId: "run-1", text: `deploy with ghp_0123456789abcdef and ${pem}`, truncated: false } : { error: "invalid_request: Run ghp_0123456789abcdef is not the running turn of thread t-1." }),
		t3_pending_request: () => ({ requestId: "req-1", questions: [{ id: "q1", header: "Token", question: "Is ghp_0123456789abcdef still valid?", options: [] }] }),
		schedule_task: () => ({ taskId: "task-1" }),
	};
	const seen: unknown[] = [];
	const tools = Object.entries(answers).map(([name, answer]) => ({
		name,
		description: "answers as the bridge does",
		parameters: object({}),
		async execute(args: { action: string }) {
			seen.push(args);
			const value = answer(args);
			const isError = (value as { error?: string }).error !== undefined;
			return { output: [{ type: "text", text: JSON.stringify(value) }], ...(isError ? { isError } : { structuredOutput: value }) };
		},
	})) as unknown as ToolRegistration[];
	const [queue, pending, schedule] = withThreadSecrets(tools, secrets, log);
	type Result = { output: { text: string }[]; structuredOutput?: unknown };
	const run = async (tool: ToolRegistration, args: unknown) => (await tool.execute(args as never, api([]), {} as never)) as Result;
	const read = await run(queue!, { action: "read", queuedRunId: "run-1" });
	expect(read.structuredOutput).toEqual({ queuedRunId: "run-1", text: "deploy with ${GITHUB_TOKEN} and ${PEM}", truncated: false });
	expect(read.output[0]!.text).toBe(JSON.stringify(read.structuredOutput));
	const refused = await run(queue!, { action: "promote_to_steer", queuedRunId: "run-1", targetRunId: "ghp_0123456789abcdef" });
	expect(refused.output[0]!.text).toBe(JSON.stringify({ error: "invalid_request: Run ${GITHUB_TOKEN} is not the running turn of thread t-1." }));
	const question = await run(pending!, { action: "read", threadId: "t-1", requestId: "req-1" });
	expect(question.structuredOutput).toEqual({ requestId: "req-1", questions: [{ id: "q1", header: "Token", question: "Is ${GITHUB_TOKEN} still valid?", options: [] }] });
	expect(question.output[0]!.text).toBe(JSON.stringify(question.structuredOutput));
	// An answer, an edit of a queued message: the agent's own words, sent as written.
	await run(pending!, { action: "respond", requestId: "req-1", answers: { q1: "Yes: ghp_0123456789abcdef, or ${GITHUB_TOKEN}" } });
	expect(seen[3]).toEqual({ action: "respond", requestId: "req-1", answers: { q1: "Yes: ghp_0123456789abcdef, or ${GITHUB_TOKEN}" } });
	// schedule_task still takes a webhook's signing secret by name.
	await run(schedule!, { prompt: "p", schedule: { type: "webhook", signature: { secret: "${PIN}" } } });
	expect(seen[4]).toEqual({ prompt: "p", schedule: { type: "webhook", signature: { secret: "1234" } } });
});

it("t3_queue's queued message cut short inside a saved secret's value gives the start of it back as its name too", async () => {
	const { secrets } = await store();
	// The bridge cuts a queued message to 1,000 characters in a list and 16,000 in a read (T3's queue entry), marked
	// `truncated`: the cut may fall inside a value. A start of three characters is too short to tell from other text.
	const long = "x".repeat(990);
	const items = [
		{ queuedRunId: "run-1", text: `${long}ghp_012345`, truncated: true },
		{ queuedRunId: "run-2", text: `${long}ghp`, truncated: true },
		{ queuedRunId: "run-3", text: "the prefix is ghp_0123", truncated: false },
		{ queuedRunId: "run-4", text: `${long} ghp_0123456789abcdef ghp_01`, truncated: true },
	];
	const queue = {
		name: "t3_queue",
		description: "answers as the bridge does",
		parameters: object({}),
		async execute() {
			const value = { items, nextCursor: null };
			return { output: [{ type: "text", text: JSON.stringify(value) }], structuredOutput: value };
		},
	} as unknown as ToolRegistration;
	const result = (await withThreadSecrets([queue], secrets, log)[0]!.execute({ action: "list" } as never, api([]), {} as never)) as { output: { text: string }[]; structuredOutput: unknown };
	const scrubbed = {
		items: [
			{ queuedRunId: "run-1", text: `${long}\${GITHUB_TOKEN}`, truncated: true },
			{ queuedRunId: "run-2", text: `${long}ghp`, truncated: true },
			{ queuedRunId: "run-3", text: "the prefix is ghp_0123", truncated: false },
			{ queuedRunId: "run-4", text: `${long} \${GITHUB_TOKEN} \${GITHUB_TOKEN}`, truncated: true },
		],
		nextCursor: null,
	};
	expect(result.structuredOutput).toEqual(scrubbed);
	expect(result.output[0]!.text).toBe(JSON.stringify(scrubbed));
});

it("a value a command prints across two chunks of its output is scrubbed in what streams, which is the text the model reads", async () => {
	const { secrets } = await store();
	// pi-durable's bash returns no text: the model reads the output streamed through `api.output`, as the harness kept it.
	const streamed: string[] = [];
	const bytes = new TextEncoder().encode("café\n");
	const tool = {
		name: "bash",
		description: "streams in chunks",
		parameters: object({}),
		async execute(_args: unknown, api: { output(chunk: string | Uint8Array): void; retainedOutput(): { text: string } }) {
			api.output("token=ghp_0123");
			api.output("456789abcdef\n");
			api.output(bytes.subarray(0, 4));
			api.output(bytes.subarray(4));
			api.output("it ends in g");
			return { structuredOutput: { output: api.retainedOutput().text } };
		},
	} as unknown as ToolRegistration;
	const streaming = { conversationId: 7, output: (chunk: string) => void streamed.push(chunk), retainedOutput: () => ({ text: streamed.join(""), truncated: false }) };
	const result = await withSecrets(tool, secrets, log).execute({ command: "cat token" } as never, streaming as never, {} as never);
	expect(streamed.join("")).toBe("token=${GITHUB_TOKEN}\ncafé\nit ends in g");
	expect((result as { structuredOutput: unknown }).structuredOutput).toEqual({ output: "token=${GITHUB_TOKEN}\ncafé\nit ends in g" });
});

it("output held back as the start of a value, then left out before the next chunk, is scrubbed as a text cut there", async () => {
	const { secrets } = await store();
	const streamed: unknown[] = [];
	const skipped = { bytes: 70_000, newlines: 3, endsWithNewline: false };
	const tool = {
		name: "bash",
		description: "streams around an omission",
		parameters: object({}),
		async execute(_args: unknown, api: { output(chunk: string, skipped?: unknown): void }) {
			api.output("token=ghp_0123");
			api.output("rest\n", skipped);
			return { structuredOutput: {} };
		},
	} as unknown as ToolRegistration;
	const streaming = { conversationId: 7, output: (chunk: string, skip?: unknown) => void streamed.push(skip === undefined ? chunk : [chunk, skip]) };
	await withSecrets(tool, secrets, log).execute({ command: "cat token" } as never, streaming as never, {} as never);
	expect(streamed).toEqual(["token=", "${GITHUB_TOKEN}", ["rest\n", skipped]]);
});

it("thread_search, thread_read and thread_log give a saved secret's value back as its name; schedule_task still takes one by name", async () => {
	const { secrets } = await store();
	// What a thread holds as it was written: a person typed the token into a message.
	const reader = (name: string) => {
		const seen: unknown[] = [];
		return {
			seen,
			name,
			description: "reads threads",
			parameters: object({}),
			async execute(args: unknown) {
				seen.push(args);
				const value = { matches: [{ snippet: "my token is ghp_0123456789abcdef" }] };
				return { output: [{ type: "text", text: JSON.stringify(value) }], structuredOutput: value };
			},
		} as unknown as ToolRegistration & { seen: unknown[] };
	};
	const tools = ["thread_search", "thread_read", "thread_log", "schedule_task"].map(reader);
	const wrapped = withThreadSecrets(tools, secrets, log);
	for (const [index, name] of ["thread_search", "thread_read", "thread_log"].entries()) {
		const result = (await wrapped[index]!.execute({ query: "ghp_0123456789abcdef" } as never, api([]), {} as never)) as { output: { text: string }[]; structuredOutput: unknown };
		expect(result.output[0]!.text, name).toBe(JSON.stringify({ matches: [{ snippet: "my token is ${GITHUB_TOKEN}" }] }));
		expect(result.structuredOutput, name).toEqual({ matches: [{ snippet: "my token is ${GITHUB_TOKEN}" }] });
		expect(tools[index]!.seen, name).toEqual([{ query: "${GITHUB_TOKEN}" }]);
	}
	await wrapped[3]!.execute({ prompt: "p", schedule: { type: "webhook", signature: { secret: "${PIN}" } } } as never, api([]), {} as never);
	expect(tools[3]!.seen).toEqual([{ prompt: "p", schedule: { type: "webhook", signature: { secret: "1234" } } }]);
});

it("thread_list, thread_wait and thread_prompt give a saved secret's value back as its name in what they return; their arguments go through as written", async () => {
	const { secrets } = await store();
	const tools = ["thread_list", "thread_wait", "thread_prompt"].map((name) => {
		const seen: unknown[] = [];
		return {
			seen,
			name,
			description: "returns messages",
			parameters: object({}),
			async execute(args: unknown) {
				seen.push(args);
				const value = { report: "[YOU]: my token is ghp_0123456789abcdef" };
				return { output: [{ type: "text", text: JSON.stringify(value) }], structuredOutput: value };
			},
		} as unknown as ToolRegistration & { seen: unknown[] };
	});
	const wrapped = withThreadSecrets(tools, secrets, log);
	for (const [index, tool] of wrapped.entries()) {
		const args = { message: "Use ghp_0123456789abcdef, or ${GITHUB_TOKEN} as written" };
		const result = (await tool.execute(args as never, api([]), {} as never)) as { output: { text: string }[]; structuredOutput: unknown };
		expect(result.output[0]!.text, tool.name).toBe(JSON.stringify({ report: "[YOU]: my token is ${GITHUB_TOKEN}" }));
		expect(result.structuredOutput, tool.name).toEqual({ report: "[YOU]: my token is ${GITHUB_TOKEN}" });
		expect(tools[index]!.seen, tool.name).toEqual([{ message: "Use ghp_0123456789abcdef, or ${GITHUB_TOKEN} as written" }]);
	}
});

it("a multi-line value in a thread tool's JSON result is scrubbed in its text too, which is written again from the scrubbed object", async () => {
	const { secrets } = await store();
	const pem = "-----BEGIN KEY-----\nMIIEabc\"def\\ghi\n-----END KEY-----";
	await secrets.save("PEM", pem);
	const value = { matches: [{ snippet: `the key: ${pem}` }] };
	const tools = ["thread_search", "thread_list"].map((name) => ({
		name,
		description: "returns a key",
		parameters: object({}),
		async execute() {
			return { output: [{ type: "text", text: JSON.stringify(value) }], structuredOutput: value };
		},
	})) as unknown as ToolRegistration[];
	for (const tool of withThreadSecrets(tools, secrets, log)) {
		const result = (await tool.execute({} as never, api([]), {} as never)) as { output: { text: string }[]; structuredOutput: unknown };
		expect(result.structuredOutput, tool.name).toEqual({ matches: [{ snippet: "the key: ${PEM}" }] });
		expect(result.output[0]!.text, tool.name).toBe(JSON.stringify({ matches: [{ snippet: "the key: ${PEM}" }] }));
	}
});

it("thread_list's last message cut at 200 characters inside a saved secret's value gives the start of it back as its name too", async () => {
	const { secrets } = await store();
	// The bridge gives a thread's last message as its first 200 characters, with nothing to say it was cut
	// (orchestration.ts). One of 200 characters may end inside a value; a shorter one is whole.
	const threads = [
		{ threadId: "t-1", lastMessage: `${"x".repeat(190)}ghp_012345` },
		{ threadId: "t-2", lastMessage: `${"x".repeat(191)}ghp_0123` },
		{ threadId: "t-3", lastMessage: null },
	];
	const list = {
		name: "thread_list",
		description: "answers as the bridge does",
		parameters: object({}),
		async execute() {
			return { output: [{ type: "text", text: JSON.stringify({ threads }) }], structuredOutput: { threads } };
		},
	} as unknown as ToolRegistration;
	const result = (await withThreadSecrets([list], secrets, log)[0]!.execute({} as never, api([]), {} as never)) as { output: { text: string }[]; structuredOutput: unknown };
	const scrubbed = {
		threads: [
			{ threadId: "t-1", lastMessage: `${"x".repeat(190)}\${GITHUB_TOKEN}` },
			{ threadId: "t-2", lastMessage: `${"x".repeat(191)}ghp_0123` },
			{ threadId: "t-3", lastMessage: null },
		],
	};
	expect(result.structuredOutput).toEqual(scrubbed);
	expect(result.output[0]!.text).toBe(JSON.stringify(scrubbed));
});

it("a text the bridge cut with \"…\" inside a saved secret's value gives the start of it back as its name, in reports and in what reading tools return", async () => {
	const { secrets } = await store();
	// The bridge cuts a report's message, an answer, a title or a snippet with "…", and a report goes on after it.
	const results: Record<string, unknown> = {
		thread_wait: { verdict: "completed", reports: [{ threadId: "t", truncated: true, report: "[AGENT, truncated]: the token is ghp_0123456789…\n[The answer was cut; read it whole with thread_read]" }] },
		thread_search: { matches: [{ snippet: "…my token is ghp_01…, and ghp… is not one" }] },
	};
	const tools = Object.entries(results).map(([name, value]) => ({
		name,
		description: "answers as the bridge does",
		parameters: object({}),
		async execute() {
			return { output: [{ type: "text", text: JSON.stringify(value) }], structuredOutput: value };
		},
	})) as unknown as ToolRegistration[];
	const [wait, search] = withThreadSecrets(tools, secrets, log);
	const run = async (tool: ToolRegistration) => (await tool.execute({ query: "token" } as never, api([]), {} as never)) as { output: { text: string }[]; structuredOutput: unknown };
	const waited = await run(wait!);
	expect(waited.structuredOutput).toEqual({ verdict: "completed", reports: [{ threadId: "t", truncated: true, report: "[AGENT, truncated]: the token is ${GITHUB_TOKEN}…\n[The answer was cut; read it whole with thread_read]" }] });
	expect(waited.output[0]!.text).toBe(JSON.stringify(waited.structuredOutput));
	const found = await run(search!);
	expect(found.structuredOutput).toEqual({ matches: [{ snippet: "…my token is ${GITHUB_TOKEN}…, and ghp… is not one" }] });
	expect(found.output[0]!.text).toBe(JSON.stringify(found.structuredOutput));
});

it("every other bridge tool, and one the bridge adds later, gives a saved secret's value back as its name in what it returns; its arguments go through as written", async () => {
	const { secrets } = await store();
	// A task's prompt, a project's script, a title: text a person wrote, returned as written.
	const names = ["list_scheduled_tasks", "t3_project_read", "t3_thread_update", "thread_cancel", "run_scheduled_task_now", "t3_tool_of_a_later_bridge"];
	const seen: unknown[] = [];
	const tools = names.map((name) => ({
		name,
		description: "returns what a person wrote",
		parameters: object({}),
		async execute(args: unknown) {
			seen.push(args);
			const value = { text: "API_KEY=ghp_0123456789abcdef npm run dev" };
			return { output: [{ type: "text", text: JSON.stringify(value) }], structuredOutput: value };
		},
	})) as unknown as ToolRegistration[];
	for (const tool of withThreadSecrets(tools, secrets, log)) {
		const result = (await tool.execute({ title: "ghp_0123456789abcdef" } as never, api([]), {} as never)) as { output: { text: string }[]; structuredOutput: unknown };
		expect(result.structuredOutput, tool.name).toEqual({ text: "API_KEY=${GITHUB_TOKEN} npm run dev" });
		expect(result.output[0]!.text, tool.name).toBe(JSON.stringify({ text: "API_KEY=${GITHUB_TOKEN} npm run dev" }));
	}
	expect(seen).toEqual(names.map(() => ({ title: "ghp_0123456789abcdef" })));
});

it("a thread tool's refusal, JSON text only, is scrubbed of a multi-line value too: its text is parsed and written again", async () => {
	const { secrets } = await store();
	const pem = "-----BEGIN KEY-----\nMIIEabc\"def\\ghi\n-----END KEY-----";
	await secrets.save("PEM", pem);
	// The bridge answers a refusal as `{ error }` in its text, without an object; the JSON escapes the value.
	const tool = {
		name: "t3_queue",
		description: "refuses as the bridge does",
		parameters: object({}),
		async execute() {
			return { output: [{ type: "text", text: JSON.stringify({ error: `invalid_request: Unknown queued run ${pem}` }) }], isError: true };
		},
	} as unknown as ToolRegistration;
	const result = (await withThreadSecrets([tool], secrets, log)[0]!.execute({} as never, api([]), {} as never)) as { output: { text: string }[] };
	expect(result.output[0]!.text).toBe(JSON.stringify({ error: "invalid_request: Unknown queued run ${PEM}" }));
});

it("finds the longest start of a value a text ends with, at every length, and fast with many long values", async () => {
	const { secrets } = await store();
	await secrets.save("REPEAT", "abab1234abab");
	expect(secrets.startAtEnd("", 1)).toBeUndefined();
	expect(secrets.startAtEnd("a", 1)).toEqual({ length: 1, placeholder: "${REPEAT}" });
	expect(secrets.startAtEnd("x g", 1)).toEqual({ length: 1, placeholder: "${GITHUB_TOKEN}" });
	expect(secrets.startAtEnd("zab", 1)).toEqual({ length: 2, placeholder: "${REPEAT}" });
	expect(secrets.startAtEnd("zab", 4)).toBeUndefined();
	expect(secrets.startAtEnd("x abab1234aba", 1)).toEqual({ length: 11, placeholder: "${REPEAT}" });
	expect(secrets.startAtEnd("x abab1234abab", 1)).toEqual({ length: 4, placeholder: "${REPEAT}" });
	expect(secrets.startAtEnd("x ghp_0123456789abcde", 4)).toEqual({ length: 19, placeholder: "${GITHUB_TOKEN}" });
	// Every chunk of a command's output is looked at: with 100 saved values of 3 KB, 2,000 chunks of 4 KB once took
	// 1.7 s of the host's event loop (review finding 3); they take a few milliseconds now. Output full of the values'
	// first character (a line of dashes, as a PEM key starts) costs most: 400 such chunks took about 1 s with a search
	// for that character at each of its places, and about 0.2 s now (round 2, finding 1). The bounds are loose.
	for (let i = 0; i < 100; i++) await secrets.save(`KEY_${i}`, "-----BEGIN PRIVATE KEY-----\n" + `${i}`.padEnd(3000, "abcdefghij\n"));
	for (const [chunk, count, bound] of [["x".repeat(4000) + "\n", 2000, 500], ["-".repeat(1000) + "\n", 400, 600]] as const) {
		const tool = {
			name: "bash",
			description: "streams many chunks",
			parameters: object({}),
			async execute(_args: unknown, api: { output(chunk: string): void }) {
				for (let i = 0; i < count; i++) api.output(chunk);
				return {};
			},
		} as unknown as ToolRegistration;
		const started = performance.now();
		await withSecrets(tool, secrets, log).execute({ command: "x" } as never, api([]), {} as never);
		expect(performance.now() - started, `${count} chunks of ${JSON.stringify(chunk.slice(0, 3))}`).toBeLessThan(bound);
	}
});

it("schedule_task gives a saved secret's value back as its name in what it returns, and still takes a signing secret by name", async () => {
	const { secrets } = await store();
	const seen: unknown[] = [];
	const tool = {
		name: "schedule_task",
		description: "answers as the bridge does",
		parameters: object({}),
		async execute(args: { prompt: string }) {
			seen.push(args);
			const value = { task: { prompt: args.prompt } };
			return { output: [{ type: "text", text: JSON.stringify(value) }], structuredOutput: value };
		},
	} as unknown as ToolRegistration;
	const args = { prompt: "use ghp_0123456789abcdef", schedule: { type: "webhook", signature: { secret: "${GITHUB_TOKEN}" } } };
	const result = (await withThreadSecrets([tool], secrets, log)[0]!.execute(args as never, api([]), {} as never)) as { output: { text: string }[]; structuredOutput: unknown };
	expect(result.structuredOutput).toEqual({ task: { prompt: "use ${GITHUB_TOKEN}" } });
	expect(result.output[0]!.text).toBe(JSON.stringify({ task: { prompt: "use ${GITHUB_TOKEN}" } }));
	expect(seen).toEqual([{ prompt: "use ghp_0123456789abcdef", schedule: { type: "webhook", signature: { secret: "ghp_0123456789abcdef" } } }]);
});

it("a value printed inside JSON, with its newlines, quotes and backslashes escaped, is scrubbed too: in a result, across streamed chunks, at a cut", async () => {
	const { secrets } = await store();
	const pem = "-----BEGIN KEY-----\nMIIEabc\"def\\ghi\n-----END KEY-----";
	await secrets.save("PEM", pem);
	const json = JSON.stringify({ private_key: pem });
	// A tool's text that holds JSON (an MCP result, a file read): the value only in its escaped form.
	const tool = {
		name: "web_fetch",
		description: "returns a JSON text",
		parameters: object({}),
		async execute() {
			return { output: [{ type: "text", text: json }] };
		},
	} as unknown as ToolRegistration;
	const result = (await withSecrets(tool, secrets, log).execute({} as never, api([]), {} as never)) as { output: { text: string }[] };
	expect(result.output[0]!.text).toBe('{"private_key":"${PEM}"}');
	// `cat` of the file, its output split inside the escaped value.
	const streamed: string[] = [];
	const cat = {
		name: "bash",
		description: "streams a JSON file",
		parameters: object({}),
		async execute(_args: unknown, api: { output(chunk: string): void; retainedOutput(): { text: string } }) {
			api.output(json.slice(0, 30));
			api.output(json.slice(30));
			return { structuredOutput: { output: api.retainedOutput().text } };
		},
	} as unknown as ToolRegistration;
	const streaming = { conversationId: 7, output: (chunk: string) => void streamed.push(chunk), retainedOutput: () => ({ text: streamed.join(""), truncated: false }) };
	await withSecrets(cat, secrets, log).execute({ command: "cat key.json" } as never, streaming as never, {} as never);
	expect(streamed.join("")).toBe('{"private_key":"${PEM}"}');
	// A JSON text cut inside the escaped value.
	expect(secrets.scrubCut(json.slice(0, 40))).toBe('{"private_key":"${PEM}');
});
