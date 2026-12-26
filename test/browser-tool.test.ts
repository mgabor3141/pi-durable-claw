// What the browser tools promise the agent (src/browser.ts): opening a page closes no other, a call that fails or runs
// out of time leaves its page open, calls on one page keep their order, and a page that is gone says why and where it
// was. The pages here are stand-ins and the reading is a stub; test/browser-page.test.ts reads real pages.
import { describe, expect, it } from "vitest";
import type { Page } from "playwright-core";
import { BrowserSessions, browserTools, type BrowserSessionsOptions, type SharedBrowserPage, type SharedBrowserProvider } from "../src/browser.ts";
import type { PageRead } from "../src/browser-page.ts";
import { summaryOf } from "../src/codemode-catalog.ts";
import { BROWSER_NOTES, BROWSER_OPEN_TOOL_DESCRIPTION, browserSnapshotPrompt } from "../src/prompts.ts";

const THREAD = 1 as never;
const OTHER_THREAD = 2 as never;

interface FakeTab {
	readonly shared: SharedBrowserPage;
	readonly page: Page;
	/** What the stub reader returns as the page's text. */
	text: string;
	url: string;
	closes: number;
	/** The bridge was told the page is in use (`SharedBrowserPage.touch`). */
	touches: number;
	browserConnected: boolean;
	/** Waits the page was asked for, in milliseconds. */
	waits: number[];
	emit(event: string, ...args: unknown[]): void;
	/** How the next click behaves. */
	click: () => Promise<void>;
}

/** Stand-ins for the bridge's tabs: each open gives a new one, closing one fires its page's close event. */
function fakeBridge(): { provider: SharedBrowserProvider; tabs: FakeTab[]; opens: string[] } {
	const tabs: FakeTab[] = [];
	const opens: string[] = [];
	const provider: SharedBrowserProvider = async (_conversationId, url) => {
		opens.push(url);
		const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
		const tab: FakeTab = {
			text: `text of ${url}`,
			url,
			closes: 0,
			touches: 0,
			browserConnected: true,
			waits: [],
			click: async () => undefined,
			emit: (event, ...args) => {
				for (const handler of handlers.get(event) ?? []) handler(...args);
			},
			page: undefined as never,
			shared: undefined as never,
		};
		const page = {
			setDefaultTimeout: () => undefined,
			on: (event: string, handler: (...args: unknown[]) => void) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			url: () => tab.url,
			context: () => ({ browser: () => ({ isConnected: () => tab.browserConnected }) }),
			waitForTimeout: async (ms: number) => {
				tab.waits.push(ms);
			},
			screenshot: async () => Buffer.from("png"),
			click: () => tab.click(),
			fill: async () => {
				throw new Error("fill timeout");
			},
		} as unknown as Page;
		const shared: SharedBrowserPage = {
			id: `tab${String(tabs.length + 1)}`,
			page,
			touch: () => {
				tab.touches += 1;
			},
			close: async () => {
				tab.closes += 1;
				tab.emit("close");
			},
		};
		Object.assign(tab, { page, shared });
		tabs.push(tab);
		return shared;
	};
	return { provider, tabs, opens };
}

function sessionsOn(bridge: ReturnType<typeof fakeBridge>, options: BrowserSessionsOptions = {}): { sessions: BrowserSessions; reads: string[] } {
	const reads: string[] = [];
	const read = async (page: Page): Promise<PageRead> => {
		const tab = bridge.tabs.find((each) => each.page === page)!;
		reads.push(tab.shared.id);
		// A page with enough on it to count as one (the notes about real pages' state are test/browser-page.test.ts's).
		const chars = tab.text === "" ? 0 : 90;
		return { url: tab.url, title: "Title", text: tab.text, chars, ready: "complete", status: 200, challenge: undefined, consent: undefined, state: "settled" };
	};
	const sessions = new BrowserSessions(() => bridge.provider, { read, ...options });
	return { sessions, reads };
}

