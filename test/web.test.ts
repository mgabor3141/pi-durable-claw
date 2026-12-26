import { afterEach, describe, expect, it, vi } from "vitest";
import { assertFetchableUrl, browserFallbackEnabled, probeWebServices, searchWeb, fetchWeb, webConfig, webTools } from "../src/web.ts";

const SEARXNG = "http://searxng:8080";
const READER = "http://reader:8000";

function response(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function fakeFetch(handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch {
	return handler as typeof fetch;
}

describe("web search", () => {
	it("sends the query to SearXNG and caps the result count", async () => {
		let seen = "";
		const out = await searchWeb(SEARXNG, "rust async", {
			maxResults: 2,
			timeRange: "week",
			fetch: fakeFetch(async (input) => {
				seen = String(input);
				return response({
					results: [
						{ title: "One", url: "https://one.example", content: "first", engine: "brave" },
						{ title: "Two", url: "https://two.example", content: "second" },
						{ title: "Three", url: "https://three.example", content: "third" },
					],
				});
			}),
		});
		expect(seen).toContain("q=rust+async");
		expect(seen).toContain("format=json");
		expect(seen).toContain("time_range=week");
		expect(out.results).toHaveLength(2);
		expect(out.results[0]).toEqual({ title: "One", url: "https://one.example", snippet: "first", engine: "brave" });
	});

	it("clips long snippets", async () => {
		const out = await searchWeb(SEARXNG, "long", {
			fetch: fakeFetch(async () => response({ results: [{ title: "T", url: "https://x.example", content: "x".repeat(900) }] })),
		});
		expect(out.results[0].snippet).toHaveLength(500);
	});

	it("reports backend errors with the target URL and the response detail", async () => {
		await expect(
			searchWeb(SEARXNG, "fail", { fetch: fakeFetch(async () => response({ detail: "engine unavailable" }, 502)) }),
		).rejects.toThrow("searxng at http://searxng:8080/search?q=fail&format=json returned HTTP 502: engine unavailable");
	});

	it("names the target URL and the cause under a failed request instead of bare \"fetch failed\"", async () => {
		// As Node's fetch rejects: a TypeError with the system error (and its code) as its cause.
		const failure = (code: string, message: string) => fakeFetch(async () => {
			throw new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });
		});
		await expect(searchWeb(SEARXNG, "dns", { fetch: failure("ENOTFOUND", "getaddrinfo ENOTFOUND searxng") })).rejects.toThrow(
			"searxng at http://searxng:8080/search?q=dns&format=json failed: DNS lookup failed (ENOTFOUND)",
		);
		await expect(searchWeb(SEARXNG, "refused", { fetch: failure("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:8080") })).rejects.toThrow(
			"searxng at http://searxng:8080/search?q=refused&format=json failed: connection refused (ECONNREFUSED)",
		);
		// `undici`'s connect timeout (a `cause` of its own), and a body that dies half-way.
		const nested = fakeFetch(async () => {
			throw new TypeError("fetch failed", { cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
		});
		await expect(searchWeb(SEARXNG, "slow", { fetch: nested })).rejects.toThrow("searxng at http://searxng:8080/search?q=slow&format=json failed: connection timed out (UND_ERR_CONNECT_TIMEOUT)");
		await expect(
			searchWeb(SEARXNG, "half", { fetch: fakeFetch(async () => ({ ok: true, status: 200, text: async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }); } }) as unknown as Response) }),
		).rejects.toThrow("searxng at http://searxng:8080/search?q=half&format=json failed: connection reset (ECONNRESET)");
	});

	it("says a request timed out, with the URL and the time it was given", async () => {
		const hanging = fakeFetch(
			(_input, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true })),
		);
		await expect(searchWeb(SEARXNG, "slow", { fetch: hanging, timeoutMs: 20 })).rejects.toThrow("searxng at http://searxng:8080/search?q=slow&format=json did not answer in time: timed out after 20 ms");
	});

	it("rejects an empty query", async () => {
		await expect(searchWeb(SEARXNG, "   ", { fetch: fakeFetch(async () => response({})) })).rejects.toThrow("non-empty query");
	});
});

