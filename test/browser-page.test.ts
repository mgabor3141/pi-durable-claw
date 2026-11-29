// Reading an agent's page (src/browser-page.ts): the text once it has stopped changing, and the notes about the page's
// state. The notes' rules run everywhere; reading real pages needs a Chromium (`CHROMIUM`, see
// fixtures/chromium.ts) and is skipped without one. Sites are `*.test` names that the test Chromium resolves to a local
// server.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BrowserSessions, type SharedBrowserProvider } from "../src/browser.ts";
import { pageNotes, readPage, watchPage, type PageRead } from "../src/browser-page.ts";
import { BROWSER_NOTES } from "../src/prompts.ts";
import { CHROMIUM, launchChromium, type LaunchedChromium } from "./fixtures/chromium.ts";

const page = (read: Partial<PageRead>): PageRead => ({
	url: "https://example.com/",
	title: "Example",
	text: "",
	chars: 2_000,
	ready: "complete",
	status: 200,
	challenge: undefined,
	consent: undefined,
	state: "settled",
	...read,
});

describe("the notes about a page", () => {
	it("an ordinary page has none", () => {
		expect(pageNotes(page({}))).toEqual([]);
		// The browser does not always say the status (a restored page): that is not a note.
		expect(pageNotes(page({ status: 0 }))).toEqual([]);
	});

	it("a page that is not there yet: still loading, still changing, waiting for an answer, on its way elsewhere, or not answering", () => {
		expect(pageNotes(page({ ready: "loading", state: "changing" }))).toEqual([BROWSER_NOTES.loading]);
		expect(pageNotes(page({ state: "changing" }))).toEqual([BROWSER_NOTES.changing]);
		expect(pageNotes(page({ state: "waiting" }))).toEqual([BROWSER_NOTES.waiting]);
		expect(pageNotes(page({ state: "leaving" }))).toEqual([BROWSER_NOTES.leaving]);
		expect(pageNotes(page({ ready: undefined, chars: 0, state: "changing" }))).toEqual([BROWSER_NOTES.unreadable]);
	});

	it("a page with next to nothing on it", () => {
		expect(pageNotes(page({ chars: 12 }))).toEqual([BROWSER_NOTES.empty(12)]);
		expect(pageNotes(page({ chars: 130 }))).toEqual([]);
	});

	it("a bot check, a block, and the status the site answered with", () => {
		expect(pageNotes(page({ chars: 40, status: 403, challenge: { vendor: "cloudflare", kind: "interstitial" } }))).toEqual([
			BROWSER_NOTES.interstitial("cloudflare"),
			BROWSER_NOTES.status(403),
		]);
		expect(pageNotes(page({ chars: 40, challenge: { vendor: "datadome", kind: "captcha" } }))).toEqual([BROWSER_NOTES.captcha("datadome")]);
		expect(pageNotes(page({ challenge: { vendor: "akamai", kind: "block" } }))).toEqual([BROWSER_NOTES.blocked("akamai")]);
		expect(pageNotes(page({ status: 404 }))).toEqual([BROWSER_NOTES.status(404)]);
	});

	it("a consent dialog, last", () => {
		expect(pageNotes(page({ state: "changing", consent: "OneTrust" }))).toEqual([BROWSER_NOTES.changing, BROWSER_NOTES.consent("OneTrust")]);
	});
});

const article = "<p>An ordinary paragraph about an ordinary product, long enough to count as a page with something on it.</p>".repeat(3);
const html = (title: string, body: string) => `<!doctype html><title>${title}</title><body>${body}</body>`;

