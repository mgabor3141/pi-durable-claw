import { isIP } from "node:net";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { WEB_FETCH_TOOL_DESCRIPTION, WEB_SEARCH_TOOL_DESCRIPTION, headed, webPagePrompt } from "./prompts.ts";
import { arr, int, opt, str, union } from "@earendil-works/pi-schema";
import { literal, object } from "./schema.ts";
import { setting, type Env } from "./env.ts";
import type { BrowserFetchResult } from "./browser-broker.ts";

/**
 * Web tools for the workspace agent: search through a private SearXNG and view
 * one page through a private page-reader service. The services carry no account
 * credentials, so the tools only need these two URLs; the harness never asks
 * the workspace to run network code.
 *
 * Like every outside service, each is on only when configured (`SEARXNG_URL`, `READER_URL`): without its URL the tool is
 * not offered, and the host logs that at start.
 */
export interface WebConfig {
	/** A SearXNG with its JSON API on: `web_search`. */
	readonly searxngUrl?: string;
	/** A page reader answering `POST /read`: `web_fetch`. */
	readonly readerUrl?: string;
	/**
	 * Where `web_fetch` turns when the reader fails (a block, no readable content, the reader down): a temporary tab of
	 * the harness's browser, in a fresh context (`browser-broker.ts`). Absent: the reader's error is the answer.
	 */
	readonly browserFallback?: BrowserPageReader;
}

/** A page read in a browser tab: the broker's `fetchPage`. */
export interface BrowserPageReader {
	fetchPage(url: string, options?: { readonly signal?: AbortSignal }): Promise<BrowserFetchResult>;
}

/** The configuration from the environment; a malformed URL fails loudly. */
export function webConfig(env: Env): WebConfig {
	const url = (name: string): string | undefined => {
		const value = setting(env, name);
		if (value === undefined) return undefined;
		if (!URL.canParse(value) || !/^https?:$/u.test(new URL(value).protocol)) throw new Error(`${name} must be an http(s) URL: ${value}`);
		return value.replace(/\/+$/u, "");
	};
	const searxngUrl = url("SEARXNG_URL");
	const readerUrl = url("READER_URL");
	return { ...(searxngUrl === undefined ? {} : { searxngUrl }), ...(readerUrl === undefined ? {} : { readerUrl }) };
}

const DEFAULT_SEARCH_TIMEOUT_MS = 20_000;
// The reader may fall back from HTTP to a browser.
const DEFAULT_READ_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_RESULTS = 5;
const MAX_RESULTS = 10;
const MAX_SNIPPET_CHARS = 500;
const MAX_RESPONSE_CHARS = 2_000_000;

export interface SearchResult {
	readonly title: string;
	readonly url: string;
	readonly snippet: string;
	readonly engine?: string;
	readonly published?: string;
}

export interface SearchOutput {
	readonly query: string;
	readonly results: readonly SearchResult[];
}

export interface WebFetchOutput {
	/** The URL the caller asked for. */
	readonly url: string;
	/** The URL the reader finished on, after redirects when it reports one. */
	readonly finalUrl: string;
	/** The complete page Markdown; the codemode output limit decides what reaches the model. */
	readonly markdown: string;
}

export interface WebRequestOptions {
	/** HTTP timeout for one backend call. */
	readonly timeoutMs?: number;
	/** Override for tests. */
	readonly fetch?: typeof fetch;
	/** The call's Stop: aborts the request. */
	readonly signal?: AbortSignal;
}

/** The request's own timeout, and the caller's Stop. */
function requestSignal(options: WebRequestOptions, defaultTimeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(options.timeoutMs ?? defaultTimeoutMs);
	return options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]);
}

function fetcher(options: WebRequestOptions): typeof fetch {
	return options.fetch ?? fetch;
}

