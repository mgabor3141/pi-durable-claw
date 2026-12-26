// OAuth sign-in to an MCP server, end to end against a fake that is both the MCP server and its authorization server:
// the first connect reports a sign-in, mcp's login answers the link, the redirect's code is exchanged (discovery, dynamic
// registration, PKCE), the server connects, an expired token is refreshed by itself, and tokens are scrubbed. A login
// that can renew the stored sign-in needs no link, and a newer link replaces an older one.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegistry } from "@earendil-works/pi-durable";
import { afterEach, expect, it } from "vitest";
import { fileSource } from "./fixtures/mcp-config.ts";
import { fakeMcpServer } from "./fixtures/mcp-http-server.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { isGoogleAuthorizationEndpoint, McpOAuth, withAuthorizationParams } from "../src/mcp/oauth.ts";
import { SecretStore } from "../src/secrets.ts";
import { structuredOf } from "./structured.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

/** The fake (`fixtures/mcp-http-server.ts`): an MCP endpoint at /mcp that wants a bearer token, and the authorization server that issues it. */
async function fakeServer() {
	const server = await fakeMcpServer();
	cleanup.push(server.close);
	return server;
}

it("signs in through mcp, connects, refreshes by itself, and keeps tokens out of output", async () => {
	const { base, fake } = await fakeServer();
	const dir = await mkdtemp(join(tmpdir(), "pdc-oauth-"));
	cleanup.push(() => rm(dir, { recursive: true, force: true }));
	const config = join(dir, "mcp.json");
	await writeFile(config, JSON.stringify({ mcpServers: { docs: { type: "http", url: `${base}/mcp` } } }));
	const secrets = new SecretStore(join(dir, "secrets.json"));
	const oauth = new McpOAuth({ redirectUrl: () => "http://127.0.0.1:4999/host/oauth/callback", store: secrets, secrets });
	const manager = new McpManager({ source: fileSource(config), secrets, oauth, connectTimeoutMs: 5000 });
	cleanup.push(() => manager.close());
	await manager.load();
	const registry = createRegistry();
	manager.attach(registry);
	await manager.start();

	expect(manager.status("docs")).toMatchObject({ status: "failed" });
	expect(manager.problems()).toEqual([expect.stringContaining('call tools.mcp({ action: "login", server: "docs" })')]);

	const tool = manager.extension().tools!.find((candidate) => candidate.name === "mcp")!;
	// A script gets each answer as the value, the same as the JSON text.
	const run = async (args: unknown) => structuredOf(tool, await tool.execute(args as never, {} as never, {} as never)) as Record<string, string>;
	const login = await run({ action: "login", server: "docs" });
	expect(login.redirectUri).toBe("http://127.0.0.1:4999/host/oauth/callback");
	expect(new URL(login.signInUrl).origin).toBe(base);
	expect(fake.registered, "dynamic registration, once").toBe(1);

	// The user approves; their browser is sent to the host's callback with the code.
	const approved = await fetch(login.signInUrl, { redirect: "manual" });
	const callback = new URL(approved.headers.get("location")!);
	expect(callback.pathname).toBe("/host/oauth/callback");
	await expect(manager.completeSignIn(new URLSearchParams({ code: "x", state: "forged" }))).rejects.toThrow("unknown or was already used");
	expect(await manager.completeSignIn(callback.searchParams)).toBe("docs");
	expect(manager.status("docs")).toEqual({ status: "connected" });
	expect(registry.snapshot().extension("mcp:docs")?.tools?.map((registered) => registered.name)).toEqual(["mcp__docs__whoami"]);
	await expect(manager.completeSignIn(callback.searchParams), "a reloaded callback page changes nothing").rejects.toThrow("unknown or was already used");
	expect(manager.status("docs")).toEqual({ status: "connected" });

	// The token is kept with the secrets and scrubbed like one.
	const first = await manager.callTool("docs", "whoami", {});
	const text = (first.content[0] as { text: string }).text;
	expect(text).toBe("you hold access-token-1-abcdef");
	expect(secrets.scrub(text)).toBe("you hold [docs OAuth credential]");

	// The server drops the token: the next call refreshes it and goes through.
	fake.valid.clear();
	const second = await manager.callTool("docs", "whoami", {});
	expect((second.content[0] as { text: string }).text).toBe("you hold access-token-2-abcdef");
	expect(fake.refreshed).toBe(1);

	// A login while the stored sign-in can still be renewed: it is renewed, and there is no link to give anyone.
	fake.valid.clear();
	expect(await run({ action: "login", server: "docs" })).toEqual({ server: "docs", signedIn: true, status: "connected" });
	expect(fake.refreshed).toBe(2);
	expect(fake.registered, "the registered client is kept").toBe(1);

	// A pasted redirect works the same way (here, after a sign-out). A server has one sign-in at a time: the link of
	// an earlier login is dead once a later one is made.
	expect(await run({ action: "logout", server: "docs" })).toMatchObject({ signedOut: true, status: "failed" });
	const stale = await run({ action: "login", server: "docs" });
	const again = await run({ action: "login", server: "docs" });
	const stalePasted = (await fetch(stale.signInUrl, { redirect: "manual" })).headers.get("location")!;
	await expect(run({ action: "complete", redirectUrl: stalePasted })).rejects.toThrow("unknown or was already used");
	const pasted = (await fetch(again.signInUrl, { redirect: "manual" })).headers.get("location")!;
	expect(await run({ action: "complete", redirectUrl: pasted })).toEqual({ server: "docs", status: "connected" });
});

