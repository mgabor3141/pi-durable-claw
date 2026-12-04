// What browser_act and browser_screenshot do beyond selectors (src/browser.ts): the pointer at a point of the view, as
// the view's screenshot shows it, and typing into what has focus. The size rule runs everywhere; the rest needs a
// Chromium (`CHROMIUM`, see fixtures/chromium.ts).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BrowserSessions, type SharedBrowserProvider } from "../src/browser.ts";
import { fitForModels, imageSize } from "../src/images.ts";
import { browserPointOutside, browserViewChanged } from "../src/prompts.ts";
import { CHROMIUM, launchChromium, type LaunchedChromium } from "./fixtures/chromium.ts";

const THREAD = 1 as never;

describe("the size a screenshot of the view is drawn at", () => {
	it("is the view's own when every model takes it as it is, and Anthropic's examples otherwise", () => {
		expect(fitForModels(1280, 800)).toEqual({ width: 1280, height: 800 });
		expect(fitForModels(1920, 1080)).toEqual({ width: 1456, height: 819 });
		expect(fitForModels(1075, 1520)).toEqual({ width: 924, height: 1307 });
		expect(fitForModels(400, 3000).height).toBeLessThanOrEqual(1568);
	});
});

const html = (title: string, body: string) => `<!doctype html><title>${title}</title><body style="margin:0">${body}</body>`;

