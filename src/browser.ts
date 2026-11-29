import type { JsonValue } from "@earendil-works/chord/json";
import { defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Browser, Page } from "playwright-core";
import { assertFetchableUrl } from "./web.ts";
import { pageNotes, readPage, watchPage, type PageActivity, type PageRead } from "./browser-page.ts";
import {
	BROWSER_ACT_TOOL_DESCRIPTION,
	BROWSER_CLOSE_TOOL_DESCRIPTION,
	BROWSER_CLOSED_NOTE,
	BROWSER_GONE,
	BROWSER_MAX_PAGES,
	BROWSER_NOTES,
	BROWSER_OPEN_TOOL_DESCRIPTION,
	BROWSER_SCREENSHOT_NOTE,
	BROWSER_SCREENSHOT_TOOL_DESCRIPTION,
	BROWSER_SNAPSHOT_TOOL_DESCRIPTION,
	browserAlreadyClosedNote,
	browserCallTimedOut,
	browserLoadFailed,
	browserNoSuchPage,
	browserPageGone,
	browserSnapshotPrompt,
	browserTooManyPages,
	browserTruncationNote,
	type BrowserPageName,
} from "./prompts.ts";
import { arr, bool, int, opt, str, union } from "@earendil-works/pi-schema";
import { literal, object } from "./schema.ts";
import { settingList } from "./env.ts";

/**
 * An interactive browser for the workspace agent: the agent's pages are tabs of T3's preview browser (the Chromium the
 * harness's broker holds the one connection to, `browser-broker.ts`), the same pages the user sees in the Browser
 * panel. It is deliberately not the page reader: `web_fetch` is the cheap, stateless path for reading, and this is for
 * pages that need clicking, typing, JavaScript or a screenshot. Without the preview browser there is no browser: the
 * host does not offer these tools.
 *
 * This module holds a thread's pages and nothing else of the browser. What it promises the agent:
 * - A page is closed only by `browser_close`, by the user, by the bridge's sweep (a tab nobody views or uses), or with
 *   the browser. Opening a page closes no other, and a call that fails or runs out of time leaves its page open. There
 *   is no timer here: the bridge, which knows who is watching, owns a tab's lifetime.
 * - A call on a page that is gone says why it went and where it was.
 * - Calls on one page run one at a time; pages do not wait for each other.
 * - A read waits for the page's text to stop changing, and says what it saw of the page's state (`browser-page.ts`).
 */
// Browser-only allowlist for local dev servers (normally "workspace"). The page
// reader never sees this; web_fetch keeps rejecting all internal hosts.
const LOCAL_HOSTS = settingList(process.env, "BROWSER_LOCAL_HOSTS");

const NAVIGATION_TIMEOUT_MS = 45_000;
const ACTION_TIMEOUT_MS = 15_000;
// The bridge gives an agent's open 60 s and closes the tab itself when that runs out. This waits longer, so a tab is
// never given up here while the bridge is still opening it (it would stay in the panel with nobody holding it).
const SHARED_OPEN_TIMEOUT_MS = 70_000;
const OPEN_TIMEOUT_MS = 100_000;
const TOOL_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 10_000;
const MAX_MESSAGE_CHARS = 10_000;
const MAX_SNAPSHOT_CHARS = 20_000;
const MAX_CONSOLE_LINES = 30;
const MAX_SCREENSHOT_BYTES = 4_000_000;
const MAX_EVALUATE_CHARS = 20_000;
/** How long a bot wall's interstitial (Cloudflare's "Just a moment") gets to let the browser through by itself. */
const INTERSTITIAL_MS = 8_000;
/** How many pages that went away are remembered, so a call on one can say what happened to it. */
const REMEMBERED_GONE = 64;

export interface BrowserSnapshot {
	readonly sessionId: string;
	readonly url: string;
	readonly title: string;
	readonly text: string;
	readonly truncated: boolean;
	readonly console: readonly string[];
	/** The HTTP status the page was served with, when the browser says. */
	readonly status?: number;
	/** What to know about the page before trusting the text: the harness's words, never the page's. */
	readonly notes: readonly string[];
	/** Results of evaluate actions from this call, if any. */
	readonly evaluated?: string;
}