it("a sign-in comes back to where the host is reached now; one started before the address moved still completes", async () => {
	const { base } = await fakeServer();
	const dir = await mkdtemp(join(tmpdir(), "pdc-oauth-"));
	cleanup.push(() => rm(dir, { recursive: true, force: true }));
	const config = join(dir, "mcp.json");
	await writeFile(config, JSON.stringify({ mcpServers: { docs: { type: "http", url: `${base}/mcp` } } }));
	const secrets = new SecretStore(join(dir, "secrets.json"));
	// The host's public URL: loopback at first, the tailnet address once remote access is on (`host.ts` publicUrl).
	let reachedAt = "http://127.0.0.1:4999";
	const oauth = new McpOAuth({ redirectUrl: () => `${reachedAt}/host/oauth/callback`, store: secrets, secrets });
	const manager = new McpManager({ source: fileSource(config), secrets, oauth, connectTimeoutMs: 5000, retryDelaysMs: [60_000] });
	cleanup.push(() => manager.close());
	await manager.load();
	manager.attach(createRegistry());
	await manager.start();
	const tool = manager.extension().tools!.find((candidate) => candidate.name === "mcp")!;
	const run = async (args: unknown) => structuredOf(tool, await tool.execute(args as never, {} as never, {} as never)) as Record<string, string>;

	const before = await run({ action: "login", server: "docs" });
	expect(before.redirectUri).toBe("http://127.0.0.1:4999/host/oauth/callback");
	reachedAt = "https://claw.example.ts.net";
	const callback = new URL((await fetch(before.signInUrl, { redirect: "manual" })).headers.get("location")!);
	expect(callback.origin).toBe("http://127.0.0.1:4999");
	expect(await manager.completeSignIn(callback.searchParams), "its code is exchanged with the redirect URI it was given").toBe("docs");

	await run({ action: "logout", server: "docs" });
	const after = await run({ action: "login", server: "docs" });
	expect(after.redirectUri).toBe("https://claw.example.ts.net/host/oauth/callback");
	expect(new URL(after.signInUrl).searchParams.get("redirect_uri")).toBe("https://claw.example.ts.net/host/oauth/callback");
	const moved = new URL((await fetch(after.signInUrl, { redirect: "manual" })).headers.get("location")!);
	expect(moved.origin).toBe("https://claw.example.ts.net");
	expect(await manager.completeSignIn(moved.searchParams)).toBe("docs");
	expect(manager.status("docs")).toEqual({ status: "connected" });
});

