import { afterEach, describe, expect, it, vi } from "vitest";
import { assertFetchableUrl, searchWeb, fetchWeb, webConfig, webTools } from "../src/web.ts";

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

	it("reports backend errors with the response detail", async () => {
		await expect(
			searchWeb(SEARXNG, "fail", { fetch: fakeFetch(async () => response({ detail: "engine unavailable" }, 502)) }),
		).rejects.toThrow("searxng returned HTTP 502: engine unavailable");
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
});

describe("web_fetch's result", () => {
	afterEach(() => vi.unstubAllGlobals());
	const run = (tool: unknown, url: string) => (tool as { execute: (args: unknown, api: unknown, context: unknown) => Promise<unknown> }).execute({ url }, {}, { abortSignal: undefined });

	it("is a string: the page as untrusted data, with a line above it only when the page ended on another URL", async () => {
		const [tool] = webTools({ readerUrl: READER });
		// No output schema is what makes a script's declaration of the tool say it resolves to a string.
		expect((tool as { structuredOutputSchema?: unknown }).structuredOutputSchema).toBeUndefined();
		vi.stubGlobal("fetch", fakeFetch(async () => response({ url: "https://example.com", markdown: "# Same" })));
		expect(await run(tool, "https://example.com/")).toEqual({
			output: [{ type: "text", text: '<untrusted-web-page source="https://example.com">\n# Same\n</untrusted-web-page>' }],
		});
		vi.stubGlobal("fetch", fakeFetch(async () => response({ url: "https://example.com/end", markdown: "# Moved" })));
		expect(await run(tool, "https://example.com/start")).toEqual({
			output: [{ type: "text", text: 'Final URL: https://example.com/end\n\n<untrusted-web-page source="https://example.com/end">\n# Moved\n</untrusted-web-page>' }],
		});
	});

	it("names the page's HTTP status when the browser fallback read it and it was not 200; the reader reports none", async () => {
		vi.stubGlobal("fetch", fakeFetch(async () => response({ detail: "upstream returned 403" }, 502)));
		let status = 0;
		const [tool] = webTools({
			readerUrl: READER,
			browserFallback: { fetchPage: async (url) => ({ ok: true, outcome: "ok", url, domain: "example.com", finalUrl: "https://example.com/next", status, title: "T", html: "", text: "words", ms: 1 }) },
		});
		const page = '<untrusted-web-page source="https://example.com/next">\nwords\n</untrusted-web-page>';
		status = 203;
		expect(await run(tool, "https://example.com/")).toEqual({ output: [{ type: "text", text: `Final URL: https://example.com/next\nHTTP status: 203\n\n${page}` }] });
		// 0 is a page the browser saw no response for: nothing is known, so nothing is said.
		for (status of [200, 0]) expect(await run(tool, "https://example.com/")).toEqual({ output: [{ type: "text", text: `Final URL: https://example.com/next\n\n${page}` }] });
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
		for (const url of ["http://hindsight:8888/v1/default/banks", "http://ntfy/", "http://ollama:11434/api/tags", "http://postgres:5432/", "http://localhost./", "http://workspace.:3000/", "http://app.localhost/"]) {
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