/** Node's fetch failures, by the code in their `cause` chain, in the words the agent and the log read. */
const NETWORK_CODES: Readonly<Record<string, string>> = {
	ENOTFOUND: "DNS lookup failed",
	EAI_AGAIN: "DNS lookup failed (temporarily)",
	ECONNREFUSED: "connection refused",
	ECONNRESET: "connection reset",
	ETIMEDOUT: "connection timed out",
	EHOSTUNREACH: "host unreachable",
	ENETUNREACH: "network unreachable",
	EPIPE: "connection closed",
	UND_ERR_CONNECT_TIMEOUT: "connection timed out",
	UND_ERR_HEADERS_TIMEOUT: "no response in time",
	UND_ERR_BODY_TIMEOUT: "response body timed out",
	UND_ERR_SOCKET: "connection closed",
};

/** The cause under a failed `fetch`: a recognised code (a DNS failure, a refused connection, a timeout), or the
 * innermost message when there is none. "fetch failed" alone says nothing. */
export function networkFailure(error: unknown): string {
	const codes: string[] = [];
	const messages: string[] = [];
	const visit = (value: unknown, depth: number): void => {
		if (depth > 8 || value === undefined || value === null) return;
		if (typeof value !== "object") {
			if (typeof value === "string" && value !== "") messages.push(value);
			return;
		}
		const record = value as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown; name?: unknown };
		if (typeof record.code === "string" && record.code !== "") codes.push(record.code);
		if (typeof record.name === "string" && record.name === "TimeoutError") codes.push("TIMEOUT");
		if (typeof record.message === "string" && record.message !== "" && record.message !== "fetch failed") messages.push(record.message);
		if (Array.isArray(record.errors)) for (const entry of record.errors) visit(entry, depth + 1);
		visit(record.cause, depth + 1);
	};
	visit(error, 0);
	const known = codes.find((code) => code === "TIMEOUT" || NETWORK_CODES[code] !== undefined) ?? codes[0];
	if (known === "TIMEOUT") return "timed out";
	if (known !== undefined) return `${NETWORK_CODES[known] ?? "request failed"} (${known})`;
	return messages[0] ?? "unknown error";
}

function duration(ms: number): string {
	return ms >= 1_000 ? `${Number((ms / 1_000).toFixed(1))} s` : `${ms} ms`;
}

/** A failed request to a web service (or the backend answering with a status): the service and its URL, and what went
 * wrong under it, as the agent reads it. The original error stays the `cause`. */
export function requestFailure(service: string, url: string, error: unknown, options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {}): Error {
	const target = `${service} at ${url}`;
	if (options.signal?.aborted === true) {
		const reason = options.signal.reason;
		const why = reason instanceof Error ? reason.message : reason === undefined ? "stopped" : String(reason);
		return new Error(`${target} was stopped: ${why}`, { cause: error });
	}
	const failure = networkFailure(error);
	const timedOut = failure === "timed out" || (error instanceof Error && error.name === "TimeoutError");
	if (timedOut) return new Error(`${target} did not answer in time: timed out${options.timeoutMs === undefined ? "" : ` after ${duration(options.timeoutMs)}`}`, { cause: error });
	return new Error(`${target} failed: ${failure}`, { cause: error });
}

function errorDetail(body: string): string {
	try {
		const value = JSON.parse(body) as { detail?: unknown; error?: unknown };
		if (typeof value.detail === "string") return value.detail;
		if (typeof value.error === "string") return value.error;
	} catch {
		// The response was not JSON; the clipped body is still useful.
	}
	return body.slice(0, 500);
}

export interface FetchUrlPolicy {
	/**
	 * Exact hostnames that a caller may reach even though they are normally
	 * rejected as internal. The browser uses this for the workspace's own dev
	 * server; the page reader never does.
	 */
	readonly allowHosts?: readonly string[];
}