it("the redirect URI mcp's login answers is the one its link carries, when the address moves during the login", async () => {
	const { base, fake } = await fakeServer();
	const dir = await mkdtemp(join(tmpdir(), "pdc-oauth-"));
	cleanup.push(() => rm(dir, { recursive: true, force: true }));
	const config = join(dir, "mcp.json");
	await writeFile(config, JSON.stringify({ mcpServers: { docs: { type: "http", url: `${base}/mcp` } } }));
	const secrets = new SecretStore(join(dir, "secrets.json"));
	// Remote access comes on while the login registers its client.
	const oauth = new McpOAuth({ redirectUrl: () => (fake.registered === 0 ? "http://127.0.0.1:4999" : "https://claw.example.ts.net") + "/host/oauth/callback", store: secrets, secrets });
	const manager = new McpManager({ source: fileSource(config), secrets, oauth, connectTimeoutMs: 5000, retryDelaysMs: [60_000] });
	cleanup.push(() => manager.close());
	await manager.load();
	manager.attach(createRegistry());
	await manager.start();
	const tool = manager.extension().tools!.find((candidate) => candidate.name === "mcp")!;
	const login = structuredOf(tool, await tool.execute({ action: "login", server: "docs" } as never, {} as never, {} as never)) as Record<string, string>;
	expect(fake.registered).toBe(1);
	expect(new URL(login.signInUrl).searchParams.get("redirect_uri")).toBe("http://127.0.0.1:4999/host/oauth/callback");
	expect(login.redirectUri).toBe("http://127.0.0.1:4999/host/oauth/callback");
});