describe("a thread's browser pages", () => {
	it("keeps the page after an ordinary action failure", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge);
		const opened = await sessions.open(THREAD, { url: "https://example.com", maxChars: 100 });
		expect(opened.sessionId).toBe("tab1");
		await expect(sessions.act(THREAD, "tab1", [{ action: "fill", selector: "#hidden", text: "x" }])).rejects.toThrow("action 1 (fill) failed: fill timeout");
		const after = await sessions.read(THREAD, "tab1", 100);
		expect(after.text).toBe("text of https://example.com/");
		expect(bridge.tabs[0]!.closes).toBe(0);
	});

	it("every call on a page counts as use, so the bridge's idle sweep (unviewed and unused for a while) leaves it", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge);
		await sessions.open(THREAD, { url: "https://example.com", maxChars: 100 });
		const before = bridge.tabs[0]!.touches;
		await sessions.read(THREAD, "tab1", 100);
		await sessions.act(THREAD, "tab1", [{ action: "click", selector: "#a" }]);
		await expect(sessions.act(THREAD, "tab1", [{ action: "fill", selector: "#hidden", text: "x" }])).rejects.toThrow();
		expect(bridge.tabs[0]!.touches - before).toBe(3);
	});

	it("fails loudly when there is no preview page to open, with no other browser to fall back to", async () => {
		const sessions = new BrowserSessions();
		const open = () => sessions.open(THREAD, { url: "https://example.com/" });
		await expect(open()).rejects.toThrow("T3's preview browser has not attached");
		sessions.useShared(async () => undefined);
		await expect(open()).rejects.toThrow("not a T3 thread");
		sessions.useShared(async () => {
			throw new Error("preview target is wedged");
		});
		await expect(open()).rejects.toThrow("preview target is wedged");
	});

	it("opening a page closes no other: both stay readable, and the new page's notes name the other", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge);
		const first = await sessions.open(THREAD, { url: "https://shop.example/login" });
		expect(first.notes).toEqual([]);
		const second = await sessions.open(THREAD, { url: "https://prices.example/search?q=pump" });
		expect(second.sessionId).not.toBe(first.sessionId);
		expect(second.notes).toEqual([BROWSER_NOTES.others([{ sessionId: "tab1", host: "shop.example" }])]);
		// Another thread's pages are not this thread's business.
		expect((await sessions.open(OTHER_THREAD, { url: "https://elsewhere.example/" })).notes).toEqual([]);

		expect(bridge.tabs.map((tab) => tab.closes)).toEqual([0, 0, 0]);
		expect((await sessions.read(THREAD, first.sessionId)).text).toBe("text of https://shop.example/login");
		expect((await sessions.read(THREAD, second.sessionId)).notes).toEqual([]);
		// A page is its own thread's only.
		await expect(sessions.read(OTHER_THREAD, first.sessionId)).rejects.toThrow("no browser page tab1 in this thread");
	});

	it("an address the browser may not open costs nothing: no tab is opened and none is closed", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge);
		await sessions.open(THREAD, { url: "https://example.com/" });
		await expect(sessions.open(THREAD, { url: "file:///etc/passwd" })).rejects.toThrow("only http and https");
		await expect(sessions.open(THREAD, { url: "http://harness:3775/" })).rejects.toThrow("refusing internal host");
		expect(bridge.opens).toEqual(["https://example.com/"]);
		expect(bridge.tabs[0]!.closes).toBe(0);
		expect((await sessions.read(THREAD, "tab1")).url).toBe("https://example.com/");
	});

	it("at the limit an open is refused and says what is open; nothing is closed, and opens under way count", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge, { maxPages: 3 });
		// Five at once: three get a tab, two are refused before the bridge is asked.
		const results = await Promise.allSettled([1, 2, 3, 4, 5].map((n) => sessions.open(THREAD, { url: `https://site${String(n)}.example/` })));
		expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "rejected", "rejected"]);
		expect(bridge.opens).toHaveLength(3);

		const refused = sessions.open(THREAD, { url: "https://one-more.example/" });
		await expect(refused).rejects.toThrow("This thread already has 3 browser pages open or opening, which is the limit. Nothing was closed. Open now: tab1 (site1.example), tab2 (site2.example), tab3 (site3.example).");
		expect(bridge.tabs.map((tab) => tab.closes)).toEqual([0, 0, 0]);
		// Another thread has its own limit.
		await sessions.open(OTHER_THREAD, { url: "https://elsewhere.example/" });

		expect(await sessions.close(THREAD, "tab2")).toBeUndefined();
		const next = await sessions.open(THREAD, { url: "https://one-more.example/" });
		expect(next.notes).toEqual([BROWSER_NOTES.others([{ sessionId: "tab1", host: "site1.example" }, { sessionId: "tab3", host: "site3.example" }])]);
	});

	it("a call that runs out of time leaves the page open, and says so", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge, { toolTimeoutMs: 40 });
		await sessions.open(THREAD, { url: "https://example.com/" });
		bridge.tabs[0]!.click = () => new Promise(() => undefined);
		await expect(sessions.act(THREAD, "tab1", [{ action: "click", selector: "#stuck" }])).rejects.toThrow(
			"browser_act timed out after 0 s. The page is still open, as it is",
		);
		expect(bridge.tabs[0]!.closes).toBe(0);
		expect((await sessions.read(THREAD, "tab1")).text).toBe("text of https://example.com/");
	});

	it("calls on one page run in the order they were made; another page does not wait for them", async () => {
		const bridge = fakeBridge();
		const { sessions, reads } = sessionsOn(bridge);
		await sessions.open(THREAD, { url: "https://a.example/" });
		await sessions.open(THREAD, { url: "https://b.example/" });
		reads.length = 0;
		const order: string[] = [];
		let release!: () => void;
		bridge.tabs[0]!.click = () =>
			new Promise<void>((resolve) => {
				release = () => {
					order.push("click done");
					resolve();
				};
			});
		const acting = sessions.act(THREAD, "tab1", [{ action: "click", selector: "#slow" }]).then(() => order.push("act"));
		const reading = sessions.read(THREAD, "tab1").then(() => order.push("read"));
		// The other page answers while the first is busy.
		await sessions.read(THREAD, "tab2");
		expect(reads).toEqual(["tab2"]);
		expect(order).toEqual([]);
		release();
		await Promise.all([acting, reading]);
		expect(order).toEqual(["click done", "act", "read"]);
		expect(reads).toEqual(["tab2", "tab1", "tab1"]);
	});

	it("a page closed elsewhere says why and where it was; closing it again is not an error", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge);
		await sessions.open(THREAD, { url: "https://shop.example/cart" });
		await sessions.open(THREAD, { url: "https://other.example/" });
		// The user closes the tab in the panel, or the bridge's sweep does.
		bridge.tabs[0]!.emit("close");
		await expect(sessions.read(THREAD, "tab1")).rejects.toThrow(
			'browser page tab1 is closed: its tab was closed, by the user in the Browser panel, or by the browser\'s idle sweep (a tab nobody viewed or used for a while). It was at "https://shop.example/cart". Open it again with browser_open; cookies and logins are still in the browser.',
		);
		expect(await sessions.close(THREAD, "tab1")).toContain("its tab was closed");
		// The other page is untouched.
		expect((await sessions.read(THREAD, "tab2")).url).toBe("https://other.example/");

		// The browser going away closes every page; the close event comes before the browser says it is gone.
		bridge.tabs[1]!.emit("close");
		bridge.tabs[1]!.browserConnected = false;
		await expect(sessions.act(THREAD, "tab2", [{ action: "wait", ms: 1 }])).rejects.toThrow(
			'is closed: the browser was restarted or lost its connection, which closes every page. It was at "https://other.example/". Open it again with browser_open; logins are kept if the browser keeps its profile on disk.',
		);

		await sessions.open(THREAD, { url: "https://third.example/" });
		expect(await sessions.close(THREAD, "tab3")).toBeUndefined();
		await expect(sessions.read(THREAD, "tab3")).rejects.toThrow("is closed: you closed it with browser_close");
		await sessions.open(THREAD, { url: "https://fourth.example/" });
		bridge.tabs[3]!.emit("crash");
		bridge.tabs[3]!.emit("close");
		await expect(sessions.read(THREAD, "tab4")).rejects.toThrow("is closed: the page crashed");
	});

	it("a page that closes under a call answers with what happened, not with the browser's error", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge);
		await sessions.open(THREAD, { url: "https://example.com/" });
		bridge.tabs[0]!.click = async () => {
			bridge.tabs[0]!.emit("close");
			throw new Error("Target page, context or browser has been closed");
		};
		await expect(sessions.act(THREAD, "tab1", [{ action: "click", selector: "a" }])).rejects.toThrow("browser page tab1 is closed: its tab was closed");
	});

	it("a page id nobody has says what is open", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge);
		await expect(sessions.read(THREAD, "nope")).rejects.toThrow(
			"no browser page nope in this thread (pages do not outlive a restart of the harness). This thread has no browser page open: call browser_open first.",
		);
		await sessions.open(THREAD, { url: "https://example.com/a" });
		await expect(sessions.close(THREAD, "nope")).rejects.toThrow("This thread's open pages: tab1 (example.com).");
	});

	it("a tab that brought no page is closed and reported; the thread's other pages are untouched", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge);
		await sessions.open(THREAD, { url: "https://example.com/" });
		// The bridge hands over the tab of a navigation that failed: it is still blank.
		const provider = bridge.provider;
		sessions.useShared(async (conversationId, url) => {
			const shared = await provider(conversationId, url);
			const tab = bridge.tabs.at(-1)!;
			tab.url = "about:blank";
			tab.text = "";
			return shared;
		});
		await expect(sessions.open(THREAD, { url: "https://gone.example/" })).rejects.toThrow(
			"could not load https://gone.example/: the browser got no page from it (no answer, or the address does not resolve). The new tab was closed",
		);
		expect(bridge.tabs.map((tab) => tab.closes)).toEqual([0, 1]);
		await expect(sessions.read(THREAD, "tab2")).rejects.toThrow("is closed: its browser_open failed");
		expect((await sessions.read(THREAD, "tab1")).url).toBe("https://example.com/");
	});

	it("a tab the bridge hands over after the open gave up is closed, not left in the panel", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge, { sharedOpenTimeoutMs: 30 });
		const provider = bridge.provider;
		sessions.useShared(async (conversationId, url) => {
			await new Promise((resolve) => setTimeout(resolve, 80));
			return provider(conversationId, url);
		});
		await expect(sessions.open(THREAD, { url: "https://slow.example/" })).rejects.toThrow("T3 preview browser open timed out after 30 ms");
		await expect.poll(() => bridge.tabs.map((tab) => tab.closes)).toEqual([1]);
		// Its place under the limit is free again.
		sessions.useShared(provider);
		await sessions.open(THREAD, { url: "https://fast.example/" });
	});
	it("defaults sessionId to the newest open page of the thread, and says browser_open first when there is none", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge);
		await expect(sessions.read(THREAD)).rejects.toThrow("This thread has no browser page open: call browser_open first.");
		await sessions.open(THREAD, { url: "https://a.example/" });
		await sessions.open(OTHER_THREAD, { url: "https://other.example/" });
		await sessions.open(THREAD, { url: "https://b.example/" });
		expect((await sessions.read(THREAD)).sessionId).toBe("tab3");
		expect((await sessions.act(THREAD, undefined, [{ action: "wait", ms: 1 }])).sessionId).toBe("tab3");
		expect((await sessions.screenshot(THREAD)).sessionId).toBe("tab3");
		expect(await sessions.close(THREAD)).toBeUndefined();
		expect(bridge.tabs[2]!.closes).toBe(1);
		expect((await sessions.read(THREAD)).sessionId).toBe("tab1");
	});

	it("passes waits through without a 10-second clamp", async () => {
		const bridge = fakeBridge();
		const { sessions } = sessionsOn(bridge);
		await sessions.open(THREAD, { url: "https://example.com/", waitMs: 60_000 });
		await sessions.act(THREAD, "tab1", [{ action: "wait", ms: 45_000 }]);
		expect(bridge.tabs[0]!.waits).toEqual([60_000, 45_000]);
	});
});