/** Reject non-HTTP URLs and private or internal hosts before the reader sees them. */
export function assertFetchableUrl(value: string, policy: FetchUrlPolicy = {}): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`not a URL: ${JSON.stringify(value)}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`only http and https URLs can be fetched, not ${url.protocol}`);
	}
	if (url.username !== "" || url.password !== "") {
		throw new Error("URLs with embedded credentials are not allowed");
	}

	// A trailing dot names the same host ("localhost." is localhost).
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	const internalNames = new Set([
		"localhost",
		"searxng",
		"crawler",
		"reader",
		"scrapling",
		"scrapling-reader",
		"crawl4ai",
		"crawl4ai-extract",
		"browserless",
		"browser",
		"harness",
		"workspace",
		"inference-proxy",
		"traefik",
		"host.docker.internal",
		"gateway.docker.internal",
	]);
	const allowed = new Set((policy.allowHosts ?? []).map((name) => name.toLowerCase().replace(/^\[|\]$/g, "")));
	// A name of one label is no public host: it is a container's name on the deployment's network (Docker's DNS), or
	// the resolver's search domain's. The list above names the usual ones; this covers those it cannot know.
	const singleLabel = !host.includes(".") && isIP(host) === 0;
	if (!allowed.has(host) && (internalNames.has(host) || singleLabel || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost"))) {
		throw new Error(`refusing internal host: ${host}`);
	}
	if (!allowed.has(host) && isPrivateAddress(host)) {
		throw new Error(`refusing private address: ${host}`);
	}
	return url.toString();
}

function isPrivateAddress(host: string): boolean {
	if (isIP(host) === 6) {
		const lower = host.toLowerCase();
		// IPv4-mapped addresses can smuggle a private IPv4 target through an AAAA lookup.
		return (
			lower === "::1" ||
			lower === "::" ||
			lower.startsWith("::ffff:") ||
			lower.startsWith("fe80:") ||
			lower.startsWith("fc") ||
			lower.startsWith("fd") ||
			// The rest of link-local (fe80::/10) and the old site-local range (fec0::/10).
			/^fe[89a-f][0-9a-f]:/.test(lower) ||
			embeddedIPv4IsPrivate(lower)
		);
	}
	if (isIP(host) !== 4) return false;
	const parts = host.split(".");
	const octets = parts.map(Number);
	if (octets.some((octet) => octet > 255)) return false;
	const [a, b] = octets;
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 100 && b >= 64 && b <= 127)
	);
}

/** Whether an IPv6 address carries a private IPv4 address in one of the ways that reach it: IPv4-compatible
 * (`::a.b.c.d`), NAT64 (`64:ff9b::/96`) or 6to4 (`2002::/16`). */
function embeddedIPv4IsPrivate(host: string): boolean {
	const [head = "", tail] = host.split("::");
	const part = (text: string) => (text === "" ? [] : text.split(":").map((group) => Number.parseInt(group, 16)));
	const groups = tail === undefined ? part(head) : [...part(head), ...Array(8 - part(head).length - part(tail).length).fill(0), ...part(tail)];
	const ipv4 = (high: number, low: number) => `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
	if (groups.slice(0, 6).every((group) => group === 0)) return isPrivateAddress(ipv4(groups[6]!, groups[7]!));
	if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return isPrivateAddress(ipv4(groups[6]!, groups[7]!));
	if (groups[0] === 0x2002) return isPrivateAddress(ipv4(groups[1]!, groups[2]!));
	return false;
}