describe.skipIf(CHROMIUM === undefined)("reading real pages", () => {
	let launched: LaunchedChromium;
	let browser: Browser;
	let profile: BrowserContext;
	let server: Server;
	let port: number;
	const opened: Page[] = [];

	const site = (name: string, path: string) => `http://${name}.test:${String(port)}${path}`;
	const open = async (path: string): Promise<Page> => {
		const tab = await profile.newPage();
		opened.push(tab);
		await tab.goto(site("shop", path), { waitUntil: "domcontentloaded" });
		return tab;
	};

	beforeAll(async () => {
		launched = await launchChromium(CHROMIUM!);
		browser = await chromium.connectOverCDP(launched.wsUrl);
		profile = browser.contexts()[0]!;
		server = createServer((request, response) => {
			const path = request.url ?? "/";
			const send = (status: number, body: string) => {
				response.writeHead(status, { "content-type": "text/html" });
				response.end(body);
			};
			// The price arrives after the document, from a request the page makes, as a shop's does.
			const ask = `fetch("/price").then((answer) => answer.text()).then((price) => { document.getElementById("price").textContent = price; })`;
			if (path === "/price") return void setTimeout(() => send(200, "Price: 129,90 EUR"), 900);
			if (path === "/late") return send(200, html("Pump", `<h1>Pump D5</h1>${article}<p id="price"></p><script>${ask}</script>`));
			// The same, asked for only when a button is clicked.
			if (path === "/ask") return send(200, html("Pump", `<h1>Pump D5</h1>${article}<p id="price"></p><button id="show" onclick='${ask}'>Show price</button>`));
			if (path === "/ticker") return send(200, html("Ticker", `${article}<p id="n"></p><script>let n = 0; setInterval(() => { document.getElementById("n").textContent = String(n += 1); }, 100)</script>`));
			if (path === "/forbidden") return send(403, html("Forbidden", article));
			if (path === "/moment") return send(503, html("Just a moment...", "<p>Verifying you are human.</p>"));
			// An interstitial that lets the browser through after a moment.
			if (path === "/moment-clears") return send(403, html("Just a moment...", `<p>Verifying you are human.</p><script>setTimeout(() => { location.replace("/plain"); }, 1200)</script>`));
			if (path === "/empty") return send(200, html("Canvas", "<canvas></canvas>"));
			if (path === "/consent") return send(200, html("Shop", `${article}<div id="onetrust-banner-sdk" style="position:fixed;bottom:0;left:0;right:0;height:140px">We use cookies <button>Accept</button></div>`));
			if (path === "/consent-answered") return send(200, html("Shop", `${article}<div id="onetrust-banner-sdk" style="display:none">We use cookies</div><div id="usercentrics-root"></div>`));
			if (path === "/consent-shadow") {
				const wall = `<div data-testid="uc-default-wall" style="position:fixed;inset:0"><div role="dialog" style="width:400px;height:300px">Privacy settings <button>Deny</button></div></div>`;
				return send(200, html("Shop", `${article}<div id="usercentrics-root"></div><script>document.getElementById("usercentrics-root").attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(wall)}</script>`));
			}
			// A button whose script goes elsewhere a moment after the click, to a page the server is slow to send.
			if (path === "/jumps") return send(200, html("First", `${article}<button id="jump" onclick="setTimeout(() => { location.href = '/slow-next'; }, 100)">Next</button>`));
			if (path === "/slow-next") return void setTimeout(() => send(200, html("Second", `<h1>Second page</h1>${article}`)), 1_200);
			if (path === "/plain") return send(200, html("Plain", article));
			if (path === "/picture") return send(200, html("Picture", `${article}<img src="/never.png">`));
			// Never answered.
			if (path === "/never.png") return;
			send(404, html("Not found", "<p>gone</p>"));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		port = (server.address() as AddressInfo).port;
	});

	afterEach(async () => {
		for (const tab of opened.splice(0)) await tab.close().catch(() => undefined);
	});

	afterAll(async () => {
		await browser?.close().catch(() => undefined);
		server?.closeAllConnections();
		server?.close();
		await launched?.stop();
	});

	it("an ordinary page is read at once, with the status it was served with and no notes", async () => {
		const started = Date.now();
		const read = await readPage(await open("/plain"), 10_000);
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(read).toMatchObject({ title: "Plain", ready: "complete", status: 200, state: "settled", challenge: undefined, consent: undefined });
		expect(read.text).toContain("An ordinary paragraph");
		expect(read.chars).toBe(read.text.length);
		expect(pageNotes(read)).toEqual([]);
	});

	it("waits for what the page asked for while it loaded: the price is in the first read", async () => {
		// Watched from before it loaded anything, as the broker watches a preview tab: every request is known.
		const tab = await profile.newPage();
		opened.push(tab);
		const activity = watchPage(tab);
		expect(watchPage(tab)).toBe(activity);
		await tab.goto(site("shop", "/late"), { waitUntil: "domcontentloaded" });
		expect(activity.sawLoad()).toBe(true);
		const read = await readPage(tab, 10_000, { activity });
		expect(read.text).toContain("Price: 129,90 EUR");
		expect(read.state).toBe("settled");
		expect(pageNotes(read)).toEqual([]);

		// Taken after someone else loaded it: its first requests were not seen, and Playwright's count of them is used.
		const late = await open("/late");
		expect(watchPage(late).sawLoad()).toBe(false);
		expect((await readPage(late, 10_000, { activity: watchPage(late) })).text).toContain("Price: 129,90 EUR");
	});

	it("does not wait for what cannot change the text: a picture that never arrives", async () => {
		const tab = await profile.newPage();
		opened.push(tab);
		const activity = watchPage(tab);
		await tab.goto(site("shop", "/picture"), { waitUntil: "domcontentloaded" });
		const started = Date.now();
		const read = await readPage(tab, 10_000, { activity });
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(read).toMatchObject({ ready: "interactive", state: "settled" });
		expect(pageNotes(read)).toEqual([]);

		// Without the watch the whole network is waited for, to the end of the wait; the text held still, so no note.
		const unwatched = await readPage(await open("/picture"), 10_000, { settleMs: 1_500 });
		expect(unwatched.state).toBe("settled");
	});

	it("says when the page is still waiting for an answer it asked for", async () => {
		const tab = await profile.newPage();
		opened.push(tab);
		const activity = watchPage(tab);
		await tab.goto(site("shop", "/late"), { waitUntil: "domcontentloaded" });
		// The price takes 900 ms; this read has 600.
		const read = await readPage(tab, 10_000, { activity, settleMs: 600 });
		expect(read.text).not.toContain("Price:");
		expect(pageNotes(read)).toEqual([BROWSER_NOTES.waiting]);
	});

	it("a page that never holds still is read within the wait, and the notes say it was changing", async () => {
		const started = Date.now();
		const read = await readPage(await open("/ticker"), 10_000, { settleMs: 1_500 });
		expect(Date.now() - started).toBeLessThan(3_000);
		expect(read.state).toBe("changing");
		expect(read.text).toContain("An ordinary paragraph");
		expect(pageNotes(read)).toEqual([BROWSER_NOTES.changing]);
	});

	it("cuts the text at the limit and still says how long it is", async () => {
		const read = await readPage(await open("/plain"), 20);
		expect(read.text).toBe("An ordinary paragrap");
		expect(read.chars).toBeGreaterThan(200);
		// The limit does not make a page look short to the bot-wall rules.
		expect(pageNotes(read)).toEqual([]);
	});

	it("says what stands in the way: an error status, a bot check, an empty page", async () => {
		expect(pageNotes(await readPage(await open("/forbidden"), 10_000))).toEqual([BROWSER_NOTES.status(403)]);
		expect(pageNotes(await readPage(await open("/moment"), 10_000))).toEqual([BROWSER_NOTES.interstitial("cloudflare"), BROWSER_NOTES.status(503)]);
		expect(pageNotes(await readPage(await open("/empty"), 10_000))).toEqual([BROWSER_NOTES.empty(0)]);
	});

	it("sees a consent dialog that is open, also one drawn where the page's text does not reach, and none that is answered", async () => {
		expect(pageNotes(await readPage(await open("/consent"), 10_000))).toEqual([BROWSER_NOTES.consent("OneTrust")]);
		const shadow = await readPage(await open("/consent-shadow"), 10_000);
		expect(shadow.text).not.toContain("Privacy settings");
		expect(pageNotes(shadow)).toEqual([BROWSER_NOTES.consent("Usercentrics")]);
		expect(pageNotes(await readPage(await open("/consent-answered"), 10_000))).toEqual([]);
	});

	describe("as the browser tools read them", () => {
		/** As the bridge opens an agent's tab: a failed first load is reported to the panel, not to the caller. */
		const bridge: SharedBrowserProvider = async (_conversationId, url) => {
			const tab = await profile.newPage();
			opened.push(tab);
			await tab.goto(url, { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => undefined);
			return { id: `tab${String(opened.length)}`, page: tab, touch: () => undefined, close: () => tab.close() };
		};
		const THREAD = 1 as never;

		it("browser_open gives the settled page; a click gives what it asked for, or the page it lands on", async () => {
			const sessions = new BrowserSessions(() => bridge);
			const first = await sessions.open(THREAD, { url: site("shop", "/late") });
			expect(first).toMatchObject({ title: "Pump", status: 200, notes: [], truncated: false });
			expect(first.text).toContain("Price: 129,90 EUR");

			// A click whose script asks the server: the answer is in the click's own result.
			const asks = await sessions.open(THREAD, { url: site("shop", "/ask") });
			expect(asks.text).not.toContain("Price:");
			const shown = await sessions.act(THREAD, asks.sessionId, [{ action: "click", selector: "#show" }]);
			expect(shown.text).toContain("Price: 129,90 EUR");
			expect(shown.notes).toEqual([]);
			await sessions.close(THREAD, asks.sessionId);

			const jumps = await sessions.open(THREAD, { url: site("shop", "/jumps") });
			expect(jumps.notes).toEqual([BROWSER_NOTES.others([{ sessionId: first.sessionId, host: `shop.test:${String(port)}` }])]);
			const landed = await sessions.act(THREAD, jumps.sessionId, [{ action: "click", selector: "#jump" }]);
			expect(landed).toMatchObject({ title: "Second", url: site("shop", "/slow-next"), notes: [] });
			expect(landed.text).toContain("Second page");
			// The first page was not touched by any of it.
			expect((await sessions.read(THREAD, first.sessionId)).title).toBe("Pump");
		});

		it("gives a bot wall's interstitial the time to clear by itself, and reports one that stays", async () => {
			const sessions = new BrowserSessions(() => bridge, { interstitialMs: 3_000 });
			const through = await sessions.open(THREAD, { url: site("shop", "/moment-clears") });
			expect(through).toMatchObject({ title: "Plain", url: site("shop", "/plain"), status: 200, notes: [] });

			const started = Date.now();
			const stuck = await sessions.open(THREAD, { url: site("shop", "/moment") });
			expect(Date.now() - started).toBeGreaterThanOrEqual(3_000);
			expect(stuck.title).toBe("Just a moment...");
			expect(stuck.notes.slice(0, 2)).toEqual([BROWSER_NOTES.interstitial("cloudflare"), BROWSER_NOTES.status(503)]);
			// Reading it again does not wait for it again.
			const again = Date.now();
			await sessions.read(THREAD, stuck.sessionId);
			expect(Date.now() - again).toBeLessThan(2_500);
			// Going somewhere else in the same page waits for that page as for a new one.
			const moved = await sessions.act(THREAD, stuck.sessionId, [{ action: "goto", url: site("shop", "/moment-clears") }]);
			expect(moved).toMatchObject({ title: "Plain", notes: [] });
		});

		it("an address that brings no page fails the open and leaves no tab behind", async () => {
			const sessions = new BrowserSessions(() => bridge);
			const kept = await sessions.open(THREAD, { url: site("shop", "/plain") });
			const before = profile.pages().length;
			// Chromium refuses port 1 without asking the network.
			await expect(sessions.open(THREAD, { url: "http://closed.test:1/" })).rejects.toThrow("could not load http://closed.test:1/: the browser got no page from it");
			expect(profile.pages().length).toBe(before);
			expect((await sessions.read(THREAD, kept.sessionId)).title).toBe("Plain");
		});

		it("a page whose browser goes away says so", async () => {
			const own = await launchChromium(CHROMIUM!);
			const ownBrowser = await chromium.connectOverCDP(own.wsUrl);
			const sessions = new BrowserSessions(() => async (_conversationId, url) => {
				const tab = await ownBrowser.contexts()[0]!.newPage();
				await tab.goto(url, { waitUntil: "domcontentloaded" });
				return { id: "only", page: tab, touch: () => undefined, close: () => tab.close() };
			});
			await sessions.open(THREAD, { url: site("shop", "/plain") });
			await own.stop();
			await expect.poll(() => ownBrowser.isConnected()).toBe(false);
			await expect(sessions.read(THREAD, "only")).rejects.toThrow(`browser page only is closed: the browser was restarted or lost its connection, which closes every page. It was at "${site("shop", "/plain")}"`);
		});
	});
});