describe("web view", () => {
	it("reads markdown from the page reader and reports the final URL", async () => {
		let body = "";
		const out = await fetchWeb(READER, "https://example.com/start", {
			fetch: fakeFetch(async (_input, init) => {
				body = String(init?.body ?? "");
				return response({ url: "https://example.com/end", markdown: "# Title\n\nBody" });
			}),
		});
		expect(body).toContain('"url":"https://example.com/start"');
		expect(out).toMatchObject({ url: "https://example.com/start", finalUrl: "https://example.com/end" });
		expect(out.markdown).toBe("# Title\n\nBody");
	});

	it("refuses private, internal and non-http URLs before fetching", async () => {
		let called = false;
		const never = fakeFetch(async () => {
			called = true;
			return response({});
		});
		for (const url of ["http://127.0.0.1/", "http://10.1.2.3/", "http://searxng:8080/", "file:///etc/passwd"]) {
			await expect(fetchWeb(READER, url, { fetch: never })).rejects.toThrow();
		}
		expect(called).toBe(false);
	});

	it("refuses a redirect into a private address", async () => {
		await expect(
			fetchWeb(READER, "https://example.com", {
				fetch: fakeFetch(async () => response({ url: "http://127.0.0.1/", markdown: "# private" })),
			}),
		).rejects.toThrow(/private|internal/);
	});

	it("Stop aborts a request in flight", async () => {
		// A backend that never answers, but gives up when its request is aborted, as fetch does.
		const hanging = fakeFetch(
			(_input, init) =>
				new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true })),
		);
		const stop = new AbortController();
		const started = Date.now();
		const pending = fetchWeb(READER, "https://example.com", { fetch: hanging, signal: stop.signal });
		setTimeout(() => stop.abort(new Error("stopped")), 50);
		await expect(pending).rejects.toThrow("stopped");
		const search = new AbortController();
		const searching = searchWeb(SEARXNG, "query", { fetch: hanging, signal: search.signal });
		search.abort(new Error("stopped too"));
		await expect(searching).rejects.toThrow("stopped too");
		expect(Date.now() - started).toBeLessThan(2_000);
	});

	it("reports an empty page as an error", async () => {
		await expect(
			fetchWeb(READER, "https://example.com", { fetch: fakeFetch(async () => response({ url: "https://example.com", markdown: " " })) }),
		).rejects.toThrow("no readable content");
	});

	it("names the reader's URL and the cause under a failed request, and the URL of a failed status", async () => {
		const refused = fakeFetch(async () => {
			throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
		});
		await expect(fetchWeb(READER, "https://example.com", { fetch: refused })).rejects.toThrow(
			"the page reader at http://reader:8000/read failed: connection refused (ECONNREFUSED)",
		);
		await expect(
			fetchWeb(READER, "https://example.com", { fetch: fakeFetch(async () => response({ detail: "upstream blocked" }, 502)) }),
		).rejects.toThrow("the page reader at http://reader:8000/read returned HTTP 502: upstream blocked");
	});
});

describe("what the web tools return", () => {
	afterEach(() => vi.unstubAllGlobals());
	const run = (tool: unknown, url: string) => (tool as { execute: (args: unknown, api: unknown, context: unknown) => Promise<unknown> }).execute({ url }, {}, { abortSignal: undefined });

	it("is a string: a header naming the page, and where it ended when that is another URL, then the page", async () => {
		const [tool] = webTools({ readerUrl: READER });
		// No output schema is what makes a script's declaration of the tool say it resolves to a string.
		expect((tool as { structuredOutputSchema?: unknown }).structuredOutputSchema).toBeUndefined();
		vi.stubGlobal("fetch", fakeFetch(async () => response({ url: "https://example.com", markdown: "# Same" })));
		expect(await run(tool, "https://example.com/")).toEqual({
			output: [{ type: "text", text: "=== https://example.com/ ===\n# Same" }],
		});
		vi.stubGlobal("fetch", fakeFetch(async () => response({ url: "https://example.com/end", markdown: "# Moved" })));
		expect(await run(tool, "https://example.com/start")).toEqual({
			output: [{ type: "text", text: "=== https://example.com/start -> https://example.com/end ===\n# Moved" }],
		});
	});

	it("web_search's text is a header naming the query, then the results", async () => {
		const [tool] = webTools({ searxngUrl: SEARXNG });
		vi.stubGlobal("fetch", fakeFetch(async () => response({ results: [{ title: "One", url: "https://one.example", content: "first" }] })));
		const result = await (tool as { execute: (args: unknown, api: unknown, context: unknown) => Promise<{ output: unknown }> }).execute({ query: "rust" }, {}, { abortSignal: undefined });
		expect(result.output).toEqual([{ type: "text", text: `=== rust ===\n${JSON.stringify([{ title: "One", url: "https://one.example", snippet: "first" }], null, 2)}` }]);
	});
});

