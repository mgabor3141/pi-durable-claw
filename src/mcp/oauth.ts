// Signing the harness in to an MCP server over OAuth (the MCP authorization spec). The flow is pi-mcp's: its auth
// provider sends and refreshes the token on a connection, and its sign-in runs in two halves, `startMcpSignIn` (the
// link) and `completeMcpSignIn` (the code exchange). It covers discovery (RFC 9728, then RFC 8414, or the configured
// `authServerMetadataUrl`), a pre-registered client or dynamic registration, PKCE, refresh, and step-up on
// `insufficient_scope`. This file is the harness's side: where the state lives, the settings, and which sign-in a
// redirect belongs to.
//
// The redirect comes back to the host itself (`<public URL>/host/oauth/callback`): the user's browser already reaches
// the host, since that is how they use T3. A browser that cannot (the redirect page fails to load) still shows the URL;
// pasted back to the agent, it completes the same way. The agent starts a sign-in with `mcp` and hands the user
// the link. Tokens are refreshed on their own and kept with the harness's secrets (`../secrets.ts`), never in the
// config, and are scrubbed from tool output like any secret.
import {
	completeMcpSignIn,
	createMcpAuthProvider,
	type McpOAuthClientOptions,
	type McpOAuthServerStore,
	type McpOAuthSettings,
	type McpOAuthState,
	type McpSignInRedirect,
	type OAuthChallenge,
	startMcpSignIn,
} from "@earendil-works/pi-mcp/oauth";
import type { AuthProvider } from "@earendil-works/pi-mcp";
import type { McpServerConfig, SecretResolver } from "./config.ts";

/** Claude Code's `oauth` block. `clientSecret` is ours (Claude Code prompts for it): write it as a `${NAME}` secret. */
export interface McpOAuthConfig {
	readonly clientId?: string;
	readonly clientSecret?: string;
	readonly authServerMetadataUrl?: string;
	/** Space-separated, pinned for the authorization request. */
	readonly scopes?: string;
	/** Claude Code's loopback callback port. Unused here: the redirect URI is always the host's (`McpOAuth.redirectUrl`). */
	readonly callbackPort?: number;
	/**
	 * Extra query parameters appended to the authorization URL pi-mcp's sign-in returns (`startMcpSignIn`), for
	 * authorization servers with parameters of their own (Google's `access_type=offline`). On a Google authorization
	 * endpoint `access_type=offline` and `prompt=consent` are added by default, so a sign-in returns a refresh token;
	 * these override them. The flow's own parameters (`state`, PKCE, `redirect_uri`, `client_id`) are never replaced.
	 */
	readonly authorizationParams?: Readonly<Record<string, string>>;
}

/** Authorization URL parameters the flow sets itself; a configured value cannot replace them. */
const FLOW_PARAMETERS: ReadonlySet<string> = new Set([
	"response_type",
	"client_id",
	"code_challenge",
	"code_challenge_method",
	"redirect_uri",
	"state",
	"scope",
	"resource",
]);

/** A Google authorization endpoint: its sign-ins want `access_type=offline` to return a refresh token, and
 * `prompt=consent` to return a refresh token on every sign-in (Google skips consent when it was given before). */
export function isGoogleAuthorizationEndpoint(url: URL): boolean {
	return url.hostname === "accounts.google.com" || url.hostname === "accounts.googleusercontent.com";
}

/** The authorization URL with the configured parameters (and Google's offline defaults on a Google endpoint) added;
 * parameters the URL already carries, and the flow's own, are left as they are. */
export function withAuthorizationParams(authorizationUrl: string, config: McpOAuthConfig | undefined): string {
	const url = new URL(authorizationUrl);
	const defaults: Record<string, string> = isGoogleAuthorizationEndpoint(url) ? { access_type: "offline", prompt: "consent" } : {};
	for (const [name, value] of Object.entries({ ...defaults, ...(config?.authorizationParams ?? {}) })) {
		if (FLOW_PARAMETERS.has(name) || url.searchParams.has(name)) continue;
		url.searchParams.set(name, value);
	}
	return url.href;
}

