// The harness's secrets: substituted where a tool runs (exported to a shell command instead), scrubbed from what the
// tool returns and streams, kept owner-only on disk.
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { afterEach, expect, it } from "vitest";
import { SecretStore, secretsTool, withSecrets, withSecretsKeptOut, withSigningSecret } from "../src/secrets.ts";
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