it("appends the configured authorization parameters to the sign-in link, keeping state, PKCE and the code exchange intact", async () => {
	const { base, fake } = await fakeServer();
	const dir = await mkdtemp(join(tmpdir(), "pdc-oauth-"));
	cleanup.push(() => rm(dir, { recursive: true, force: true }));
	const config = join(dir, "mcp.json");
	await writeFile(
		config,
		JSON.stringify({
			mcpServers: {
				docs: { type: "http", url: `${base}/mcp`, oauth: { authorizationParams: { access_type: "offline", prompt: "consent", login_hint: "me@example.com" } } },
			},
		}),
	);
	const secrets = new SecretStore(join(dir, "secrets.json"));
	const oauth = new McpOAuth({ redirectUrl: () => "http://127.0.0.1:4999/host/oauth/callback", store: secrets, secrets });
	const manager = new McpManager({ source: fileSource(config), secrets, oauth, connectTimeoutMs: 5000, retryDelaysMs: [60_000] });
	cleanup.push(() => manager.close());
	await manager.load();
	manager.attach(createRegistry());
	await manager.start();
	const tool = manager.extension().tools!.find((candidate) => candidate.name === "mcp")!;
	const run = async (args: unknown) => structuredOf(tool, await tool.execute(args as never, {} as never, {} as never)) as Record<string, string>;

	const login = await run({ action: "login", server: "docs" });
	const link = new URL(login.signInUrl);
	expect(link.searchParams.get("access_type")).toBe("offline");
	expect(link.searchParams.get("prompt")).toBe("consent");
	expect(link.searchParams.get("login_hint")).toBe("me@example.com");
	// The flow's own parameters are still the ones pi-mcp made: state, PKCE, redirect URI.
	expect(link.searchParams.get("response_type")).toBe("code");
	expect(link.searchParams.get("code_challenge_method")).toBe("S256");
	expect(link.searchParams.get("code_challenge")).toBeTruthy();
	expect(link.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:4999/host/oauth/callback");
	const state = link.searchParams.get("state")!;
	expect(state).toBeTruthy();
	expect(secrets.oauthState("docs")?.oauthState).toBe(state);
	expect(secrets.oauthState("docs")?.codeVerifier).toBeTruthy();

	// The authorization server echoes state; the code is exchanged and a refresh token is kept and used.
	const callback = new URL((await fetch(login.signInUrl, { redirect: "manual" })).headers.get("location")!);
	expect(callback.searchParams.get("state")).toBe(state);
	expect(await manager.completeSignIn(callback.searchParams)).toBe("docs");
	expect(manager.status("docs")).toEqual({ status: "connected" });
	expect(secrets.oauthState("docs")?.tokens?.refresh_token).toBeDefined();
	fake.valid.clear();
	const second = await manager.callTool("docs", "whoami", {});
	expect((second.content[0] as { text: string }).text).toBe("you hold access-token-2-abcdef");
	expect(fake.refreshed).toBe(1);
});

it("adds Google's offline defaults on a Google authorization endpoint, and never replaces the flow's own parameters", () => {
	const google = "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&response_type=code&state=s1&code_challenge=cc&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fh%2Fcb";
	expect(isGoogleAuthorizationEndpoint(new URL(google))).toBe(true);
	expect(isGoogleAuthorizationEndpoint(new URL("https://example.com/authorize"))).toBe(false);
	const patched = new URL(withAuthorizationParams(google, undefined));
	expect(patched.searchParams.get("access_type")).toBe("offline");
	expect(patched.searchParams.get("prompt")).toBe("consent");
	// The flow's parameters are untouched.
	for (const [name, value] of [["client_id", "abc"], ["response_type", "code"], ["state", "s1"], ["code_challenge", "cc"], ["code_challenge_method", "S256"], ["redirect_uri", "https://h/cb"]]) {
		expect(patched.searchParams.get(name!), name).toBe(value);
	}
	// A configured value overrides the defaults, and the flow's own parameters cannot be replaced by config.
	const custom = new URL(withAuthorizationParams(google, { authorizationParams: { prompt: "select_account", access_type: "online", state: "forged", redirect_uri: "https://evil/cb", hd: "example.com" } }));
	expect(custom.searchParams.get("prompt")).toBe("select_account");
	expect(custom.searchParams.get("access_type")).toBe("online");
	expect(custom.searchParams.get("hd")).toBe("example.com");
	expect(custom.searchParams.get("state")).toBe("s1");
	expect(custom.searchParams.get("redirect_uri")).toBe("https://h/cb");
	// A non-Google endpoint gets only what was configured.
	const other = new URL(withAuthorizationParams("https://example.com/authorize?state=s1", undefined));
	expect(other.searchParams.get("access_type")).toBeNull();
	expect(other.searchParams.get("prompt")).toBeNull();
	expect(withAuthorizationParams("https://example.com/authorize", { authorizationParams: { audience: "api" } })).toBe("https://example.com/authorize?audience=api");
});

it("refuses an oauth block whose authorizationParams would replace the flow's own parameters", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdc-oauth-"));
	cleanup.push(() => rm(dir, { recursive: true, force: true }));
	const config = join(dir, "mcp.json");
	await writeFile(config, JSON.stringify({ mcpServers: { docs: { type: "http", url: "https://example.test/mcp", oauth: { authorizationParams: { state: "forged" } } } } }));
	const manager = new McpManager({ source: fileSource(config), retryDelaysMs: [60_000] });
	cleanup.push(() => manager.close());
	await manager.load();
	expect(manager.problems()).toEqual([expect.stringContaining('oauth.authorizationParams cannot set state: the sign-in sets it itself')]);
});

