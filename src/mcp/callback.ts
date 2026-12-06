// The host's pages for an MCP server's OAuth sign-in: where the user's browser lands after approving it. The agent
// writes the server's entry in ~/.mcp.json, and the sign-in goes where that entry says: the token to its `url`, the
// code to the token endpoint its server, or its `oauth` block's `authServerMetadataUrl`, names. So the page the browser
// lands on shows the entry the sign-in was started for, and the sign-in is finished only when the user confirms it there
// (a POST to `finish`): until then nothing is sent with the code. A sign-in the agent finishes with the URL the user
// pasted (`mcp`'s complete, for a browser that cannot reach the host) has no such page.
import type { HostRoute } from "@mgabor3141/pi-durable-t3";
import type { McpManager } from "./manager.ts";
import type { McpOAuth, SignInEntry } from "./oauth.ts";

/** Where an OAuth sign-in returns (a public route on T3's listener; its `state` is the check). */
export const OAUTH_CALLBACK_PATH = "/host/oauth/callback";
/** Where the callback's page sends the redirect's query once the user confirms. A path of its own: one route a path. */
const OAUTH_FINISH_PATH = "/host/oauth/finish";

type Log = { warn(message: string, fields?: Record<string, unknown>): void };

/** The callback, which shows the entry and asks, and the finish, which signs in. */
export function oauthRoutes(mcp: McpManager, oauth: McpOAuth, log: Log): HostRoute[] {
	return [
		{ method: "GET", path: OAUTH_CALLBACK_PATH, handle: (request) => oauthCallback(mcp, oauth, log, request) },
		{ method: "POST", path: OAUTH_FINISH_PATH, handle: async (request) => finish(mcp, log, new URLSearchParams(await request.text())) },
	];
}

/** The page the user's browser lands on after approving (or refusing) a sign-in. */
async function oauthCallback(mcp: McpManager, oauth: McpOAuth, log: Log, request: Request): Promise<Response> {
	const params = new URL(request.url).searchParams;
	const state = params.get("state");
	// A refusal, a redirect without a code, or a link that is unknown or used: the sign-in says why, as it always did.
	const pending = state === null || params.get("error") !== null || params.get("code") === null ? undefined : oauth.pendingSignIn(state);
	if (pending === undefined) return finish(mcp, log, params);
	const { server, entry } = pending;
	const fields = [...params].map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`).join("");
	return page(
		200,
		`Finish signing in to ${server}?`,
		`<p>The agent asked for this sign-in, for the server named ${escapeHtml(server)} in its ~/.mcp.json. The sign-in goes where that entry says: finish it only if these are the addresses you expect.</p>` +
			`<ul>${describe(entry)
				.map((line) => `<li>${line}</li>`)
				.join("")}</ul>` +
			`<form method="post" action="finish">${fields}<button type="submit" style="font:inherit;padding:.4em 1em">Finish sign-in</button></form>` +
			"<p>If any of this is not what you expect, close this tab: nothing has been signed in.</p>",
	);
}

/** Where the sign-in goes, and the entry as written: its `url`, and its `oauth` block. */
function describe(entry: SignInEntry): string[] {
	const code = (text: string) => `<code style="word-break:break-all">${escapeHtml(text)}</code>`;
	const oauth = (entry.config as { oauth?: unknown }).oauth;
	return [
		`The token is sent to ${code(origin(entry.url))}`,
		// The whole address: the document chooses the token endpoint, and one on a shared host (a gist) can name any.
		// Resolved, so a secret in it shows; secrets are not a wall between the agent and their values (README).
		entry.authServerMetadataUrl === undefined ? "The authorization server is the one that server names" : `The authorization server, and where the code is sent, are named by the document at ${code(entry.authServerMetadataUrl)}`,
		`The entry's url: ${code(entry.config.url)}`,
		oauth === undefined ? "The entry has no oauth block" : `The entry's oauth block: ${code(JSON.stringify(oauth))}`,
	];
}

/** A URL's scheme, host and port: where it goes, without a secret its path or query may carry. */
function origin(url: string): string {
	return URL.canParse(url) ? new URL(url).origin : url;
}

async function finish(mcp: McpManager, log: Log, params: URLSearchParams): Promise<Response> {
	try {
		const server = await mcp.completeSignIn(params);
		return page(200, `Signed in to ${server}`, `<p>${escapeHtml("The agent can use it now. You can close this tab.")}</p>`);
	} catch (error) {
		log.warn("MCP sign-in failed", { error: error instanceof Error ? error.message : String(error) });
		return page(400, "Sign-in failed", `<p>${escapeHtml(error instanceof Error ? error.message : String(error))}</p>`);
	}
}

function page(status: number, title: string, body: string): Response {
	return new Response(
		`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><body style="font:16px system-ui;max-width:32em;margin:4em auto;padding:0 1em"><h1 style="font-size:1.3em">${escapeHtml(title)}</h1>${body}</body>`,
		{ status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } },
	);
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
