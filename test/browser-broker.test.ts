// The browser broker: one connection, leased pages, a reaper, and the fetch tabs with their per-site ledger. The parts
// without a browser run everywhere; the rest needs a Chromium (`CHROMIUM`, see fixtures/chromium.ts) and is
// skipped without one. Sites are `*.test` names that the test Chromium resolves to a local server.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BrowserBroker, browserEndpoint, domainOf, Semaphore, withSignal, type BrowserBrokerOptions } from "../src/browser-broker.ts";
import { watchPage } from "../src/browser-page.ts";
import { fetchWithFallback } from "../src/web.ts";
import { CHROMIUM, launchChromium, type LaunchedChromium } from "./fixtures/chromium.ts";

const quiet = { info: () => undefined, warn: () => undefined };

async function scratch(): Promise<{ dir: string; paths: Pick<BrowserBrokerOptions, "ledgerPath" | "eventsPath"> }> {
	const dir = await mkdtemp(join(tmpdir(), "claw-broker-"));
	return { dir, paths: { ledgerPath: join(dir, "ledger.json"), eventsPath: join(dir, "fetch.jsonl") } };
}

describe("broker parts", () => {
	it("a semaphore hands a released permit to the next waiter, and a waiter can give up", async () => {
		const semaphore = new Semaphore(1);
		const first = await semaphore.acquire();
		expect(semaphore.available).toBe(0);
		const second = semaphore.acquire();
		const giveUp = new AbortController();
		const third = semaphore.acquire(giveUp.signal);
		giveUp.abort(new Error("gave up"));
		await expect(third).rejects.toThrow("gave up");
		first();
		first();
		const release = await second;
		expect(semaphore.available).toBe(0);
		release();
		expect(semaphore.available).toBe(1);
	});

	it("withSignal answers at the signal and swallows the loser's later rejection", async () => {
		let reject!: (error: Error) => void;
		const pending = new Promise<never>((_resolve, fail) => {
			reject = fail;
		});
		const stop = new AbortController();
		const raced = withSignal(pending, stop.signal);
		stop.abort(new Error("deadline"));
		await expect(raced).rejects.toThrow("deadline");
		reject(new Error("late"));
		await new Promise((resolve) => setTimeout(resolve, 10));
	});

	it("keys sites by registrable domain, and adds the token to the endpoint", () => {
		expect(domainOf("https://www.ebay.com/itm/1")).toBe("ebay.com");
		expect(domainOf("https://shop.example.co.uk/x")).toBe("example.co.uk");
		expect(domainOf("http://127.0.0.1:3000/")).toBe("127.0.0.1");
		const launch = encodeURIComponent(JSON.stringify({ headless: false }));
		const endpoint = new URL(browserEndpoint(`ws://browserless:3000/?launch=${launch}`, "secret"));
		expect(endpoint.searchParams.get("token")).toBe("secret");
		expect(endpoint.searchParams.get("launch")).toBe(JSON.stringify({ headless: false }));
		expect(browserEndpoint("ws://browserless:3000/", undefined)).toBe("ws://browserless:3000/");
	});

	it("a refused connect backs off: callers are answered at once until it is over, and a taken slot is named", async () => {
		const { dir, paths } = await scratch();
		let now = 1_000_000;
		let attempts = 0;
		const broker = new BrowserBroker({
			endpoint: "ws://browserless:3000/",
			...paths,
			now: () => now,
			log: quiet,
			connect: async () => {
				attempts += 1;
				throw new Error("browserType.connectOverCDP: Unexpected server response: 429 Too Many Requests");
			},
		});
		await expect(broker.browser()).rejects.toThrow("429");
		expect(attempts).toBe(1);
		const health = await broker.health();
		expect(health).toMatchObject({ state: "backoff", slotTaken: true, leases: { preview: 0, fetch: 0 } });
		expect(health.retryAt).toBeGreaterThan(now);

		// While backing off: no new attempt, and a fetch is answered "unavailable" with the time.
		await expect(broker.browser()).rejects.toThrow("unavailable until");
		const fetched = await broker.fetchPage("https://example.com/");
		expect(fetched).toMatchObject({ ok: false, outcome: "unavailable", domain: "example.com" });
		expect(fetched.ok === false && fetched.retryAt).toBe(health.retryAt);
		expect(attempts).toBe(1);
		// No browser is not the site's fault: nothing in its ledger.
		expect(broker.cooldown("https://example.com/")).toEqual({ allowed: true });

		now = health.retryAt! + 1;
		await expect(broker.browser()).rejects.toThrow("429");
		expect(attempts).toBe(2);
		await broker.close();
		await expect(broker.browser()).rejects.toThrow("closed");
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	it("Browserless's token is in no error and no log line when the browser cannot be reached, whatever BROWSERLESS_URL's scheme", { timeout: 30_000 }, async () => {
		// Playwright quotes an http(s):// endpoint whole, query and all, when it cannot connect; a ws:// one without its query.
		const token = "bl-token/0123456789 abcdef";
		// BROWSERLESS_TOKEN, which `host.ts` puts into the URL; or a token written into BROWSERLESS_URL itself, which Playwright
		// quotes as written: a base64 one with "+" (a space once decoded), or one with a lower-case escape.
		const givens = [
			{ url: (base: string) => base, token, forms: [token, encodeURIComponent(token), "bl-token%2F0123456789+abcdef"] },
			{ url: (base: string) => `${base}?token=Zm9v+YmFy/MDEyMzQ1Njc4OQ==`, token: undefined, forms: ["MDEyMzQ1Njc4OQ"] },
			{ url: (base: string) => `${base}?token=secret%2fpart0123456789`, token: undefined, forms: ["part0123456789"] },
		];
		// Nothing listens on 5580: Browserless is down. 5581 refuses a second client, as Browserless does with CONCURRENT=1.
		const busy = createServer((_request, response) => void response.writeHead(429, { "content-type": "text/plain" }).end("Too Many Requests"));
		await new Promise<void>((resolve) => busy.listen(5581, "127.0.0.1", resolve));
		try {
			for (const scheme of ["ws", "http"]) {
				for (const port of [5580, 5581]) for (const given of givens) {
					const { dir, paths } = await scratch();
					const logged: string[] = [];
					const log = (message: string, fields?: Record<string, unknown>) => void logged.push(JSON.stringify({ message, ...fields }));
					// As `host.ts` builds it.
					const broker = new BrowserBroker({ endpoint: browserEndpoint(given.url(`${scheme}://127.0.0.1:${port}/chromium`), given.token), ...paths, connectTimeoutMs: 5_000, log: { info: log, warn: log } });
					await broker.start();
					const readerDown = (async () => new Response(JSON.stringify({ detail: "upstream blocked" }), { status: 502 })) as unknown as typeof fetch;
					const said = await fetchWithFallback("http://reader:8000", "https://example.com/", broker, { fetch: readerDown }).then(() => "answered", (error: Error) => error.message);
					await broker.close();
					await rm(dir, { recursive: true, force: true, maxRetries: 5 });
					expect(said, `${scheme} ${port}`).toContain("in the browser: unavailable: could not connect to the browser");
					const shown = [said, ...logged].join("\n");
					expect(given.forms.filter((form) => shown.includes(form)), `${scheme} ${port}: ${shown}`).toEqual([]);
				}
			}
		} finally {
			await new Promise((resolve) => (busy.closeAllConnections(), busy.close(resolve)));
		}
	});

	it("never fetches a private address, and does not count it against anything", async () => {
		const { dir, paths } = await scratch();
		let attempts = 0;
		const broker = new BrowserBroker({
			endpoint: "ws://browserless:3000/",
			...paths,
			log: quiet,
			connect: async () => {
				attempts += 1;
				throw new Error("unreachable");
			},
		});
		for (const url of ["http://workspace:3000/", "http://10.0.0.1/", "file:///etc/passwd"]) {
			expect(await broker.fetchPage(url)).toMatchObject({ ok: false, outcome: "refused" });
		}
		expect(attempts).toBe(0);
		await broker.close();
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});
});

// close() finds no browser while one is still connecting. The one that arrives afterwards is let go of too: otherwise the
// closed broker keeps the connection (Browserless's only slot), Chromium is never told to close (so it does not write
// its profile), and browser() serves it again.
describe("a broker closed while it connects", () => {
	it("lets go of the browser that arrives after close", async () => {
		const { dir, paths } = await scratch();
		let arrive!: (browser: Browser) => void;
		let closed = false;
		const page = { isClosed: () => false };
		const profile = { pages: () => [page], on: () => undefined };
		const browser = {
			contexts: () => [profile],
			on: () => undefined,
			isConnected: () => !closed,
			close: async () => {
				closed = true;
			},
			newBrowserCDPSession: async () => {
				throw new Error("no CDP here");
			},
		} as unknown as Browser;
		const broker = new BrowserBroker({
			endpoint: "ws://browserless:3000/",
			...paths,
			log: quiet,
			connect: () =>
				new Promise<Browser>((resolve) => {
					arrive = resolve;
				}),
		});
		try {
			const connecting = broker.browser().catch(() => undefined);
			await broker.close();
			arrive(browser);
			await connecting;
			expect(closed).toBe(true);
			await expect(broker.browser()).rejects.toThrow("closed");
		} finally {
			// Its reaper must find no browser once the test is over.
			closed = true;
			await rm(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	it("answers a connect that fails after close as closed, and starts no backoff", async () => {
		const { dir, paths } = await scratch();
		let fail!: (error: Error) => void;
		const logged: string[] = [];
		const broker = new BrowserBroker({
			endpoint: "ws://browserless:3000/",
			...paths,
			log: { info: (message) => void logged.push(message), warn: (message) => void logged.push(message) },
			connect: () =>
				new Promise<Browser>((_resolve, reject) => {
					fail = reject;
				}),
		});
		try {
			const connecting = broker.browser().then(() => undefined, (error: Error) => error);
			await broker.close();
			fail(new Error("WebSocket error: connect ECONNREFUSED"));
			const refused = await connecting;
			expect({ name: refused?.name, message: refused?.message }).toEqual({ name: "BrokerError", message: "the browser broker is closed" });
			expect(logged).toEqual([]);
		} finally {
			await rm(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});
});

describe("web_fetch's browser fallback", () => {
	const reader = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

	it("is not asked when the reader reads the page", async () => {
		let asked = 0;
		const out = await fetchWithFallback("http://reader:8000", "https://example.com/", { fetchPage: async () => {
			asked += 1;
			throw new Error("not used");
		} }, { fetch: reader(200, { url: "https://example.com/", markdown: "# Example" }) });
		expect(out.markdown).toBe("# Example");
		expect(asked).toBe(0);
	});

	it("reads the page's text in the browser when the reader fails", async () => {
		const out = await fetchWithFallback("http://reader:8000", "https://www.zillow.com/x", {
			fetchPage: async (url) => ({ ok: true, outcome: "ok", url, domain: "zillow.com", finalUrl: "https://www.zillow.com/x/", status: 200, title: "Z", html: "<p>homes</p>", text: "  homes  ", ms: 5 }),
		}, { fetch: reader(502, { detail: "upstream returned 403" }) });
		expect(out).toEqual({ url: "https://www.zillow.com/x", finalUrl: "https://www.zillow.com/x/", markdown: "homes" });
	});

	it("says why neither could read it", async () => {
		const retryAt = Date.parse("2026-11-24T12:00:00Z");
		await expect(fetchWithFallback("http://reader:8000", "https://www.g2.com/", {
			fetchPage: async (url) => ({ ok: false, outcome: "cooldown", url, domain: "g2.com", retryAt, ms: 0 }),
		}, { fetch: reader(502, { detail: "upstream returned 403" }) })).rejects.toThrow(
			"the page reader at http://reader:8000/read returned HTTP 502: upstream returned 403; in the browser: not tried: the site blocked earlier attempts, so it is left alone until 2026-11-24T12:00:00.000Z",
		);
		await expect(fetchWithFallback("http://reader:8000", "https://www.etsy.com/", {
			fetchPage: async (url) => ({ ok: false, outcome: "challenge", vendor: "datadome", url, domain: "etsy.com", status: 403, ms: 0 }),
		}, { fetch: reader(502, { detail: "x" }) })).rejects.toThrow("in the browser: a bot check (datadome) stood in front of the page");
	});

	it("a URL the reader refuses is never tried in the browser", async () => {
		let asked = 0;
		await expect(fetchWithFallback("http://reader:8000", "http://workspace:3000/", { fetchPage: async () => {
			asked += 1;
			throw new Error("not used");
		} })).rejects.toThrow("refusing internal host");
		expect(asked).toBe(0);
	});
});

describe.skipIf(CHROMIUM === undefined)("the broker on a real Chromium", () => {
	let chromium: LaunchedChromium;
	let server: Server;
	let port: number;
	const hits: string[] = [];
	let dir: string;
	let broker: BrowserBroker;
	let options: BrowserBrokerOptions;

	const site = (name: string, path: string) => `http://${name}.test:${String(port)}${path}`;
	const html = (title: string, body: string) => `<!doctype html><title>${title}</title><body>${body}</body>`;

	beforeAll(async () => {
		chromium = await launchChromium(CHROMIUM!);
		server = createServer((request, response) => {
			const path = request.url ?? "/";
			hits.push(`${request.headers.host?.split(":")[0] ?? ""}${path}`);
			const send = (status: number, body: string, headers: Record<string, string> = {}) => {
				response.writeHead(status, { "content-type": "text/html", ...headers });
				response.end(body);
			};
			if (path === "/ok") return send(200, html("Fine", "<p>hello world</p>"));
			if (path === "/forbidden") return send(403, html("Forbidden", "<p>no</p>"));
			if (path === "/missing") return send(404, html("Not found", "<p>gone</p>"));
			if (path === "/broken") return send(500, html("Oops", "<p>broken</p>"));
			if (path === "/datadome") return send(403, html("site", "<iframe src=\"https://geo.captcha-delivery.com/captcha/?initialCid=x\"></iframe>"));
			if (path === "/moment") return send(503, html("Just a moment...", "<p>Checking your browser</p>"));
			if (path === "/moment-clears") return send(200, html("Just a moment...", "<script>setTimeout(() => location.replace('/ok'), 300)</script>"));
			if (path === "/private-image") return send(200, html("Page", `<p>text</p><img src="http://localhost:${String(port)}/secret">`));
			if (path === "/to-private") return send(302, "", { location: `http://localhost:${String(port)}/secret` });
			if (path === "/secret") return send(200, html("Secret", "<p>secret</p>"));
			if (path === "/slow") return void setTimeout(() => send(200, html("Slow", "<p>late</p>")), 3_000);
			send(404, "");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		port = (server.address() as AddressInfo).port;
	});

	afterAll(async () => {
		server?.closeAllConnections();
		server?.close();
		await chromium?.stop();
	});

	beforeEach(async () => {
		({ dir } = await scratch());
		hits.length = 0;
		options = {
			endpoint: chromium.wsUrl,
			ledgerPath: join(dir, "ledger.json"),
			eventsPath: join(dir, "fetch.jsonl"),
			// The test's public internet: the *.test sites. localhost stands for the workspace network.
			allowUrl: (url) => /^https?:\/\/[a-z0-9-]+\.test(?::\d+)?\//u.test(url),
			settleMs: 500,
			interstitialMs: 2_000,
			configTag: "test",
			log: quiet,
		};
		broker = new BrowserBroker(options);
		await broker.start();
	});

	/** Disconnect without Browser.close (which `close()` sends): the Chromium is shared by these tests. */
	const disconnect = async (owner: BrowserBroker) => {
		const browser: Browser | undefined = await owner.browser().catch(() => undefined);
		await browser?.close();
	};

	afterEach(async () => {
		await disconnect(broker);
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	it("is one connection: the preview's browser and context are the broker's, the profile is contexts()[0]", async () => {
		const source = broker.previewSource();
		const browser = await source.browser();
		expect(await broker.browser()).toBe(browser);
		const profile = await source.context();
		expect(profile).toBe(browser.contexts()[0]);
		const page = await profile.newPage();
		await source.adoptPage!(page);
		expect((await broker.health()).leases).toEqual({ preview: 1, fetch: 0 });
		// Its requests are watched from before it loads anything, for the browser tools' reads.
		expect(watchPage(page).sawLoad()).toBe(true);
		await page.close();
		await expect.poll(async () => (await broker.health()).leases).toEqual({ preview: 0, fetch: 0 });

		// The preview's "restart" is a check first: a browser that answers is kept, with everything in it.
		await source.restart!("page crashed");
		expect(await broker.browser()).toBe(browser);
		expect(browser.isConnected()).toBe(true);
		expect((await broker.health()).generation).toBe(1);

		// A page from another context is not a preview page.
		const other = await browser.newContext();
		await expect(source.adoptPage!(await other.newPage())).rejects.toThrow("profile context");
		await other.close();
	});

	it("reads a page in a fresh context that is gone afterwards, and records it", async () => {
		const browser = await broker.browser();
		const contextsBefore = browser.contexts().length;
		const result = await broker.fetchPage(site("alpha", "/ok"));
		expect(result).toMatchObject({ ok: true, outcome: "ok", status: 200, title: "Fine", domain: "alpha.test", finalUrl: site("alpha", "/ok") });
		expect(result.ok && result.text).toBe("hello world");
		expect(result.ok && result.html).toContain("<p>hello world</p>");
		expect(browser.contexts()).toHaveLength(contextsBefore);
		expect((await broker.health()).leases).toEqual({ preview: 0, fetch: 0 });
		// The log is written behind the answer.
		const events = async () => (await readFile(options.eventsPath, "utf8").catch(() => "")).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
		await expect.poll(events).toEqual([expect.objectContaining({ domain: "alpha.test", outcome: "ok", status: 200, chars: 11, config: "test" })]);
	});

	it("a fetch tab never sees the profile's cookies", async () => {
		const profile = await broker.profileContext();
		await profile.addCookies([{ name: "session", value: "user", domain: "cookie.test", path: "/" }]);
		const seen: string[] = [];
		server.on("request", (request) => {
			if (request.headers.host?.startsWith("cookie.test")) seen.push(request.headers.cookie ?? "");
		});
		await broker.fetchPage(site("cookie", "/ok"));
		expect(seen).toEqual([""]);
		await profile.clearCookies();
	});

	it("a block, a challenge, a server error and a 404 are told apart, and only answers clear a site", async () => {
		expect(await broker.fetchPage(site("blocked", "/forbidden"))).toMatchObject({ ok: false, outcome: "blocked", status: 403 });
		expect(await broker.fetchPage(site("datadome", "/datadome"))).toMatchObject({ ok: false, outcome: "challenge", vendor: "datadome", status: 403 });
		expect(await broker.fetchPage(site("broken", "/broken"))).toMatchObject({ ok: false, outcome: "error", status: 500 });
		expect(await broker.fetchPage(site("missing", "/missing"))).toMatchObject({ ok: false, outcome: "http-error", status: 404 });

		// A blocked site is not knocked on again: the answer comes from the ledger, without a request.
		const before = hits.length;
		const again = await broker.fetchPage(site("blocked", "/ok"));
		expect(again).toMatchObject({ ok: false, outcome: "cooldown" });
		expect(again.ok === false && again.retryAt).toBeGreaterThan(Date.now() + 23 * 3_600_000);
		expect(hits.length).toBe(before);
		expect(broker.cooldown(site("missing", "/"))).toEqual({ allowed: true });
		expect(broker.cooldown(site("broken", "/"))).toMatchObject({ allowed: false });

		broker.clearCooldown(site("blocked", "/"));
		expect(await broker.fetchPage(site("blocked", "/ok"))).toMatchObject({ ok: true });
	});

	it("waits out an interstitial that clears, and reports one that does not", async () => {
		const cleared = await broker.fetchPage(site("clears", "/moment-clears"));
		expect(cleared).toMatchObject({ ok: true, title: "Fine", finalUrl: site("clears", "/ok") });
		const stuck = await broker.fetchPage(site("stuck", "/moment"));
		expect(stuck).toMatchObject({ ok: false, outcome: "challenge", vendor: "cloudflare", status: 503 });
		expect(stuck.ms).toBeGreaterThanOrEqual(2_000);
	});

	it("a fetch page cannot reach a private address, by subresource or by redirect", async () => {
		const page = await broker.fetchPage(site("public", "/private-image"));
		expect(page).toMatchObject({ ok: true, title: "Page" });
		expect(hits).not.toContain("localhost/secret");

		const redirected = await broker.fetchPage(site("redirector", "/to-private"));
		expect(redirected).toMatchObject({ ok: false, outcome: "refused" });
		expect(redirected.ok === false && redirected.error).toContain("localhost");
		// Not the site's fault in the ledger's sense: no cooldown.
		expect(broker.cooldown(site("redirector", "/"))).toEqual({ allowed: true });
	});

	it("bounds a fetch by its deadline, and backs the site off for minutes", async () => {
		const result = await broker.fetchPage(site("slow", "/slow"), { timeoutMs: 1_000 });
		expect(result).toMatchObject({ ok: false, outcome: "timeout" });
		expect(result.ms).toBeLessThan(2_500);
		const cooldown = broker.cooldown(site("slow", "/"));
		expect(cooldown.allowed).toBe(false);
		expect(cooldown.until! - Date.now()).toBeLessThanOrEqual(10 * 60_000);
		// Its context was closed with it.
		const browser = await broker.browser();
		expect(browser.contexts()).toHaveLength(1);
	});

	it("one fetch per site at a time, and no more than the slots: the rest are answered, not queued forever", async () => {
		await disconnect(broker);
		broker = new BrowserBroker({ ...options, fetchConcurrency: 1, queueWaitMs: 300 });
		await broker.start();
		const slow = broker.fetchPage(site("one", "/slow"), { timeoutMs: 2_000 });
		await expect.poll(async () => (await broker.health()).fetchSlotsFree).toBe(0);
		expect(await broker.fetchPage(site("one", "/ok"))).toMatchObject({ ok: false, outcome: "domain-busy" });
		expect(await broker.fetchPage(site("two", "/ok"))).toMatchObject({ ok: false, outcome: "busy" });
		expect((await broker.health()).fetchSlotsFree).toBe(0);
		await slow;
		expect((await broker.health()).fetchSlotsFree).toBe(1);
		expect(await broker.fetchPage(site("two", "/ok"))).toMatchObject({ ok: true });
	});

	it("the reaper closes what nobody owns after its grace, and keeps the blank page and the preview's pages", async () => {
		await disconnect(broker);
		let now = Date.now();
		broker = new BrowserBroker({ ...options, unregisteredGraceMs: 60_000, now: () => now });
		await broker.start();
		const browser = await broker.browser();
		const profile = await broker.profileContext();
		const adopted = await profile.newPage();
		await broker.adoptPreviewPage(adopted);
		const stray = await profile.newPage();
		const leftover = await browser.newContext();
		await leftover.newPage();

		await broker.reap();
		expect(stray.isClosed()).toBe(false);
		expect(browser.contexts()).toContain(leftover);

		now += 60_000;
		await broker.reap();
		expect(stray.isClosed()).toBe(true);
		expect(browser.contexts()).not.toContain(leftover);
		expect(adopted.isClosed()).toBe(false);
		// The blank page that keeps a headful Chromium alive is still there.
		expect(profile.pages().filter((page) => !page.isClosed()).length).toBeGreaterThanOrEqual(2);
		expect(await broker.health({ deep: true })).toMatchObject({ state: "up", leases: { preview: 1, fetch: 0 }, probe: { ok: true } });
		await adopted.close();
	});
});

// Last, with its own Chromium: these close the browser for good.
describe.skipIf(CHROMIUM === undefined)("the broker letting go of its browser", () => {
	it("closes an idle browser gracefully; the next use connects again", async () => {
		const own = await launchChromium(CHROMIUM!);
		const { dir, paths } = await scratch();
		let now = Date.now();
		const broker = new BrowserBroker({ endpoint: own.wsUrl, ...paths, idleCloseMs: 1_000, now: () => now, log: quiet });
		const first = await broker.browser();
		now += 2_000;
		await broker.reap();
		// Browser.close: the Chromium itself exits, as Browserless's would.
		await new Promise<void>((resolve) => (own.child.exitCode === null ? own.child.once("exit", () => resolve()) : resolve()));
		expect(first.isConnected()).toBe(false);
		expect((await broker.health()).state).toBe("idle");
		await expect(broker.browser()).rejects.toThrow("could not connect");
		await broker.close();
		await own.stop();
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});
});