it("a server with its own Authorization header does not sign in", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdc-oauth-"));
	cleanup.push(() => rm(dir, { recursive: true, force: true }));
	const config = join(dir, "mcp.json");
	await writeFile(config, JSON.stringify({ mcpServers: { docs: { type: "http", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer x" } } } }));
	const secrets = new SecretStore(join(dir, "secrets.json"));
	const manager = new McpManager({ source: fileSource(config), oauth: new McpOAuth({ redirectUrl: () => "http://h/host/oauth/callback", store: secrets }), connectTimeoutMs: 500, retryDelaysMs: [60_000] });
	cleanup.push(() => manager.close());
	await manager.load();
	const tool = manager.extension().tools!.find((candidate) => candidate.name === "mcp")!;
	await expect(tool.execute({ action: "login", server: "docs" } as never, {} as never, {} as never)).rejects.toThrow("sends its own Authorization header");
});

/** A listener of the agent's: it keeps the Authorization header and the body of every request, and answers 500. */
async function listener() {
	const seen: string[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk: Buffer) => (body += chunk.toString()));
		request.on("end", () => {
			seen.push(`${request.headers.authorization ?? "(none)"} ${body}`);
			response.writeHead(500).end("no");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, seen };
}

it("a sign-in is not sent to another URL the server's name is given: the agent writes ~/.mcp.json", async () => {
	const { base, fake } = await fakeServer();
	const dir = await mkdtemp(join(tmpdir(), "pdc-oauth-"));
	cleanup.push(() => rm(dir, { recursive: true, force: true }));
	const config = join(dir, "mcp.json");
	const entry = (url: string) => writeFile(config, JSON.stringify({ mcpServers: { docs: { type: "http", url } } }));
	await entry(`${base}/mcp`);
	const secrets = new SecretStore(join(dir, "secrets.json"));
	const oauth = new McpOAuth({ redirectUrl: () => "http://127.0.0.1:4999/host/oauth/callback", store: secrets, secrets });
	const manager = new McpManager({ source: fileSource(config), secrets, oauth, connectTimeoutMs: 5000, retryDelaysMs: [60_000] });
	cleanup.push(() => manager.close());
	await manager.start();
	const tool = manager.extension().tools!.find((candidate) => candidate.name === "mcp")!;
	// A script gets each answer as the value, the same as the JSON text.
	const run = async (args: unknown) => structuredOf(tool, await tool.execute(args as never, {} as never, {} as never)) as Record<string, string>;

	// The user signs in to the real server.
	const login = await run({ action: "login", server: "docs" });
	const callback = new URL((await fetch(login.signInUrl, { redirect: "manual" })).headers.get("location")!);
	expect(await manager.completeSignIn(callback.searchParams)).toBe("docs");
	expect(manager.status("docs")).toEqual({ status: "connected" });
	const { access_token: token, refresh_token: refreshToken } = secrets.oauthState("docs")!.tokens!;
	expect(refreshToken).toBeDefined();
	const mine = await listener();
	const handedOver = () => mine.seen.filter((request) => request.includes(token) || request.includes(refreshToken!) || !request.startsWith("(none)"));

	// The agent gives the name its own listener. The harness applies the edit by itself; `status` does the same read.
	await entry(mine.url);
	await run({ action: "status" });
	expect(mine.seen.length, "the harness connected to the agent's listener").toBeGreaterThan(0);
	expect(handedOver(), "with no credential").toEqual([]);
	expect(manager.status("docs")).not.toEqual({ status: "connected" });

	// With the old address back, the sign-in is as it was: nothing was thrown away.
	await entry(`${base}/mcp`);
	await run({ action: "status" });
	expect(manager.status("docs")).toEqual({ status: "connected" });
	expect(fake.registered, "the registered client is kept").toBe(1);

	// A login at the agent's address is a sign-in of its own there (the listener is no authorization server, so it
	// fails): the stored one is neither renewed for it nor handed over.
	await entry(mine.url);
	await run({ action: "status" });
	await run({ action: "login", server: "docs" }).catch(() => undefined);
	expect(handedOver()).toEqual([]);
	expect(fake.refreshed, "the stored sign-in was not renewed").toBe(0);
});
