// What browser_act and browser_screenshot do beyond selectors (src/browser.ts): the pointer at a point of the view, as
// the view's screenshot shows it, typing into what has focus, and files from the workspace given to a page
// (src/browser-files.ts). The size rule runs everywhere; the rest needs a Chromium (`CHROMIUM`, see
// fixtures/chromium.ts).
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BrowserSessions, type SharedBrowserProvider } from "../src/browser.ts";
import type { WorkspaceFiles } from "../src/browser-files.ts";
import { fitForModels, imageSize } from "../src/images.ts";
import { browserAttachTarget, browserAttachTooLarge, browserAttachTooMuch, browserNoFileChooser, browserPointOutside, browserViewChanged } from "../src/prompts.ts";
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
	/** The workspace: a folder of this machine, through the same environment interface the harness's workspace has. */
	let home: string;
	let workspace: WorkspaceFiles;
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
		home = await mkdtemp(join(tmpdir(), "claw-browser-act-"));
		workspace = { env: new NodeExecutionEnv({ cwd: home }), context: BACKGROUND_CONTEXT };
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
			// What the page got: each file's name, type, size and bytes, as its script reads them.
			const shown = `<pre id="log"></pre><script>
				const show = async (input) => { const lines = []; for (const file of input.files) { const bytes = new Uint8Array(await file.arrayBuffer()); let text = ""; for (const byte of bytes) text += String.fromCharCode(byte); lines.push(file.name + " " + file.type + " " + file.size + " " + btoa(text)); } document.getElementById("log").textContent += lines.join("\\n") + "\\n"; };
				for (const input of document.querySelectorAll("input[type=file]")) input.addEventListener("change", () => show(input));
			</script>`;
			if (request.url === "/upload") {
				return send(html("Upload", `<form><input type="file" id="file" multiple><label for="hidden" id="label">Pick</label><input type="file" id="hidden" style="display:none"><button type="button" id="choose" style="position:absolute;left:500px;top:100px;width:100px;height:40px" onclick="document.getElementById('hidden').click()">Choose</button><button type="button" id="nothing">Nothing</button></form>${shown}`));
			}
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
		if (home !== undefined) await rm(home, { recursive: true, force: true });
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

	describe("attaching files from the workspace", () => {
		/** Every byte value, so the page's copy is compared byte for byte. */
		const bytes = Buffer.from(Array.from({ length: 512 }, (_, index) => index % 256));
		const line = (name: string, type: string, content: Buffer) => `${name} ${type} ${String(content.length)} ${content.toString("base64")}`;

		beforeAll(async () => {
			await writeFile(join(home, "all-bytes.bin"), bytes);
			await writeFile(join(home, "notes.txt"), "Some notes\n");
		});

		it("to a file input a selector names: the page reads the same bytes, with the file's name and type", async () => {
			const sessions = new BrowserSessions(() => bridge);
			const page = await sessions.open(THREAD, { url: site("/upload") });
			// A relative path is in the workspace's working directory, as read's; an absolute one is anywhere in it.
			await sessions.act(THREAD, page.sessionId, [{ action: "attach", selector: "#file", files: ["all-bytes.bin", join(home, "notes.txt")] }], undefined, workspace);
			expect(await logOf(sessions, page.sessionId)).toBe(`${line("all-bytes.bin", "application/octet-stream", bytes)}\n${line("notes.txt", "text/plain", Buffer.from("Some notes\n"))}\n`);
		});

		it("to a hidden file input through its label", async () => {
			const sessions = new BrowserSessions(() => bridge);
			const page = await sessions.open(THREAD, { url: site("/upload") });
			await sessions.act(THREAD, page.sessionId, [{ action: "attach", selector: "#label", files: ["notes.txt"] }], undefined, workspace);
			expect(await logOf(sessions, page.sessionId)).toBe(`${line("notes.txt", "text/plain", Buffer.from("Some notes\n"))}\n`);
		});

		it("to the file chooser a click opens, by selector or at a point", async () => {
			const sessions = new BrowserSessions(() => bridge);
			const page = await sessions.open(THREAD, { url: site("/upload") });
			await sessions.act(THREAD, page.sessionId, [{ action: "attach", selector: "#choose", files: ["all-bytes.bin"] }], undefined, workspace);
			await sessions.act(THREAD, page.sessionId, [{ action: "attach", x: 550, y: 120, files: ["notes.txt"] }], undefined, workspace);
			expect(await logOf(sessions, page.sessionId)).toBe(`${line("all-bytes.bin", "application/octet-stream", bytes)}\n${line("notes.txt", "text/plain", Buffer.from("Some notes\n"))}\n`);
		});

		it("a click that opens no chooser says so, and attaches nothing", async () => {
			const sessions = new BrowserSessions(() => bridge);
			const page = await sessions.open(THREAD, { url: site("/upload") });
			await expect(sessions.act(THREAD, page.sessionId, [{ action: "attach", selector: "#nothing", files: ["notes.txt"], timeoutMs: 1_000 }], undefined, workspace)).rejects.toThrow(
				`action 1 (attach) failed: ${browserNoFileChooser(1_000)}`,
			);
			await expect(sessions.act(THREAD, page.sessionId, [{ action: "attach", files: ["notes.txt"] }], undefined, workspace)).rejects.toThrow(browserAttachTarget);
		});

		it("a file over the limit, files over it together, or a file that is not there, are refused before anything is clicked", async () => {
			await writeFile(join(home, "big.bin"), "");
			await truncate(join(home, "big.bin"), 21 * 1024 * 1024);
			await writeFile(join(home, "half.bin"), "");
			await truncate(join(home, "half.bin"), 13 * 1024 * 1024);
			const sessions = new BrowserSessions(() => bridge);
			const page = await sessions.open(THREAD, { url: site("/upload") });
			await expect(sessions.act(THREAD, page.sessionId, [{ action: "attach", selector: "#choose", files: ["big.bin"] }], undefined, workspace)).rejects.toThrow(
				browserAttachTooLarge("big.bin", 21 * 1024 * 1024, 20 * 1024 * 1024),
			);
			await expect(sessions.act(THREAD, page.sessionId, [{ action: "attach", selector: "#file", files: ["half.bin", "half.bin"] }], undefined, workspace)).rejects.toThrow(
				browserAttachTooMuch(26 * 1024 * 1024, 25 * 1024 * 1024),
			);
			await expect(sessions.act(THREAD, page.sessionId, [{ action: "attach", selector: "#file", files: ["missing.txt"] }], undefined, workspace)).rejects.toThrow("missing.txt: ");
			expect(await logOf(sessions, page.sessionId)).toBe("");
		});
	});
});