interface BrowserSession {
	readonly id: string;
	readonly conversationId: ConversationId;
	readonly page: Page;
	readonly closeShared: () => Promise<void>;
	readonly touchShared: () => void;
	readonly logs: string[];
	/** The calls on this page, one after another. */
	queue: Promise<void>;
	/** The page's requests since it was taken: what a read waits for. */
	readonly activity: PageActivity;
	/** Where the page was when it was last read. */
	url: string;
	crashed: boolean;
	closed: boolean;
}

/** A page that is gone: why, when this module closed it; otherwise its browser, which tells a lost browser from a closed tab. */
interface GonePage {
	readonly conversationId: ConversationId;
	readonly url: string;
	readonly why: string | undefined;
	readonly browser: Browser | undefined;
}

/** A page owned elsewhere (T3's preview browser) and a way to close it. */
export interface SharedBrowserPage {
	readonly id: string;
	readonly page: Page;
	touch(): void;
	close(): Promise<void>;
}

/** Resolve a conversation's URL to a page of the user's T3 preview, or undefined when the conversation has no thread. */
export type SharedBrowserProvider = (conversationId: ConversationId, url: string) => Promise<SharedBrowserPage | undefined>;

export interface BrowserSessionsOptions {
	/** How a page is read (tests). */
	readonly read?: typeof readPage;
	readonly maxPages?: number;
	readonly toolTimeoutMs?: number;
	readonly sharedOpenTimeoutMs?: number;
	readonly openTimeoutMs?: number;
	readonly interstitialMs?: number;
}

function browserUrl(value: string): string {
	return assertFetchableUrl(value, { allowHosts: LOCAL_HOSTS });
}

/** One of this module's own limits ran out: not a page's navigation and not an action's wait, which are the page's answers. */
class CallTimeout extends Error {
	readonly ms: number;
	constructor(what: string, ms: number) {
		super(`${what} timed out after ${String(ms)} ms`);
		this.name = "TimeoutError";
		this.ms = ms;
	}
}

/** A dead browser target can leave a Playwright promise pending forever; bound every public tool call. */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new CallTimeout(what, ms)), ms);
		timer.unref();
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function clip(value: string, max: number): { text: string; truncated: boolean } {
	return value.length > max ? { text: `${value.slice(0, max)}\n\n${browserTruncationNote(max, value.length)}`, truncated: true } : { text: value, truncated: false };
}

/** Keep browser logs bounded; a page can emit thousands of console lines. */
function recordLog(session: BrowserSession, line: string): void {
	session.logs.push(line.slice(0, 500));
	if (session.logs.length > MAX_CONSOLE_LINES) session.logs.splice(0, session.logs.length - MAX_CONSOLE_LINES);
}

/** Where a page is, for a message; a page object that no longer answers has no address. */
function addressOf(page: Page): string {
	try {
		return page.url();
	} catch {
		return "";
	}
}

function browserOf(page: Page): Browser | undefined {
	try {
		return page.context().browser() ?? undefined;
	} catch {
		return undefined;
	}
}

/** A navigation that brought no page: the tab is still blank, or shows the browser's own error page. */
function notLoaded(url: string): boolean {
	return url === "" || url === "about:blank" || url.startsWith("chrome-error://");
}

/**
 * A thread's pages: T3 preview tabs, in the browser the harness's broker holds the one connection to
 * (`browser-broker.ts`). Browserless's timeout is the unavoidable backstop if this process dies.
 */
export class BrowserSessions {
	private readonly sessions = new Map<string, BrowserSession>();
	/** Opens in flight, by conversation: they count toward its limit before their pages exist. */
	private readonly opening = new Map<ConversationId, number>();
	private readonly gone = new Map<string, GonePage>();
	private shared: () => SharedBrowserProvider | undefined;
	private readonly reader: typeof readPage;
	private readonly maxPages: number;
	private readonly toolTimeoutMs: number;
	private readonly sharedOpenTimeoutMs: number;
	private readonly openTimeoutMs: number;
	private readonly interstitialMs: number;