/** Where a server's OAuth state lives: with the harness's secrets. */
export interface OAuthStateStore {
	oauthState(server: string): McpOAuthState | undefined;
	saveOAuthState(server: string, state: McpOAuthState | undefined): Promise<void>;
	oauthServers(): string[];
}

/** Whether `config` authenticates by OAuth: it does unless it sends its own `Authorization` header, as in Claude Code. */
export function usesOAuth(config: McpServerConfig): boolean {
	return !Object.keys(config.headers ?? {}).some((name) => name.toLowerCase() === "authorization");
}

/** Whether a connect failed because the server wants a sign-in (pi-mcp's errors, through any `cause` chain). */
export function needsSignIn(error: unknown): boolean {
	for (let current = error; current instanceof Error; current = current.cause) {
		if (current.name === "McpOAuthAuthorizationRequiredError" || current.name === "McpAuthRequiredError") return true;
	}
	return false;
}

export class McpOAuth {
	/** Where the host is reached now: the public URL follows remote access, so each sign-in asks. */
	readonly #redirectUrl: () => string;
	readonly #store: OAuthStateStore;
	readonly #secrets: SecretResolver | undefined;
	/** Sign-ins waiting for their redirect, by `state`, with the redirect URI each started with: its code exchange names it
	 * again. Kept in memory: a restart ends them, and the user starts again. */
	readonly #pending = new Map<string, { readonly server: string; readonly authorization: McpSignInRedirect; readonly redirectUrl: string; readonly entry: SignInEntry }>();
	/** The challenge each server last answered a request with: its resource metadata URL and scope apply to the sign-in.
	 * With the address that answered: a challenge names where to sign in, and says nothing of another address the name is
	 * given later. */
	readonly #challenges = new Map<string, { readonly url: string; readonly challenge: OAuthChallenge }>();
	/** The end of each server's last refresh, so refreshes of one server run one at a time. */
	readonly #refreshing = new Map<string, Promise<void>>();

	constructor(options: { redirectUrl: () => string; store: OAuthStateStore; secrets?: SecretResolver }) {
		this.#redirectUrl = options.redirectUrl;
		this.#store = options.store;
		this.#secrets = options.secrets;
	}