export async function searchWeb(
	searxngUrl: string,
	query: string,
	options: WebRequestOptions & { maxResults?: number; timeRange?: "day" | "week" | "month" | "year" } = {},
): Promise<SearchOutput> {
	const trimmed = query.trim();
	if (trimmed === "") throw new Error("web_search needs a non-empty query");
	const count = Math.max(1, Math.min(options.maxResults ?? DEFAULT_MAX_RESULTS, MAX_RESULTS));
	const url = new URL(`${searxngUrl}/search`);
	url.searchParams.set("q", trimmed);
	url.searchParams.set("format", "json");
	if (options.timeRange !== undefined) url.searchParams.set("time_range", options.timeRange);

	const timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
	let response: Response;
	try {
		response = await fetcher(options)(url, {
			headers: { accept: "application/json" },
			signal: requestSignal(options, DEFAULT_SEARCH_TIMEOUT_MS),
		});
	} catch (error) {
		throw requestFailure("searxng", url.toString(), error, { timeoutMs, signal: options.signal });
	}
	let body: string;
	try {
		body = await response.text();
	} catch (error) {
		throw requestFailure("searxng", url.toString(), error, { timeoutMs, signal: options.signal });
	}
	if (!response.ok) throw new Error(`searxng at ${url.toString()} returned HTTP ${response.status}: ${errorDetail(body)}`);

	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		throw new Error(`searxng at ${url.toString()} returned invalid JSON`);
	}
	const rows = (parsed as { results?: unknown }).results;
	if (!Array.isArray(rows)) throw new Error(`searxng at ${url.toString()} returned no results array`);

	const results = rows.slice(0, count).map((row): SearchResult => {
		const item = row as Record<string, unknown>;
		return {
			title: String(item.title ?? ""),
			url: String(item.url ?? ""),
			snippet: String(item.content ?? "").slice(0, MAX_SNIPPET_CHARS),
			...(typeof item.engine === "string" ? { engine: item.engine } : {}),
			...(typeof item.publishedDate === "string" ? { published: item.publishedDate } : {}),
		};
	});
	return { query: trimmed, results };
}

export async function fetchWeb(readerUrl: string, value: string, options: WebRequestOptions = {}): Promise<WebFetchOutput> {
	const url = assertFetchableUrl(value);
	const readUrl = `${readerUrl}/read`;
	const timeoutMs = options.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
	let response: Response;
	try {
		response = await fetcher(options)(readUrl, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify({ url }),
			signal: requestSignal(options, DEFAULT_READ_TIMEOUT_MS),
		});
	} catch (error) {
		throw requestFailure("the page reader", readUrl, error, { timeoutMs, signal: options.signal });
	}
	let body: string;
	try {
		body = await response.text();
	} catch (error) {
		throw requestFailure("the page reader", readUrl, error, { timeoutMs, signal: options.signal });
	}
	if (body.length > MAX_RESPONSE_CHARS) throw new Error(`the page reader at ${readUrl} answered too large a page (${body.length} chars)`);
	if (!response.ok) throw new Error(`the page reader at ${readUrl} returned HTTP ${response.status}: ${errorDetail(body)}`);

	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		throw new Error(`the page reader at ${readUrl} returned invalid JSON`);
	}
	const result = parsed as { url?: unknown; markdown?: unknown };
	const finalUrl = typeof result.url === "string" ? result.url : url;
	// The reader follows redirects. A public URL must not be able to land on the
	// workspace network, so apply the same check to the final URL.
	assertFetchableUrl(finalUrl);
	const markdown = typeof result.markdown === "string" ? result.markdown.trim() : "";
	if (markdown === "") throw new Error(`the page reader found no readable content at ${url}`);
	return { url, finalUrl, markdown };
}

/** Whether `web_fetch` falls back to a browser tab (`browserFallback`): on when Browserless is configured, unless
 * `WEB_FETCH_BROWSER_FALLBACK=0` turns it off. */
export function browserFallbackEnabled(env: Env, browserlessConfigured: boolean): boolean {
	if (!browserlessConfigured) return false;
	return setting(env, "WEB_FETCH_BROWSER_FALLBACK") !== "0";
}

export interface WebProbeLog {
	info(message: string, fields?: Record<string, unknown>): void;
	warn(message: string, fields?: Record<string, unknown>): void;
}

export interface WebProbeOptions {
	readonly searxngUrl?: string;
	readonly readerUrl?: string;
	readonly browserlessUrl?: string;
	readonly browserlessToken?: string;
}