describe("the startup check of the web services", () => {
	const quiet = () => {
		const lines: { level: string; message: string; fields: Record<string, unknown> | undefined }[] = [];
		const log = { info: (message: string, fields?: Record<string, unknown>) => void lines.push({ level: "info", message, fields }), warn: (message: string, fields?: Record<string, unknown>) => void lines.push({ level: "warn", message, fields }) };
		return { lines, log };
	};

	it("asks each configured service once, without blocking, and says when one answers", async () => {
		const seen: string[] = [];
		const { lines, log } = quiet();
		const request = fakeFetch(async (input) => {
			seen.push(String(input));
			return new Response("ok", { status: 200 });
		});
		const probing = probeWebServices({ searxngUrl: SEARXNG, readerUrl: READER, browserlessUrl: "ws://browserless:3000/chromium", browserlessToken: "secret-token" }, log, request);
		// Nothing waited for: the call returned before anything answered (here the fake answers at once).
		expect(probing).toBeInstanceOf(Promise);
		await probing;
		expect(seen).toEqual(["http://searxng:8080/healthz", "http://reader:8000/", "http://browserless:3000/chromium?token=secret-token"]);
		expect(lines.map((line) => line.level)).toEqual(["info", "info", "info"]);
		expect(lines.map((line) => line.message)).toEqual([
			"web_search: SearXNG answers at http://searxng:8080",
			"web_fetch: the page reader answers at http://reader:8000",
			"browser tools: Browserless answers at ws://browserless:3000/chromium",
		]);
		// The token used in the probe is not in the log line.
		expect(JSON.stringify(lines)).not.toContain("secret-token");
	});

	it("warns with the cause and the setting to check when a service does not answer", async () => {
		const { lines, log } = quiet();
		const request = fakeFetch(async (input) => {
			const url = String(input);
			if (url.startsWith(SEARXNG)) throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND searxng"), { code: "ENOTFOUND" }) });
			if (url.startsWith(READER)) throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8000"), { code: "ECONNREFUSED" }) });
			throw new TypeError("fetch failed", { cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
		});
		await probeWebServices({ searxngUrl: SEARXNG, readerUrl: READER, browserlessUrl: "ws://browserless:3000/chromium" }, log, request);
		expect(lines.map((line) => line.level)).toEqual(["warn", "warn", "warn"]);
		const [search, reader, browser] = lines.map((line) => line.message);
		expect(search).toContain("web_search: SearXNG at http://searxng:8080 failed: DNS lookup failed (ENOTFOUND)");
		expect(search).toContain("check SEARXNG_URL");
		expect(search).toContain("web_search fails until it answers");
		expect(reader).toContain("web_fetch: the page reader at http://reader:8000 failed: connection refused (ECONNREFUSED)");
		expect(reader).toContain("check READER_URL");
		expect(browser).toContain("browser tools: Browserless at ws://browserless:3000/chromium failed: connection timed out (UND_ERR_CONNECT_TIMEOUT)");
		expect(browser).toContain("check BROWSERLESS_URL");
	});

	it("warns about an HTTP answer that is not the service expected: SearXNG's health check, an auth refusal", async () => {
		const { lines, log } = quiet();
		const request = fakeFetch(async (input) => {
			const url = String(input);
			if (url.startsWith(SEARXNG)) return new Response("not found", { status: 404 });
			if (url.startsWith(READER)) return new Response("ok", { status: 200 });
			return new Response("no", { status: 401 });
		});
		await probeWebServices({ searxngUrl: SEARXNG, readerUrl: READER, browserlessUrl: "ws://browserless:3000/chromium" }, log, request);
		expect(lines.map((line) => line.level)).toEqual(["warn", "info", "warn"]);
		expect(lines[0]!.message).toContain("web_search: SearXNG at http://searxng:8080 answered HTTP 404 for /healthz");
		expect(lines[0]!.message).toContain("check SEARXNG_URL");
		expect(lines[2]!.message).toContain("browser tools: Browserless at ws://browserless:3000/chromium answered HTTP 401");
		expect(lines[2]!.message).toContain("check BROWSERLESS_URL and BROWSERLESS_TOKEN");
	});

	it("reaches a websocket Browserless URL over http or https for the probe", async () => {
		for (const [given, probed] of [["ws://browserless:3000/chromium", "http://browserless:3000/chromium"], ["wss://browserless.example/chromium", "https://browserless.example/chromium"], ["https://browserless.example/chromium", "https://browserless.example/chromium"]] as const) {
			const { lines, log } = quiet();
			const seen: string[] = [];
			await probeWebServices({ browserlessUrl: given }, log, fakeFetch(async (input) => {
				seen.push(String(input));
				return new Response("ok", { status: 200 });
			}));
			expect(seen, given).toEqual([probed]);
			expect(lines.map((line) => line.level)).toEqual(["info"]);
		}
	});

	it("probes nothing when no service is configured", async () => {
		const { lines, log } = quiet();
		let asked = 0;
		await probeWebServices({}, log, fakeFetch(async () => {
			asked += 1;
			return new Response("ok");
		}));
		expect([asked, lines]).toEqual([0, []]);
	});
});

describe("tool registration", () => {
	it("registers each web tool only when its service is configured, as script-callable only", () => {
		const tools = webTools({ searxngUrl: SEARXNG, readerUrl: READER });
		expect(tools.map((tool) => tool.name).sort()).toEqual(["web_fetch", "web_search"]);
		for (const tool of tools) expect(tool.callers).toEqual(["tools"]);
		expect(webTools({}).map((tool) => tool.name)).toEqual([]);
		expect(webTools({ readerUrl: READER }).map((tool) => tool.name)).toEqual(["web_fetch"]);
	});

	it("names web_search's parameters in camelCase", () => {
		const search = webTools({ searxngUrl: SEARXNG }).find((tool) => tool.name === "web_search")!;
		const properties = (search.parameters as unknown as { properties?: Record<string, unknown> }).properties;
		expect(Object.keys(properties ?? {})).toEqual(expect.arrayContaining(["query", "maxResults", "timeRange"]));
		expect(Object.keys(properties ?? {})).not.toEqual(expect.arrayContaining(["max_results", "time_range"]));
	});

	it("web_fetch's browser fallback is on when Browserless is configured, unless WEB_FETCH_BROWSER_FALLBACK=0", () => {
		expect(browserFallbackEnabled({}, false)).toBe(false);
		expect(browserFallbackEnabled({ WEB_FETCH_BROWSER_FALLBACK: "1" }, false)).toBe(false);
		expect(browserFallbackEnabled({}, true)).toBe(true);
		expect(browserFallbackEnabled({ WEB_FETCH_BROWSER_FALLBACK: "" }, true)).toBe(true);
		expect(browserFallbackEnabled({ WEB_FETCH_BROWSER_FALLBACK: "1" }, true)).toBe(true);
		expect(browserFallbackEnabled({ WEB_FETCH_BROWSER_FALLBACK: "0" }, true)).toBe(false);
	});

	it("reads its services from the environment: unset or empty is off, a malformed URL fails loudly", () => {
		expect(webConfig({})).toEqual({});
		expect(webConfig({ SEARXNG_URL: "", READER_URL: "  " })).toEqual({});
		expect(webConfig({ SEARXNG_URL: "http://searxng:8080/", READER_URL: "http://reader:8000" })).toEqual({ searxngUrl: SEARXNG, readerUrl: READER });
		expect(() => webConfig({ SEARXNG_URL: "searxng:8080" })).toThrow(/SEARXNG_URL must be an http\(s\) URL/);
	});

	it("accepts only http(s) public URLs", () => {
		expect(assertFetchableUrl("https://example.com/a?b=c")).toBe("https://example.com/a?b=c");
		expect(assertFetchableUrl("http://workspace:3000/", { allowHosts: ["workspace"] })).toBe("http://workspace:3000/");
		expect(() => assertFetchableUrl("http://10.253.0.2:3000/", { allowHosts: ["workspace"] })).toThrow();
		for (const url of [
			"http://localhost/",
			"http://192.168.1.1/",
			"http://[::1]/",
			"http://[fd00::1]/",
			"http://[::ffff:127.0.0.1]/",
			"http://crawl4ai-extract:8000/",
			"http://scrapling:8000/",
			"http://reader:8000/",
			"ftp://example.com/",
		]) {
			expect(() => assertFetchableUrl(url)).toThrow();
		}
	});

	it("refuses a host of one label (a container's name) unless it is allowed, and every IPv6 spelling of a private address", () => {
		const refused = (url: string, allowHosts?: string[]) => {
			try {
				assertFetchableUrl(url, allowHosts === undefined ? {} : { allowHosts });
				return false;
			} catch {
				return true;
			}
		};
		// Names Docker's DNS answers on the deployment's network that no list can know: `.env.example`'s memory, and others.
		for (const url of ["http://ntfy/", "http://ollama:11434/api/tags", "http://postgres:5432/", "http://localhost./", "http://workspace.:3000/", "http://app.localhost/"]) {
			expect(refused(url), url).toBe(true);
		}
		// Site-local, the rest of link-local, and a private IPv4 address inside IPv6 (IPv4-compatible, NAT64, 6to4).
		for (const url of ["http://[fec0::1]/", "http://[febf::1]/", "http://[::127.0.0.1]/", "http://[64:ff9b::7f00:1]/", "http://[64:ff9b::a9fe:a9fe]/", "http://[2002:7f00:1::]/", "http://[2002:c0a8:101::1]/"]) {
			expect(refused(url), url).toBe(true);
		}
		// What the README tells people to use still works: the workspace's dev server with BROWSER_LOCAL_HOSTS=workspace.
		expect(refused("http://workspace:3000/", ["workspace"])).toBe(false);
		expect(refused("http://workspace./", ["workspace"])).toBe(false);
		// Public hosts, and public IPv4 addresses inside IPv6, are not touched.
		for (const url of ["https://example.com/", "https://example.com./", "http://[2606:4700::1111]/", "http://[64:ff9b::808:808]/", "http://[2002:808:808::]/", "http://93.184.215.14/"]) {
			expect(refused(url), url).toBe(false);
		}
	});
});