describe.skipIf(CHROMIUM === undefined)("browser_act on a real Chromium", () => {
	let launched: LaunchedChromium;
	let browser: Browser;
	let profile: BrowserContext;
	let server: Server;
	let port: number;
	const opened: Page[] = [];
	const site = (path: string) => `http://shop.test:${String(port)}${path}`;

	/** As the bridge opens an agent's tab: its own DevTools session sets the view's size, as the Browser panel asks. */
	const resize = async (page: Page, width: number, height: number) => {
		const cdp = await profile.newCDPSession(page);
		await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
	};
	const bridge: SharedBrowserProvider = async (_conversationId, url) => {
		const tab = await profile.newPage();
		opened.push(tab);
		await resize(tab, 1280, 800);
		await tab.goto(url, { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => undefined);
		return { id: `tab${String(opened.length)}`, page: tab, touch: () => undefined, close: () => tab.close() };
	};

	beforeAll(async () => {
		launched = await launchChromium(CHROMIUM!);
		browser = await chromium.connectOverCDP(launched.wsUrl);
		profile = browser.contexts()[0]!;
		server = createServer((request, response) => {
			const send = (body: string) => {
				response.writeHead(200, { "content-type": "text/html" });
				response.end(body);
			};
			// Two 20-pixel targets, one in the first view and one far below it; every pointer event is written down.
			const log = `<pre id="log"></pre><script>
				const log = (line) => { document.getElementById("log").textContent += line + "\\n"; };
				for (const type of ["click", "dblclick", "contextmenu", "auxclick"]) document.addEventListener(type, (event) => { if (event.target.id) log(type + " " + event.target.id + " " + event.button); if (type === "contextmenu") event.preventDefault(); });
				document.addEventListener("mousedown", (event) => log("down " + event.clientX + "," + event.clientY));
				document.addEventListener("mouseup", (event) => log("up " + event.clientX + "," + event.clientY));
			</script>`;
			const target = (id: string, left: number, top: number) => `<div id="${id}" style="position:absolute;left:${String(left)}px;top:${String(top)}px;width:20px;height:20px;background:#c00"></div>`;
			if (request.url === "/targets") return send(html("Targets", `<div style="height:4000px"></div>${target("near", 300, 200)}${target("far", 600, 2500)}<input id="name" style="position:absolute;left:100px;top:400px;width:200px;height:30px">${log}`));
			response.writeHead(404);
			response.end();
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

	/** The view's width as the page has it: without its scroll bar. */
	const widthOf = async (sessions: BrowserSessions, sessionId: string) => Number((await sessions.act(THREAD, sessionId, [{ action: "evaluate", expression: "document.documentElement.clientWidth" }])).evaluated);
	const logOf = async (sessions: BrowserSessions, sessionId: string) => (await sessions.act(THREAD, sessionId, [{ action: "evaluate", expression: `document.getElementById("log").textContent` }])).evaluated ?? "";

	it("a screenshot of the view is the view, one pixel per CSS pixel, and says its size", async () => {
		const sessions = new BrowserSessions(() => bridge);
		const page = await sessions.open(THREAD, { url: site("/targets") });
		const shot = await sessions.screenshot(THREAD, page.sessionId, { view: true });
		// The view is what the page shows: 1280x800, less the scroll bar of a page longer than that.
		const width = await widthOf(sessions, page.sessionId);
		expect(width).toBeGreaterThan(1_250);
		expect(shot.view).toEqual({ width, height: 800, scale: 1 });
		expect(imageSize(shot.png)).toEqual({ width, height: 800 });
		// The whole page is still the default.
		const whole = await sessions.screenshot(THREAD, page.sessionId);
		expect(whole.view).toBeUndefined();
		expect(imageSize(whole.png)?.height).toBeGreaterThan(4_000);
	});

	it("a click at a point hits a 20-pixel target, and one just beside it misses", async () => {
		const sessions = new BrowserSessions(() => bridge);
		const page = await sessions.open(THREAD, { url: site("/targets") });
		await sessions.screenshot(THREAD, page.sessionId, { view: true });
		await sessions.act(THREAD, page.sessionId, [{ action: "click_at", x: 310, y: 210 }]);
		expect(await logOf(sessions, page.sessionId)).toContain("click near 0");
		await sessions.act(THREAD, page.sessionId, [{ action: "click_at", x: 325, y: 210 }]);
		const log = await logOf(sessions, page.sessionId);
		expect(log.match(/click near/gu)?.length).toBe(1);
		expect(log).toContain("down 325,210");
	});

	it("after the view was scrolled, a point is still a point of the view", async () => {
		const sessions = new BrowserSessions(() => bridge);
		const page = await sessions.open(THREAD, { url: site("/targets") });
		await sessions.act(THREAD, page.sessionId, [{ action: "wheel", x: 640, y: 400, deltaY: 2_200 }]);
		await sessions.screenshot(THREAD, page.sessionId, { view: true });
		const scrolled = Number((await sessions.act(THREAD, page.sessionId, [{ action: "evaluate", expression: "scrollY" }])).evaluated);
		expect(scrolled).toBeGreaterThan(1_800);
		// The far target is 2,500 pixels down the page: in the view, that is 2,500 less what was scrolled.
		await sessions.act(THREAD, page.sessionId, [{ action: "click_at", x: 610, y: 2_510 - scrolled }]);
		expect(await logOf(sessions, page.sessionId)).toContain("click far 0");
	});

	it("a double click, a right click and a middle click are what the page receives", async () => {
		const sessions = new BrowserSessions(() => bridge);
		const page = await sessions.open(THREAD, { url: site("/targets") });
		await sessions.act(THREAD, page.sessionId, [
			{ action: "click_at", x: 310, y: 210, clicks: 2 },
			{ action: "click_at", x: 310, y: 210, button: "right" },
			{ action: "click_at", x: 310, y: 210, button: "middle" },
		]);
		const log = await logOf(sessions, page.sessionId);
		expect(log).toContain("dblclick near 0");
		expect(log).toContain("contextmenu near 2");
		expect(log).toContain("auxclick near 1");
	});

	it("a drag presses at one point and lets go at the other; a move goes there without a button", async () => {
		const sessions = new BrowserSessions(() => bridge);
		const page = await sessions.open(THREAD, { url: site("/targets") });
		await sessions.act(THREAD, page.sessionId, [
			{ action: "move_to", x: 50, y: 60 },
			{ action: "drag", x: 100, y: 100, toX: 400, toY: 300 },
		]);
		const log = await logOf(sessions, page.sessionId);
		expect(log).toContain("down 100,100\nup 400,300");
		expect(log).not.toContain("50,60");
	});

	it("types into the field a click at its point focused", async () => {
		const sessions = new BrowserSessions(() => bridge);
		const page = await sessions.open(THREAD, { url: site("/targets") });
		const typed = await sessions.act(THREAD, page.sessionId, [
			{ action: "click_at", x: 150, y: 415 },
			{ action: "type", text: "Grüße, Max" },
			{ action: "evaluate", expression: `document.getElementById("name").value` },
		]);
		expect(typed.evaluated).toBe("Grüße, Max");
	});

	it("a point outside the view is refused with the view's size, and nothing is clicked", async () => {
		const sessions = new BrowserSessions(() => bridge);
		const page = await sessions.open(THREAD, { url: site("/targets") });
		const width = await widthOf(sessions, page.sessionId);
		await expect(sessions.act(THREAD, page.sessionId, [{ action: "click_at", x: 610, y: 2_510 }])).rejects.toThrow(
			`action 1 (click_at) failed: ${browserPointOutside(610, 2_510, { width, height: 800 })}`,
		);
		await expect(sessions.act(THREAD, page.sessionId, [{ action: "drag", x: 10, y: 10, toX: 1_279, toY: 10 }])).rejects.toThrow("is outside the view");
		expect(await logOf(sessions, page.sessionId)).toBe("");
	});

	it("a view that changed size since its screenshot refuses a point until a new screenshot is taken", async () => {
		const sessions = new BrowserSessions(() => bridge);
		const page = await sessions.open(THREAD, { url: site("/targets") });
		const before = (await sessions.screenshot(THREAD, page.sessionId, { view: true })).view!;
		// The user makes the Browser panel narrower: the bridge sets the view's size again.
		await resize(opened.at(-1)!, 1000, 700);
		const width = await widthOf(sessions, page.sessionId);
		await expect(sessions.act(THREAD, page.sessionId, [{ action: "click_at", x: 310, y: 210 }])).rejects.toThrow(
			browserViewChanged(before, { width, height: 700 }),
		);
		expect(await logOf(sessions, page.sessionId)).toBe("");
		expect((await sessions.screenshot(THREAD, page.sessionId, { view: true })).view).toEqual({ width, height: 700, scale: 1 });
		await sessions.act(THREAD, page.sessionId, [{ action: "click_at", x: 310, y: 210 }]);
		expect(await logOf(sessions, page.sessionId)).toContain("click near 0");
	});

	it("a view larger than every model takes is drawn smaller, and the scale maps a point of the image back to the target", async () => {
		const sessions = new BrowserSessions(() => bridge);
		const page = await sessions.open(THREAD, { url: site("/targets") });
		await resize(opened.at(-1)!, 1920, 1080);
		const width = await widthOf(sessions, page.sessionId);
		const shot = await sessions.screenshot(THREAD, page.sessionId, { view: true });
		const drawn = imageSize(shot.png)!;
		expect(drawn).toEqual(fitForModels(width, 1080));
		expect(drawn.width).toBeLessThan(1_500);
		expect(shot.view).toEqual({ width, height: 1080, scale: Math.round((drawn.width / width) * 1000) / 1000 });
		// The target's middle where the image shows it, divided by the scale as the note says.
		const scale = shot.view!.scale;
		const seen = { x: Math.round(310 * scale), y: Math.round(210 * scale) };
		expect(seen.x).toBeLessThan(300);
		await sessions.act(THREAD, page.sessionId, [{ action: "click_at", x: seen.x / scale, y: seen.y / scale }]);
		expect(await logOf(sessions, page.sessionId)).toContain("click near 0");
	});
});