describe("browser tool schemas", () => {
	type JsonSchema = {
		properties?: Record<string, JsonSchema>;
		required?: string[];
		items?: JsonSchema;
		anyOf?: JsonSchema[];
		maximum?: number;
		const?: string;
	};
	it("uses camelCase parameters, makes sessionId optional, and keeps back, forward and reload as separate branches", () => {
		const tools = browserTools();
		const tool = (name: string) => tools.find((candidate) => candidate.name === name)!;
		const params = (name: string) => tool(name).parameters as unknown as JsonSchema;
		expect(Object.keys(params("browser_open").properties ?? {})).toEqual(expect.arrayContaining(["url", "waitMs", "maxChars"]));
		expect(params("browser_open").properties!.waitMs).not.toHaveProperty("maximum");
		const act = params("browser_act");
		expect(Object.keys(act.properties ?? {})).toEqual(expect.arrayContaining(["sessionId", "actions", "maxChars", "downloadsDir"]));
		expect(act.required ?? []).not.toContain("sessionId");
		const branches = act.properties!.actions.items!.anyOf!;
		expect(branches.length).toBeGreaterThan(0);
		expect(branches.every((branch) => typeof branch.properties?.action?.const === "string")).toBe(true);
		for (const action of ["back", "forward", "reload"]) expect(branches.some((branch) => branch.properties?.action?.const === action)).toBe(true);
		expect(branches.find((branch) => branch.properties?.action?.const === "wait")?.properties?.ms).not.toHaveProperty("maximum");
		for (const name of ["browser_snapshot", "browser_screenshot", "browser_close"]) {
			expect(params(name).properties).toHaveProperty("sessionId");
			expect(params(name).required ?? []).not.toContain("sessionId");
		}
		expect((tool("browser_screenshot").structuredOutputSchema as unknown as JsonSchema).properties).toHaveProperty("sessionId");
		for (const name of ["browser_open", "browser_act", "browser_snapshot", "browser_screenshot", "browser_close"]) {
			expect(Object.keys(params(name).properties ?? {}).some((key) => key.includes("_"))).toBe(false);
		}
	});
});


describe("what the model is told about the browser", () => {
	it("the catalog's one line says that a new tab does not replace the others", () => {
		expect(summaryOf(BROWSER_OPEN_TOOL_DESCRIPTION)).toBe(
			"Open a page in a new tab of the server browser shown in T3's Browser panel, beside the tabs already open, for clicking, typing, JavaScript, or a screenshot.",
		);
	});

	it("notes are the harness's words, above the page; each block has a header line", () => {
		const prompt = browserSnapshotPrompt({ url: "https://example.com/", text: "page text", notes: [BROWSER_NOTES.loading], console: [] });
		expect(prompt).toBe(`Note: ${BROWSER_NOTES.loading}\n\n=== https://example.com/ ===\npage text`);
		expect(browserSnapshotPrompt({ url: "https://example.com/", text: "page text", notes: [], console: [] })).toBe(
			"=== https://example.com/ ===\npage text",
		);
		expect(browserSnapshotPrompt({ url: "https://example.com/", text: "page text", notes: [], console: ["[log] a", "[error] b"], evaluated: '"value"' })).toBe(
			'=== https://example.com/ ===\npage text\n\n=== console ===\n[log] a\n[error] b\n\n=== evaluate ===\n"value"',
		);
	});
});