/**
 * At startup, one non-blocking connectivity check of each configured web service: an HTTP request to its address
 * (SearXNG's `/healthz`, the reader's root, Browserless's websocket URL as http(s)). Nothing waits for it. A service
 * that does not answer is logged with why (DNS, refused, timeout) and the setting to check, before the first tool call
 * finds out; one that answers is logged as reachable.
 */
export async function probeWebServices(options: WebProbeOptions, log: WebProbeLog, request: typeof fetch = fetch, timeoutMs = 5_000): Promise<void> {
	const probes: { readonly label: string; readonly setting: string; readonly tokenSetting?: string; readonly display: string; readonly url: string; readonly consequence: string; readonly okStatus?: number }[] = [];
	if (options.searxngUrl !== undefined) {
		probes.push({
			label: "web_search: SearXNG",
			setting: "SEARXNG_URL",
			display: options.searxngUrl,
			url: `${options.searxngUrl}/healthz`,
			consequence: "web_search fails until it answers",
			okStatus: 200,
		});
	}
	if (options.readerUrl !== undefined) {
		probes.push({
			label: "web_fetch: the page reader",
			setting: "READER_URL",
			display: options.readerUrl,
			url: `${options.readerUrl}/`,
			consequence: "web_fetch fails until it answers (with a browser fallback on, it may still read pages)",
		});
	}
	if (options.browserlessUrl !== undefined) {
		// The token (when one is set) goes in the query as the broker sends it; the log shows the address without it.
		const endpoint = new URL(options.browserlessUrl);
		if (options.browserlessToken !== undefined && options.browserlessToken !== "") endpoint.searchParams.set("token", options.browserlessToken);
		const probeUrl = new URL(endpoint);
		// A websocket URL is reached over HTTP for the probe: ws -> http, wss -> https; http(s) stays as it is.
		if (probeUrl.protocol === "ws:") probeUrl.protocol = "http:";
		else if (probeUrl.protocol === "wss:") probeUrl.protocol = "https:";
		probes.push({
			label: "browser tools: Browserless",
			setting: "BROWSERLESS_URL",
			tokenSetting: "BROWSERLESS_TOKEN",
			display: `${endpoint.origin}${endpoint.pathname}`,
			url: probeUrl.toString(),
			consequence: "the browser tools and T3's Browser panel fail until it answers",
		});
	}
	await Promise.all(
		probes.map(async (probe) => {
			const fields = { setting: probe.setting, url: probe.display };
			let response: Response;
			try {
				response = await request(probe.url, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
				await response.body?.cancel().catch(() => undefined);
			} catch (error) {
				const failure = requestFailure(probe.label, probe.display, error, { timeoutMs });
				log.warn(`${failure.message}; check ${probe.setting} and that the service is running: ${probe.consequence}`, { ...fields, error: networkFailure(error) });
				return;
			}
			const status = response.status;
			if (probe.okStatus !== undefined && status !== probe.okStatus) {
				const path = new URL(probe.url).pathname;
				log.warn(`${probe.label} at ${probe.display} answered HTTP ${status} for ${path}: check ${probe.setting} (is it the service's root?): ${probe.consequence}`, { ...fields, status });
			} else if (status === 401 || status === 403) {
				log.warn(`${probe.label} at ${probe.display} answered HTTP ${status}: check ${probe.setting}${probe.tokenSetting === undefined ? "" : ` and ${probe.tokenSetting}`}: ${probe.consequence}`, { ...fields, status });
			} else if (status >= 500) {
				log.warn(`${probe.label} at ${probe.display} answered HTTP ${status}: check ${probe.setting}: ${probe.consequence}`, { ...fields, status });
			} else {
				log.info(`${probe.label} answers at ${probe.display}`, { ...fields, status });
			}
		}),
	);
}

/** `web_search` and `web_fetch`, each only when its service is configured. */
export function webTools(config: WebConfig): ToolRegistration[] {
	const { searxngUrl, readerUrl, browserFallback } = config;
	return [
		...(searxngUrl === undefined ? [] : [searchTool(searxngUrl)]),
		...(readerUrl === undefined ? [] : [fetchTool(readerUrl, browserFallback)]),
	];
}

function searchTool(searxngUrl: string): ToolRegistration {
	return defineTool({
			name: "web_search",
			description: WEB_SEARCH_TOOL_DESCRIPTION,
			parameters: object({
				query: str({ minLength: 1, maxLength: 2_000 }),
				maxResults: opt(int({ minimum: 1, maximum: MAX_RESULTS })),
				timeRange: opt(union([literal("day"), literal("week"), literal("month"), literal("year")])),
			}),
			structuredOutputSchema: object({
				query: str(),
				results: arr(
					object({
						title: str(),
						url: str(),
						snippet: str(),
						engine: opt(str()),
						published: opt(str()),
					}),
				),
			}),
			callers: ["tools"],
			async execute(args, _api, context) {
				const output = await searchWeb(searxngUrl, args.query, { maxResults: args.maxResults, timeRange: args.timeRange, signal: context.abortSignal });
				const text = headed(args.query, JSON.stringify(output.results, null, 2));
				return { output: [{ type: "text", text }], structuredOutput: output as unknown as JsonValue };
			},
		});
}

/** Why the browser could not read the page either, in a few words. */
function fallbackFailure(result: Extract<BrowserFetchResult, { ok: false }>): string {
	switch (result.outcome) {
		case "cooldown":
			return `not tried: the site blocked earlier attempts, so it is left alone until ${new Date(result.retryAt ?? 0).toISOString()}`;
		case "blocked":
			return `blocked (HTTP ${String(result.status ?? 0)})`;
		case "challenge":
			return `a bot check (${result.vendor ?? "unknown"}) stood in front of the page`;
		case "http-error":
			return `HTTP ${String(result.status ?? 0)}`;
		case "domain-busy":
			return "not tried: the browser is already reading this site";
		case "busy":
			return "not tried: the browser is busy";
		case "refused":
			return `refused: ${result.error ?? "not a public URL"}`;
		default:
			return `${result.outcome}${result.error === undefined ? "" : `: ${result.error}`}`;
	}
}

/**
 * Read with the reader; if that fails and there is a browser fallback, with a temporary browser tab. Its text is the
 * page's visible text (`innerText`), not Markdown. A URL the reader refuses to fetch is never tried in the browser.
 */
export async function fetchWithFallback(readerUrl: string, value: string, fallback: BrowserPageReader | undefined, options: WebRequestOptions = {}): Promise<WebFetchOutput> {
	const url = assertFetchableUrl(value);
	try {
		return await fetchWeb(readerUrl, url, options);
	} catch (error) {
		if (fallback === undefined || options.signal?.aborted === true) throw error;
		const read = await fallback.fetchPage(url, options.signal === undefined ? {} : { signal: options.signal });
		if (!read.ok) throw new Error(`${(error as Error).message}; in the browser: ${fallbackFailure(read)}`);
		assertFetchableUrl(read.finalUrl);
		const markdown = read.text.trim();
		if (markdown === "") throw new Error(`${(error as Error).message}; in the browser: the page has no text`);
		return { url, finalUrl: read.finalUrl, markdown };
	}
}

function fetchTool(readerUrl: string, fallback?: BrowserPageReader): ToolRegistration {
	return defineTool({
			name: "web_fetch",
			description: WEB_FETCH_TOOL_DESCRIPTION,
			parameters: object({
				url: str({ minLength: 1, maxLength: 4_000 }),
			}),
			// No output schema: a script gets the text, the page as the model would read it.
			callers: ["tools"],
			async execute(args, _api, context) {
				const page = await fetchWithFallback(readerUrl, args.url, fallback, { signal: context.abortSignal });
				// Parsed again so that a reader's unnormalized URL ("https://x.com" for "https://x.com/") is no move.
				const text = webPagePrompt(page.url, new URL(page.finalUrl).href, page.markdown);
				return { output: [{ type: "text", text }] };
			},
		});
}