	/** The transport's auth for `server` at `url` (its resolved URL): the stored token, refreshed before it expires and
	 * after a 401. It never opens a sign-in: a server that needs one fails the request (`needsSignIn`). */
	authProvider(server: string, url: string, config: McpServerConfig): AuthProvider {
		if (this.#challenges.get(server)?.url !== url) this.#challenges.delete(server);
		return createMcpAuthProvider({
			...this.#client(server, url, config),
			// Read when a refresh needs them, so a secret that was just entered is the one used.
			settings: () => this.#settings(config),
			onChallenge: (challenge) => void this.#challenges.set(server, { url, challenge }),
			redirectUrl: this.redirectUrl,
		});
	}

	/** The redirect URI a sign-in uses now; register it with a server that needs a pre-registered client. */
	get redirectUrl(): string {
		return this.#redirectUrl();
	}

	/** Whether `server` last answered that the sign-in lacks a scope: the sign-in itself still works, for what it covers. */
	wantsScope(server: string): boolean {
		return this.#challenges.get(server)?.challenge.error === "insufficient_scope";
	}

	/**
	 * Start a sign-in: the link to give the user and the redirect URI it carries (the address can move while this runs), or
	 * `undefined` when the stored sign-in could be renewed without one.
	 *
	 * `refused`: the server no longer accepts the stored sign-in. A refresh token would be tried, and its refusal would say
	 * whether the server still knows the client it registered for us. Without one nothing says so: a server that forgot
	 * the client (or is another one at the same address) tells the user on its sign-in page, and we never hear of it.
	 * So such a sign-in starts from nothing, with discovery and registration done again. One that only lacks a scope
	 * keeps what it has: the new one asks for that scope on top.
	 */
	async login(server: string, url: string, config: McpServerConfig, refused = false): Promise<{ link: string; redirectUri: string } | undefined> {
		const tokens = this.#store.oauthState(server)?.tokens;
		if (refused && !this.wantsScope(server) && tokens !== undefined && tokens.refresh_token === undefined) await this.#store.saveOAuthState(server, undefined);
		const redirectUrl = this.redirectUrl;
		const started = await startMcpSignIn(this.#signIn(server, url, config, redirectUrl));
		if (started.kind === "authorized") return undefined;
		// The flow's own parameters stay as pi-mcp set them; the configured ones (and Google's offline defaults) are
		// added to the link. `complete` exchanges the code with the same `redirectUrl` and `state`, unaffected.
		const authorization: McpSignInRedirect = { ...started, authorizationUrl: withAuthorizationParams(started.authorizationUrl, oauthOf(config)) };
		// A server has one sign-in at a time: pi-mcp keeps one `state` and verifier per server, so an older link is dead.
		for (const [state, pending] of this.#pending) if (pending.server === server) this.#pending.delete(state);
		const metadataUrl = oauthOf(config)?.authServerMetadataUrl;
		const entry: SignInEntry = { url, config, ...(metadataUrl === undefined ? {} : { authServerMetadataUrl: this.#resolve(metadataUrl) }) };
		this.#pending.set(started.state, { server, authorization, redirectUrl, entry });
		return { link: authorization.authorizationUrl, redirectUri: started.redirectUrl };
	}

	/** The sign-in a redirect's `state` is for, and the entry it was started for, for the page that asks the user to
	 * finish it. That is where it goes: finishing it under another `url` or `authServerMetadataUrl` is refused
	 * (`#serverStore`), and its client and scopes are this entry's (`complete`). */
	pendingSignIn(state: string): { readonly server: string; readonly entry: SignInEntry } | undefined {
		const pending = this.#pending.get(state);
		return pending === undefined ? undefined : { server: pending.server, entry: pending.entry };
	}

	/** Finish a sign-in from the redirect's query (`code`, `state`, `iss`, or `error`). Answers the server it signed in. */
	async complete(params: URLSearchParams, find: (server: string) => { url: string; config: McpServerConfig } | undefined): Promise<string> {
		const state = params.get("state");
		const pending = state === null ? undefined : this.#pending.get(state);
		if (state === null || pending === undefined) throw new Error("This sign-in link is unknown or was already used. Start the sign-in again.");
		const { server, authorization, redirectUrl } = pending;
		const error = params.get("error");
		if (error !== null) throw new Error(`${server}: the authorization server refused: ${params.get("error_description") ?? error}`);
		const code = params.get("code");
		if (code === null) throw new Error(`${server}: the redirect carries no code`);
		const entry = find(server);
		if (entry === undefined) throw new Error(`${server} is no longer configured`);
		const iss = params.get("iss");
		// One use: a code is exchanged once, so a replayed callback (a reloaded page) must not reach the exchange again.
		this.#pending.delete(state);
		// The entry as it is now, which must still have the url and authServerMetadataUrl of the link (`#serverStore`), and
		// the client and scopes of the entry the link was made for, which the page that finishes it showed.
		await completeMcpSignIn({ ...this.#signIn(server, entry.url, entry.config, redirectUrl, pending.entry.config), authorization, response: { code, state, ...(iss === null ? {} : { iss }) } });
		this.#challenges.delete(server);
		return server;
	}

	/** Forget a server's sign-in (tokens, registered client, discovery). */
	async logout(server: string): Promise<void> {
		for (const [state, pending] of this.#pending) if (pending.server === server) this.#pending.delete(state);
		this.#challenges.delete(server);
		await this.#store.saveOAuthState(server, undefined);
	}

	/** Both halves of a sign-in take the same options: the client, our redirect URI, and the server's last challenge.
	 * `shown`: the entry whose `oauth` block gives the settings (the second half's is the one its link was made for). */
	#signIn(server: string, url: string, config: McpServerConfig, redirectUrl: string, shown = config) {
		const answered = this.#challenges.get(server);
		const challenge = answered?.url === url ? answered.challenge : undefined;
		return { ...this.#client(server, url, config), settings: this.#settings(shown), redirectUrl, ...(challenge === undefined ? {} : { challenge }) };
	}

	/** pi-mcp's OAuth client for one server, without its settings: its state among the harness's secrets, and our name. */
	#client(server: string, url: string, config: McpServerConfig): Omit<McpOAuthClientOptions, "settings"> {
		return { serverUrl: url, store: this.#serverStore(server, url, config), clientName: "claw" };
	}

	/** Claude Code's `oauth` block as pi-mcp's settings, with `${NAME}` secrets resolved. No client id: dynamic registration. */
	#settings(config: McpServerConfig): McpOAuthSettings {
		const oauth = oauthOf(config);
		return {
			...(oauth?.clientId === undefined ? {} : { clientId: this.#resolve(oauth.clientId) }),
			...(oauth?.clientSecret === undefined ? {} : { clientSecret: this.#resolve(oauth.clientSecret) }),
			...(oauth?.scopes === undefined ? {} : { scope: oauth.scopes }),
			...(oauth?.authServerMetadataUrl === undefined ? {} : { authServerMetadataUrl: new URL(this.#resolve(oauth.authServerMetadataUrl)) }),
		};
	}

	/**
	 * One server's state, as the sign-in made at `url`. A sign-in is kept under the server's name, and the name's address
	 * is whatever `~/.mcp.json` says now: the agent writes that file, so a name can be pointed at another address at any
	 * time. A token goes only to the address the user signed in to, so a state stored for another address is not read.
	 * pi-mcp's sign-in ignores such a state itself (`McpOAuthProvider.own`), but its auth provider, which the transport
	 * asks for the token and which renews it, reads the store as it is.
	 *
	 * The agent writes the entry's `oauth` block too, and `authServerMetadataUrl` names the token endpoint: where the
	 * refresh token, the client's secret and a sign-in's code go. pi-mcp keeps no record of it, so it is kept with the
	 * state, and a state made with another one (or with none) is not read either.
	 *
	 * Its refresh lock orders refreshes within this process, the only one that holds the store.
	 */
	#serverStore(server: string, url: string, config: McpServerConfig): McpOAuthServerStore {
		// As pi-mcp writes `serverUrl` when it saves a state.
		const address = URL.canParse(url) ? String(new URL(url)) : undefined;
		// Read at each use, as the settings are: a secret in it may have a new value.
		const metadataUrl = () => {
			const configured = oauthOf(config)?.authServerMetadataUrl;
			return configured === undefined ? undefined : this.#resolve(configured);
		};
		return {
			load: () => {
				const state: StoredState | undefined = this.#store.oauthState(server);
				return state?.serverUrl === address && state?.authServerMetadataUrl === metadataUrl() ? state : undefined;
			},
			save: (state) => {
				const { authServerMetadataUrl: _previous, ...rest }: StoredState = state;
				const current = metadataUrl();
				return this.#store.saveOAuthState(server, current === undefined ? rest : ({ ...rest, authServerMetadataUrl: current } as StoredState));
			},
			withRefreshLock: <T>(fn: () => Promise<T>): Promise<T> => {
				const run = (this.#refreshing.get(server) ?? Promise.resolve()).then(fn);
				this.#refreshing.set(server, run.then(() => undefined, () => undefined));
				return run;
			},
		};
	}

	#resolve(text: string): string {
		return this.#secrets === undefined ? text : this.#secrets.substitute(text).text;
	}
}

/** A server's entry as a sign-in was started for it: its `url` and `authServerMetadataUrl` resolved, and as written. */
export interface SignInEntry {
	readonly url: string;
	readonly authServerMetadataUrl?: string;
	readonly config: McpServerConfig;
}

/** pi-mcp's state, and the `authServerMetadataUrl` the sign-in was made with (none: by discovery). */
type StoredState = McpOAuthState & { readonly authServerMetadataUrl?: string };

function oauthOf(config: McpServerConfig): McpOAuthConfig | undefined {
	return (config as { oauth?: McpOAuthConfig }).oauth;
}