	/** `shared`: T3's preview browser, read at each open (it exists once the bridge is attached). */
	constructor(shared: () => SharedBrowserProvider | undefined = () => undefined, options: BrowserSessionsOptions = {}) {
		this.shared = shared;
		this.reader = options.read ?? readPage;
		this.maxPages = options.maxPages ?? BROWSER_MAX_PAGES;
		this.toolTimeoutMs = options.toolTimeoutMs ?? TOOL_TIMEOUT_MS;
		this.sharedOpenTimeoutMs = options.sharedOpenTimeoutMs ?? SHARED_OPEN_TIMEOUT_MS;
		this.openTimeoutMs = options.openTimeoutMs ?? OPEN_TIMEOUT_MS;
		this.interstitialMs = options.interstitialMs ?? INTERSTITIAL_MS;
	}

	/** Use this provider from now on (tests). */
	useShared(provider: SharedBrowserProvider | undefined): void {
		this.shared = () => provider;
	}

	/** Open one more page for the conversation. No other page is touched, whatever happens to this one. */
	async open(
		conversationId: ConversationId,
		options: { url: string; waitMs?: number; maxChars?: number },
	): Promise<BrowserSnapshot> {
		// Before anything is opened: an address the browser may not load costs nothing.
		const url = browserUrl(options.url);
		const open = this.pagesOf(conversationId);
		const opening = this.opening.get(conversationId) ?? 0;
		if (open.length + opening >= this.maxPages) throw new Error(browserTooManyPages(this.maxPages, open.map(nameOf)));
		this.opening.set(conversationId, opening + 1);
		const work = this.#open(conversationId, url, options);
		try {
			return await withTimeout(work, this.openTimeoutMs, "browser_open");
		} catch (error) {
			// A page that still arrives after this call gave up is nobody's: close it, do not leave it in the panel.
			if (error instanceof CallTimeout) void work.then((late) => this.#closeLate(late.sessionId), () => undefined);
			throw error;
		} finally {
			const left = (this.opening.get(conversationId) ?? 1) - 1;
			if (left <= 0) this.opening.delete(conversationId);
			else this.opening.set(conversationId, left);
		}
	}

	async #open(conversationId: ConversationId, url: string, options: { waitMs?: number; maxChars?: number }): Promise<BrowserSnapshot> {
		// The page is T3's preview tab, the one the user sees; there is no other browser, so a failure here is the answer.
		const provider = this.shared();
		if (provider === undefined) throw new Error("The browser is not ready: T3's preview browser has not attached yet.");
		const pending = provider(conversationId, url);
		let shared: SharedBrowserPage | undefined;
		try {
			shared = await withTimeout(pending, this.sharedOpenTimeoutMs, "T3 preview browser open");
		} catch (error) {
			if (error instanceof CallTimeout) void pending.then((late) => late?.close(), () => undefined).catch(() => undefined);
			throw error;
		}
		if (shared === undefined) throw new Error("This conversation is not a T3 thread, so it has no browser panel to open a page in.");
		const session = this.adopt(conversationId, shared);
		try {
			if (options.waitMs !== undefined && options.waitMs > 0) await session.page.waitForTimeout(Math.min(options.waitMs, 10_000));
			const limit = snapshotLimit(options.maxChars);
			// A tab that is still blank brought nothing: there is nothing to wait for.
			const read = notLoaded(addressOf(session.page)) ? await this.reader(session.page, limit, { settleMs: 0 }) : await this.arrive(session, limit);
			// The bridge reports a failed first load to the panel, not to us: the tab it hands over is blank, or shows
			// the browser's error page. That is a failed open, and the tab is of no use to anyone.
			if (notLoaded(read.url)) throw new Error(browserLoadFailed(url, read.text));
			return this.snapshotOf(session, read, limit, true);
		} catch (error) {
			await this.closeSession(session, BROWSER_GONE.openFailed);
			throw error;
		}
	}

	async #closeLate(sessionId: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (session !== undefined) await this.closeSession(session, BROWSER_GONE.openFailed);
	}

	/** Take a page the bridge opened: watch what happens to it, and keep it until it closes. */
	private adopt(conversationId: ConversationId, shared: SharedBrowserPage): BrowserSession {
		const page = shared.page;
		const session: BrowserSession = {
			id: shared.id,
			conversationId,
			page,
			closeShared: () => shared.close(),
			touchShared: () => shared.touch(),
			logs: [],
			queue: Promise.resolve(),
			activity: watchPage(page),
			url: addressOf(page),
			crashed: false,
			closed: false,
		};
		page.setDefaultTimeout(ACTION_TIMEOUT_MS);
		page.on("console", (message) => {
			if (message.type() === "error" || message.type() === "warning") recordLog(session, `${message.type()}: ${message.text()}`);
		});
		page.on("pageerror", (error) => recordLog(session, `pageerror: ${error.message}`));
		page.on("dialog", (dialog) => {
			recordLog(session, `dialog (${dialog.type()}): ${dialog.message()}`);
			void dialog.dismiss().catch(() => undefined);
		});
		page.on("crash", () => {
			session.crashed = true;
		});
		// Closed by someone else: the user, the bridge's sweep, or the browser going away.
		page.on("close", () => this.forget(session, session.crashed ? BROWSER_GONE.crashed : undefined));
		this.sessions.set(session.id, session);
		return session;
	}

	async act(
		conversationId: ConversationId,
		sessionId: string,
		actions: readonly BrowserAction[],
		maxChars?: number,
	): Promise<BrowserSnapshot> {
		return this.use(conversationId, sessionId, "browser_act", async (session) => {
			const evaluated: string[] = [];
			for (const [index, action] of actions.entries()) {
				try {
					const value = await this.perform(session, action);
					if (action.action === "evaluate") evaluated.push(clip(evaluateResult(value), MAX_EVALUATE_CHARS).text);
				} catch (error) {
					// An action's own timeout is a normal page result, and the page stays as it is.
					throw new Error(`action ${index + 1} (${action.action}) failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			const limit = snapshotLimit(maxChars);
			// Where the actions went to another address, the page may first show a bot wall's interstitial.
			const went = actions.some((action) => action.action === "goto" || action.action === "back" || action.action === "forward" || action.action === "reload");
			const snapshot = this.snapshotOf(session, went ? await this.arrive(session, limit) : await this.reader(session.page, limit, { activity: session.activity }), limit, false);
			return evaluated.length === 0 ? snapshot : { ...snapshot, evaluated: clip(evaluated.join("\n\n"), MAX_EVALUATE_CHARS).text };
		});
	}

	async read(conversationId: ConversationId, sessionId: string, maxChars?: number): Promise<BrowserSnapshot> {
		return this.use(conversationId, sessionId, "browser_snapshot", (session) => this.snapshot(session, maxChars));
	}

	async screenshot(conversationId: ConversationId, sessionId: string): Promise<Buffer> {
		return this.use(conversationId, sessionId, "browser_screenshot", (session) => session.page.screenshot({ type: "png", fullPage: true }));
	}

	/** Close a page. Returns why it was gone already, when it was. */
	async close(conversationId: ConversationId, sessionId: string): Promise<string | undefined> {
		const session = this.sessions.get(sessionId);
		if (session !== undefined && session.conversationId === conversationId) {
			// Not in the page's queue: a page stuck in a call must still close.
			await this.closeSession(session, BROWSER_GONE.closed);
			return undefined;
		}
		const gone = this.gone.get(sessionId);
		if (gone === undefined || gone.conversationId !== conversationId) throw new Error(this.missing(conversationId, sessionId));
		return whyGone(gone);
	}

	/** The conversation's open pages, in the order they were opened. */
	private pagesOf(conversationId: ConversationId): BrowserSession[] {
		return [...this.sessions.values()].filter((session) => session.conversationId === conversationId);
	}

	/** What to say about a page that is not there: what happened to it if it was this conversation's, or what is open. */
	private missing(conversationId: ConversationId, sessionId: string): string {
		const gone = this.gone.get(sessionId);
		if (gone !== undefined && gone.conversationId === conversationId) return browserPageGone(sessionId, whyGone(gone), gone.url);
		return browserNoSuchPage(sessionId, this.pagesOf(conversationId).map(nameOf));
	}

	/**
	 * Run one call on a page: after the calls made on it before, within the tool's time. The page outlives the call
	 * whatever its end: only its own close ends it.
	 */
	private async use<T>(conversationId: ConversationId, sessionId: string, what: string, work: (session: BrowserSession) => Promise<T>): Promise<T> {
		const session = this.sessions.get(sessionId);
		if (session === undefined || session.conversationId !== conversationId) throw new Error(this.missing(conversationId, sessionId));
		const turn = session.queue.then(() => {
			// It may have closed while this call waited its turn.
			if (session.closed) throw new Error(this.missing(conversationId, sessionId));
			session.touchShared();
			return withTimeout(work(session), this.toolTimeoutMs, what);
		});
		session.queue = turn.then(
			() => undefined,
			() => undefined,
		);
		try {
			return await turn;
		} catch (error) {
			// Closed under the call (the user closed the tab, the browser went away): say that, not what Playwright says.
			if (session.closed) throw new Error(this.missing(conversationId, sessionId));
			if (error instanceof CallTimeout) throw new Error(browserCallTimedOut(what, error.ms));
			throw error;
		}
	}

	/**
	 * Read a page that has just gone to an address. A bot wall's interstitial may let the browser through by itself in a
	 * few seconds: it gets them, a look a second, and the page behind it is what is read. Nothing is clicked or solved;
	 * one that stays is reported as what it is.
	 */
	private async arrive(session: BrowserSession, limit: number): Promise<PageRead> {
		const deadline = Date.now() + this.interstitialMs;
		let read = await this.reader(session.page, limit, { activity: session.activity });
		while (read.challenge?.kind === "interstitial" && Date.now() < deadline && !session.closed) {
			await new Promise((resolve) => setTimeout(resolve, 1_000));
			read = await this.reader(session.page, limit, { activity: session.activity, settleMs: 1_500 });
		}
		return read;
	}

	private async snapshot(session: BrowserSession, maxChars?: number): Promise<BrowserSnapshot> {
		const limit = snapshotLimit(maxChars);
		return this.snapshotOf(session, await this.reader(session.page, limit, { activity: session.activity }), limit, false);
	}

	private snapshotOf(session: BrowserSession, read: PageRead, limit: number, opened: boolean): BrowserSnapshot {
		session.url = read.url;
		// A new page's result names the thread's other pages: what is open is never a guess.
		const others = opened ? this.pagesOf(session.conversationId).filter((other) => other !== session) : [];
		return {
			sessionId: session.id,
			url: read.url,
			title: read.title,
			text: read.chars > limit ? `${read.text}\n\n${browserTruncationNote(limit, read.chars)}` : read.text,
			truncated: read.chars > limit,
			console: session.logs.slice(-MAX_CONSOLE_LINES),
			...(read.status > 0 ? { status: read.status } : {}),
			notes: [...pageNotes(read), ...(others.length === 0 ? [] : [BROWSER_NOTES.others(others.map(nameOf))])],
		};
	}

	private async closeSession(session: BrowserSession, why: string): Promise<void> {
		if (session.closed) return;
		this.forget(session, why);
		await withTimeout(session.closeShared(), CLOSE_TIMEOUT_MS, "T3 preview tab close").catch(() => undefined);
	}

	/** The page is gone: remember where it was and why, for the call that still names it. */
	private forget(session: BrowserSession, why: string | undefined): void {
		if (session.closed) return;
		session.closed = true;
		this.sessions.delete(session.id);
		const url = addressOf(session.page);
		this.gone.set(session.id, { conversationId: session.conversationId, url: notLoaded(url) ? session.url : url, why, browser: why === undefined ? browserOf(session.page) : undefined });
		for (const oldest of this.gone.keys()) {
			if (this.gone.size <= REMEMBERED_GONE) break;
			this.gone.delete(oldest);
		}
	}

	private async perform(session: BrowserSession, action: BrowserAction): Promise<unknown> {
		const page = session.page;
		switch (action.action) {
			case "goto":
				await page.goto(browserUrl(action.url), { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
				return;
			case "click":
				await page.click(action.selector, { timeout: action.timeoutMs ?? ACTION_TIMEOUT_MS });
				return;
			case "fill":
				await page.fill(action.selector, action.text, { timeout: action.timeoutMs ?? ACTION_TIMEOUT_MS });
				return;
			case "press":
				await page.press(action.selector ?? "body", action.key, { timeout: action.timeoutMs ?? ACTION_TIMEOUT_MS });
				return;
			case "select":
				await page.selectOption(action.selector, action.value, { timeout: action.timeoutMs ?? ACTION_TIMEOUT_MS });
				return;
			case "wait_for":
				await page.waitForSelector(action.selector, { timeout: action.timeoutMs ?? ACTION_TIMEOUT_MS });
				return;
			case "wait":
				await page.waitForTimeout(Math.min(action.ms, 10_000));
				return;
			case "evaluate": {
				if (action.expression.length > MAX_MESSAGE_CHARS) throw new Error("expression is too long");
				const value = await page.evaluate(action.expression);
				recordLog(session, `evaluate: ${JSON.stringify(value).slice(0, 500)}`);
				return value;
			}
			case "back":
				await page.goBack({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
				return;
			case "forward":
				await page.goForward({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
				return;
			case "reload":
				await page.reload({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
				return;
		}
	}
}

function snapshotLimit(maxChars: number = MAX_SNAPSHOT_CHARS): number {
	return Math.max(1, Math.min(maxChars, 100_000));
}

/** A page as a note or an error names it: its id and its host. A host carries no text of the page's choosing. */
function nameOf(session: BrowserSession): BrowserPageName {
	let host = "";
	try {
		host = new URL(addressOf(session.page) || session.url).host;
	} catch {
		// A blank page has no host.
	}
	return { sessionId: session.id, host: host === "" ? "a blank page" : host };
}

/** Why a page went: what this module did, or, for a page closed elsewhere, its browser gone or only its tab. */
function whyGone(gone: GonePage): string {
	if (gone.why !== undefined) return gone.why;
	return gone.browser?.isConnected() === false ? BROWSER_GONE.browser : BROWSER_GONE.tab;
}

type BrowserAction =
	| { action: "goto"; url: string }
	| { action: "click"; selector: string; timeoutMs?: number }
	| { action: "fill"; selector: string; text: string; timeoutMs?: number }
	| { action: "press"; key: string; selector?: string; timeoutMs?: number }
	| { action: "select"; selector: string; value: string; timeoutMs?: number }
	| { action: "wait_for"; selector: string; timeoutMs?: number }
	| { action: "wait"; ms: number }
	| { action: "evaluate"; expression: string }
	| { action: "back" | "forward" | "reload" };

const ActionSchema = union([
	object({ action: literal("goto"), url: str({ minLength: 1, maxLength: 4_000 }) }),
	object({ action: literal("click"), selector: str({ minLength: 1, maxLength: 2_000 }), timeoutMs: opt(int({ minimum: 1, maximum: 60_000 })) }),
	object({ action: literal("fill"), selector: str({ minLength: 1, maxLength: 2_000 }), text: str({ maxLength: MAX_MESSAGE_CHARS }), timeoutMs: opt(int({ minimum: 1, maximum: 60_000 })) }),
	object({ action: literal("press"), key: str({ minLength: 1, maxLength: 100 }), selector: opt(str({ minLength: 1, maxLength: 2_000 })), timeoutMs: opt(int({ minimum: 1, maximum: 60_000 })) }),
	object({ action: literal("select"), selector: str({ minLength: 1, maxLength: 2_000 }), value: str({ maxLength: 2_000 }), timeoutMs: opt(int({ minimum: 1, maximum: 60_000 })) }),
	object({ action: literal("wait_for"), selector: str({ minLength: 1, maxLength: 2_000 }), timeoutMs: opt(int({ minimum: 1, maximum: 60_000 })) }),
	object({ action: literal("wait"), ms: int({ minimum: 0, maximum: 10_000 }) }),
	object({ action: literal("evaluate"), expression: str({ minLength: 1, maxLength: MAX_MESSAGE_CHARS }) }),
	object({ action: union([literal("back"), literal("forward"), literal("reload")]) }),
]);

const SnapshotSchema = object({
	sessionId: str(),
	url: str(),
	title: str(),
	status: opt(int()),
	notes: arr(str()),
	text: str(),
	truncated: bool(),
	console: arr(str()),
	evaluated: opt(str()),
});

const ScreenshotSchema = object({
	type: literal("image"),
	data: str({ minLength: 1 }),
	mimeType: literal("image/png"),
	bytes: int({ minimum: 1 }),
});

/** Turn an evaluate result into bounded text the model can read. */
function evaluateResult(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

function snapshotStructured(snapshot: BrowserSnapshot): JsonValue {
	// The notes before the text: a script that prints the whole result shows them first.
	return {
		sessionId: snapshot.sessionId,
		url: snapshot.url,
		title: snapshot.title,
		...(snapshot.status === undefined ? {} : { status: snapshot.status }),
		notes: [...snapshot.notes],
		text: snapshot.text,
		truncated: snapshot.truncated,
		console: [...snapshot.console],
		...(snapshot.evaluated === undefined ? {} : { evaluated: snapshot.evaluated }),
	} as unknown as JsonValue;
}

/** The browser tools, over T3's preview browser as `late` names it once the bridge is attached. */
export function browserTools(late: { readonly previewBrowser?: SharedBrowserProvider } = {}): ToolRegistration[] {
	const sessions = new BrowserSessions(() => late.previewBrowser);
	return [
		defineTool({
			name: "browser_open",
			description: BROWSER_OPEN_TOOL_DESCRIPTION,
			parameters: object({
				url: str({ minLength: 1, maxLength: 4_000 }),
				wait_ms: opt(int({ minimum: 0, maximum: 10_000 })),
				max_chars: opt(int({ minimum: 1, maximum: 100_000 })),
			}),
			structuredOutputSchema: SnapshotSchema,
			callers: ["tools"],
			async execute(args, api) {
				const snapshot = await sessions.open(api.conversationId, {
					url: args.url,
					...(args.wait_ms === undefined ? {} : { waitMs: args.wait_ms }),
					...(args.max_chars === undefined ? {} : { maxChars: args.max_chars }),
				});
				return { output: [{ type: "text", text: browserSnapshotPrompt(snapshot) }], structuredOutput: snapshotStructured(snapshot), details: { sessionId: snapshot.sessionId } };
			},
		}),
		defineTool({
			name: "browser_act",
			description: BROWSER_ACT_TOOL_DESCRIPTION,
			parameters: object({
				session_id: str({ minLength: 1, maxLength: 100 }),
				actions: arr(ActionSchema, { minItems: 1, maxItems: 20 }),
				max_chars: opt(int({ minimum: 1, maximum: 100_000 })),
			}),
			structuredOutputSchema: SnapshotSchema,
			callers: ["tools"],
			async execute(args, api) {
				const snapshot = await sessions.act(api.conversationId, args.session_id, args.actions as BrowserAction[], args.max_chars);
				return { output: [{ type: "text", text: browserSnapshotPrompt(snapshot) }], structuredOutput: snapshotStructured(snapshot), details: { sessionId: snapshot.sessionId } };
			},
		}),
		defineTool({
			name: "browser_snapshot",
			description: BROWSER_SNAPSHOT_TOOL_DESCRIPTION,
			parameters: object({
				session_id: str({ minLength: 1, maxLength: 100 }),
				max_chars: opt(int({ minimum: 1, maximum: 100_000 })),
			}),
			structuredOutputSchema: SnapshotSchema,
			callers: ["tools"],
			async execute(args, api) {
				const snapshot = await sessions.read(api.conversationId, args.session_id, args.max_chars);
				return { output: [{ type: "text", text: browserSnapshotPrompt(snapshot) }], structuredOutput: snapshotStructured(snapshot), details: { sessionId: snapshot.sessionId } };
			},
		}),
		defineTool({
			name: "browser_screenshot",
			description: BROWSER_SCREENSHOT_TOOL_DESCRIPTION,
			parameters: object({ session_id: str({ minLength: 1, maxLength: 100 }) }),
			structuredOutputSchema: ScreenshotSchema,
			outputLimits: { maxBytes: 4_500_000 },
			callers: ["tools"],
			async execute(args, api) {
				const png = await sessions.screenshot(api.conversationId, args.session_id);
				if (png.length > MAX_SCREENSHOT_BYTES) throw new Error(`screenshot is too large (${png.length} bytes); the page is too tall`);
				const data = png.toString("base64");
				return {
					output: [{ type: "text", text: BROWSER_SCREENSHOT_NOTE }],
					structuredOutput: { type: "image", data, mimeType: "image/png", bytes: png.length },
					details: { sessionId: args.session_id, bytes: png.length },
				};
			},
		}),
		defineTool({
			name: "browser_close",
			description: BROWSER_CLOSE_TOOL_DESCRIPTION,
			parameters: object({ session_id: str({ minLength: 1, maxLength: 100 }) }),
			structuredOutputSchema: object({ closed: bool() }),
			callers: ["tools"],
			async execute(args, api) {
				const already = await sessions.close(api.conversationId, args.session_id);
				return { output: [{ type: "text", text: already === undefined ? BROWSER_CLOSED_NOTE : browserAlreadyClosedNote(already) }], structuredOutput: { closed: true } };
			},
		}),
	];
}