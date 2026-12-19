import type { JsonValue } from "@earendil-works/chord/json";
import { defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Browser, CDPSession, Page } from "playwright-core";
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
	browserPointOutside,
	browserAttachTarget,
	browserNoFileChooser,
	browserNoWorkspace,
	browserDownloadsBefore,
	browserViewChanged,
	browserViewScreenshotNote,
	BROWSER_SCREENSHOT_TOOL_DESCRIPTION,
	BROWSER_SNAPSHOT_TOOL_DESCRIPTION,
	browserAlreadyClosedNote,
	browserCallTimedOut,
	browserLoadFailed,
	browserNoOpenPage,
	browserNoSuchPage,
	browserPageGone,
	browserSnapshotPrompt,
	browserTooManyPages,
	browserTruncationNote,
	type BrowserPageName,
} from "./prompts.ts";
import { arr, bool, int, num, opt, str, union } from "@earendil-works/pi-schema";
import { fitForModels, imageSize } from "./images.ts";
import { DOWNLOAD_EVENT_MS, DownloadCatcher, DownloadFolder, readAttachments, type DownloadOutcome, type WorkspaceFiles } from "./browser-files.ts";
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
/** What an attach waits, beyond an action's time, for each megabyte it gives the page. */
const ATTACH_MS_PER_MB = 1_000;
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
/** What of a call's time its downloads leave for the page's last read and the answer. */
const DOWNLOAD_MARGIN_MS = 8_000;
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
	/** Files the page downloaded during this call: where each is in the workspace, or why it is not. */
	readonly downloads?: readonly DownloadOutcome[];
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
	/** The page's own DevTools session, for what Playwright does not offer: the view's size and a scaled screenshot of it. */
	devtools: Promise<CDPSession> | undefined;
	/**
	 * The view's size in the last screenshot of the view, and the image's: a point is a pixel of that image, and is refused
	 * once the view is no longer that size.
	 */
	shownView: (ViewSize & { readonly image: ViewSize }) | undefined;
	/** What takes the downloads of the page's current browser_act call, on the page's one DevTools session. */
	catcher: DownloadCatcher | undefined;
}

/** The size of what a page shows, in CSS pixels. */
export interface ViewSize {
	readonly width: number;
	readonly height: number;
}

/** A screenshot, and for one of the view, the view's size and how much smaller the image is (1: not at all). */
export interface BrowserScreenshot {
	readonly sessionId: string;
	readonly png: Buffer;
	readonly view?: ViewSize & { readonly scale: number };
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
			if (options.waitMs !== undefined && options.waitMs > 0) await session.page.waitForTimeout(options.waitMs);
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
			devtools: undefined,
			shownView: undefined,
			catcher: undefined,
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
		sessionId: string | undefined,
		actions: readonly BrowserAction[],
		maxChars?: number,
		workspace?: WorkspaceFiles,
		downloadsDir?: string,
	): Promise<BrowserSnapshot> {
		return this.use(conversationId, sessionId, "browser_act", async (session) => {
			// Files the page downloads during the call go to the workspace; the downloads get the call's time, less what
			// the page's last read and the answer need.
			// A call that ran out of time goes on, and so does its catcher: this call's takes the session over from it.
			if (workspace !== undefined) session.catcher?.supersede();
			const catcher =
				workspace === undefined ? undefined : await DownloadCatcher.start(await devtools(session), session.page, new DownloadFolder(workspace, downloadsDir), Date.now() + this.toolTimeoutMs - DOWNLOAD_MARGIN_MS);
			session.catcher = catcher;
			let finished = false;
			const downloads = async () => {
				finished = true;
				return (await catcher?.finish()) ?? [];
			};
			try {
				const evaluated: string[] = [];
				for (const [index, action] of actions.entries()) {
					const before = catcher?.started ?? 0;
					try {
						const value = await this.perform(session, action, workspace);
						if (action.action === "evaluate") evaluated.push(clip(evaluateResult(value), MAX_EVALUATE_CHARS).text);
					} catch (error) {
						// A navigation that turned into a download never arrives: a goto fails with the browser's "aborted",
						// and a click may wait for it until it times out, after it clicked. With a download begun, that is
						// what the action did. Any other failure is the action's own, whatever the page downloads meanwhile.
						const message = String(error);
						const becameDownload = /net::ERR_ABORTED|Download is starting|waiting for scheduled navigations to finish/u.test(message);
						if (catcher !== undefined && becameDownload && catcher.started > before) continue;
						// A goto to a file the browser downloads itself (a CSV, a PDF) is ended by Playwright before the download's
						// event arrives here.
						if (catcher !== undefined && /Download is starting/u.test(message) && (await catcher.begun(before, DOWNLOAD_EVENT_MS))) continue;
						// An action's own timeout is a normal page result, and the page stays as it is.
						const saved = await downloads();
						throw new Error(`action ${index + 1} (${action.action}) failed: ${error instanceof Error ? error.message : String(error)}${saved.length === 0 ? "" : ` ${browserDownloadsBefore(saved)}`}`);
					}
				}
				const limit = snapshotLimit(maxChars);
				// Where the actions went to another address, the page may first show a bot wall's interstitial.
				const went = actions.some((action) => action.action === "goto" || action.action === "back" || action.action === "forward" || action.action === "reload");
				const read = went ? await this.arrive(session, limit) : await this.reader(session.page, limit, { activity: session.activity });
				// After the read, which gives a download the last action began a moment to reach the catcher (a link with a
				// `download` attribute: the click does not wait for it). A read is bounded, and so is every download.
				const saved = await downloads();
				const snapshot = this.snapshotOf(session, read, limit, false, saved);
				return evaluated.length === 0 ? snapshot : { ...snapshot, evaluated: clip(evaluated.join("\n\n"), MAX_EVALUATE_CHARS).text };
			} finally {
				// However the call ends, no response stays paused.
				if (!finished) await catcher?.finish();
				if (session.catcher === catcher) session.catcher = undefined;
			}
		});
	}

	async read(conversationId: ConversationId, sessionId?: string, maxChars?: number): Promise<BrowserSnapshot> {
		return this.use(conversationId, sessionId, "browser_snapshot", (session) => this.snapshot(session, maxChars));
	}

	/**
	 * The whole page, or only the view: one image pixel per CSS pixel, so that a point in the image is the point the
	 * pointer actions take, unless the view is larger than every model takes an image (`fitForModels`). Then the browser
	 * draws it smaller and `scale` says by how much; the pointer actions take the image's pixels and map them back
	 * (`pointIn`), since a model points at what it sees. The harness does not shrink it again
	 * (`images.ts` only shrinks images over 2000x2000), and no model's provider does either.
	 */
	async screenshot(conversationId: ConversationId, sessionId?: string, options: { view?: boolean } = {}): Promise<BrowserScreenshot> {
		return this.use(conversationId, sessionId, "browser_screenshot", async (session) => {
			if (options.view !== true) return { sessionId: session.id, png: await session.page.screenshot({ type: "png", fullPage: true }) };
			const view = await viewOf(session);
			const fitted = fitForModels(view.width, view.height);
			// A hair under the size wanted: the browser rounds the image's size, and one pixel over would not fit.
			const scale = fitted.width === view.width ? 1 : (fitted.width - 0.01) / view.width;
			const shot = await (await devtools(session)).send("Page.captureScreenshot", {
				format: "png",
				clip: { x: view.pageX, y: view.pageY, width: view.width, height: view.height, scale },
				captureBeyondViewport: false,
			});
			const png = Buffer.from(shot.data, "base64");
			const drawn = imageSize(png);
			session.shownView = { width: view.width, height: view.height, image: drawn ?? fitted };
			return { sessionId: session.id, png, view: { width: view.width, height: view.height, scale: drawn === undefined ? scale : Math.round((drawn.width / view.width) * 1000) / 1000 } };
		});
	}

	/** Close a page. Returns why it was gone already, when it was. */
	async close(conversationId: ConversationId, sessionId?: string): Promise<string | undefined> {
		const id = this.resolvePage(conversationId, sessionId);
		const session = this.sessions.get(id);
		if (session !== undefined && session.conversationId === conversationId) {
			// Not in the page's queue: a page stuck in a call must still close.
			await this.closeSession(session, BROWSER_GONE.closed);
			return undefined;
		}
		const gone = this.gone.get(id);
		if (gone === undefined || gone.conversationId !== conversationId) throw new Error(this.missing(conversationId, id));
		return whyGone(gone);
	}

	/** The conversation's open pages, in the order they were opened. */
	private pagesOf(conversationId: ConversationId): BrowserSession[] {
		return [...this.sessions.values()].filter((session) => session.conversationId === conversationId);
	}

	/** The named page, or the newest open page when omitted; an error when the thread has none. */
	private resolvePage(conversationId: ConversationId, sessionId: string | undefined): string {
		if (sessionId !== undefined) return sessionId;
		const newest = this.pagesOf(conversationId).at(-1);
		if (newest === undefined) throw new Error(browserNoOpenPage());
		return newest.id;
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
	private async use<T>(conversationId: ConversationId, sessionId: string | undefined, what: string, work: (session: BrowserSession) => Promise<T>): Promise<T> {
		const id = this.resolvePage(conversationId, sessionId);
		const session = this.sessions.get(id);
		if (session === undefined || session.conversationId !== conversationId) throw new Error(this.missing(conversationId, id));
		const turn = session.queue.then(() => {
			// It may have closed while this call waited its turn.
			if (session.closed) throw new Error(this.missing(conversationId, id));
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
			if (session.closed) throw new Error(this.missing(conversationId, id));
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

	private snapshotOf(session: BrowserSession, read: PageRead, limit: number, opened: boolean, downloads: readonly DownloadOutcome[] = []): BrowserSnapshot {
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
			notes: [...(downloads.length === 0 ? [] : [BROWSER_NOTES.downloads(downloads.length)]), ...pageNotes(read), ...(others.length === 0 ? [] : [BROWSER_NOTES.others(others.map(nameOf))])],
			...(downloads.length === 0 ? {} : { downloads }),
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

	/**
	 * A point of the last screenshot of the view (of the view itself before one), checked before the pointer goes there,
	 * and its place in the view: inside the image, and the view still the size it was then. The user's Browser panel sets
	 * the view's size, and resizing the panel changes it at any time; a point read off a screenshot of another size would
	 * land on something else.
	 */
	private async pointIn(session: BrowserSession, x: number, y: number): Promise<{ x: number; y: number }> {
		const view = await viewOf(session);
		const shown = session.shownView;
		if (shown !== undefined && (shown.width !== view.width || shown.height !== view.height)) throw new Error(browserViewChanged(shown, view));
		// A point is a pixel of that screenshot: the model points at what it sees. Drawn smaller, it maps back to the view.
		const image = shown?.image ?? view;
		if (x < 0 || y < 0 || x >= image.width || y >= image.height) throw new Error(browserPointOutside(x, y, image));
		return { x: (x * view.width) / image.width, y: (y * view.height) / image.height };
	}

	private async perform(session: BrowserSession, action: BrowserAction, workspace: WorkspaceFiles | undefined): Promise<unknown> {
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
				await page.waitForTimeout(action.ms);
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
			case "click_at": {
				const at = await this.pointIn(session, action.x, action.y);
				await page.mouse.click(at.x, at.y, { button: action.button ?? "left", clickCount: action.clicks ?? 1 });
				return;
			}
			case "move_to": {
				const at = await this.pointIn(session, action.x, action.y);
				await page.mouse.move(at.x, at.y);
				return;
			}
			case "drag": {
				const from = await this.pointIn(session, action.x, action.y);
				const to = await this.pointIn(session, action.toX, action.toY);
				await page.mouse.move(from.x, from.y);
				await page.mouse.down();
				// In steps, as a hand moves: a page that follows the pointer sees it travel, not jump.
				await page.mouse.move(to.x, to.y, { steps: 10 });
				await page.mouse.up();
				return;
			}
			case "wheel": {
				const at = await this.pointIn(session, action.x, action.y);
				await page.mouse.move(at.x, at.y);
				// Distances are in the pixels points are in: those of the last screenshot of the view.
				const shown = session.shownView;
				const [across, down] = shown === undefined ? [1, 1] : [shown.width / shown.image.width, shown.height / shown.image.height];
				await page.mouse.wheel((action.deltaX ?? 0) * across, (action.deltaY ?? 0) * down);
				return;
			}
			case "type":
				await page.keyboard.type(action.text);
				return;
			case "attach":
				await this.attach(session, action, workspace);
				return;
		}
	}

	/**
	 * Give files to the page: to the file input a selector names (or its label), or to the file chooser that a click on
	 * the selector or at the point opens. The files are read first, so a file that cannot be read clicks nothing.
	 */
	private async attach(session: BrowserSession, action: Extract<BrowserAction, { action: "attach" }>, workspace: WorkspaceFiles | undefined): Promise<void> {
		const page = session.page;
		const point = action.x !== undefined && action.y !== undefined ? { x: action.x, y: action.y } : undefined;
		if ((action.selector === undefined) === (point === undefined) || (point === undefined && (action.x !== undefined || action.y !== undefined))) throw new Error(browserAttachTarget);
		if (workspace === undefined) throw new Error(browserNoWorkspace);
		const files = await readAttachments(workspace, action.files);
		// The page gets the files as base64 in one message, and that takes time: 20 MB took 11.5 s on a browser beside the
		// harness. The default grows with them, a second a megabyte.
		const timeout = action.timeoutMs ?? ACTION_TIMEOUT_MS + Math.ceil(files.reduce((sum, file) => sum + file.buffer.length, 0) / (1024 * 1024)) * ATTACH_MS_PER_MB;
		if (action.selector !== undefined) {
			const element = await page.waitForSelector(action.selector, { state: "attached", timeout });
			try {
				// The harness has no DOM types: the page's element as far as this asks of it.
				const input = await element.evaluate((node) => {
					const element = node as unknown as { tagName: string; type?: string; control?: { tagName: string; type?: string } | null };
					const field = element.tagName === "LABEL" ? element.control : element;
					return field?.tagName === "INPUT" && field.type === "file";
				});
				if (input) return await element.setInputFiles(files, { timeout });
			} finally {
				await element.dispose();
			}
		}
		// Anything else is clicked, as a person would, and the chooser it opens gets the files instead of a dialog.
		const at = point === undefined ? undefined : await this.pointIn(session, point.x, point.y);
		const chooser = page.waitForEvent("filechooser", { timeout });
		chooser.catch(() => undefined);
		if (at !== undefined) await page.mouse.click(at.x, at.y);
		else await page.click(action.selector!, { timeout });
		const opened = await chooser.catch(() => undefined);
		if (opened === undefined) throw new Error(browserNoFileChooser(timeout));
		await opened.setFiles(files, { timeout });
	}
}

/** The page's DevTools session, made at its first use; a failed attempt is not kept, so the next call tries again. */
function devtools(session: BrowserSession): Promise<CDPSession> {
	if (session.devtools === undefined) {
		const opening = session.page.context().newCDPSession(session.page);
		session.devtools = opening;
		opening.catch(() => {
			if (session.devtools === opening) session.devtools = undefined;
		});
	}
	return session.devtools;
}

/** The view as the page shows it now: its size in CSS pixels, without scroll bars, and where it is on the page. */
async function viewOf(session: BrowserSession): Promise<ViewSize & { pageX: number; pageY: number }> {
	const metrics = await (await devtools(session)).send("Page.getLayoutMetrics");
	const view = metrics.cssVisualViewport;
	return { width: Math.round(view.clientWidth), height: Math.round(view.clientHeight), pageX: view.pageX, pageY: view.pageY };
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
	| { action: "back" | "forward" | "reload" }
	| { action: "click_at"; x: number; y: number; button?: "left" | "right" | "middle"; clicks?: number }
	| { action: "move_to"; x: number; y: number }
	| { action: "drag"; x: number; y: number; toX: number; toY: number }
	| { action: "wheel"; x: number; y: number; deltaX?: number; deltaY?: number }
	| { action: "type"; text: string }
	| { action: "attach"; files: string[]; selector?: string; x?: number; y?: number; timeoutMs?: number };

/** A coordinate of the view, in CSS pixels. */
const coordinate = () => num({ minimum: 0, maximum: 100_000 });
/** How far the wheel turns, in CSS pixels; negative is up or left. */
const wheelDelta = () => num({ minimum: -100_000, maximum: 100_000 });

const ActionSchema = union([
	object({ action: literal("goto"), url: str({ minLength: 1, maxLength: 4_000 }) }),
	object({ action: literal("click"), selector: str({ minLength: 1, maxLength: 2_000 }), timeoutMs: opt(int({ minimum: 1, maximum: 60_000 })) }),
	object({ action: literal("fill"), selector: str({ minLength: 1, maxLength: 2_000 }), text: str({ maxLength: MAX_MESSAGE_CHARS }), timeoutMs: opt(int({ minimum: 1, maximum: 60_000 })) }),
	object({ action: literal("press"), key: str({ minLength: 1, maxLength: 100 }), selector: opt(str({ minLength: 1, maxLength: 2_000 })), timeoutMs: opt(int({ minimum: 1, maximum: 60_000 })) }),
	object({ action: literal("select"), selector: str({ minLength: 1, maxLength: 2_000 }), value: str({ maxLength: 2_000 }), timeoutMs: opt(int({ minimum: 1, maximum: 60_000 })) }),
	object({ action: literal("wait_for"), selector: str({ minLength: 1, maxLength: 2_000 }), timeoutMs: opt(int({ minimum: 1, maximum: 60_000 })) }),
	object({ action: literal("wait"), ms: int({ minimum: 0 }) }),
	object({ action: literal("evaluate"), expression: str({ minLength: 1, maxLength: MAX_MESSAGE_CHARS }) }),
	object({ action: literal("back") }),
	object({ action: literal("forward") }),
	object({ action: literal("reload") }),
	object({
		action: literal("click_at"),
		x: coordinate(),
		y: coordinate(),
		button: opt(union([literal("left"), literal("right"), literal("middle")])),
		clicks: opt(int({ minimum: 1, maximum: 2 })),
	}),
	object({ action: literal("move_to"), x: coordinate(), y: coordinate() }),
	object({ action: literal("drag"), x: coordinate(), y: coordinate(), toX: coordinate(), toY: coordinate() }),
	object({ action: literal("wheel"), x: coordinate(), y: coordinate(), deltaX: opt(wheelDelta()), deltaY: opt(wheelDelta()) }),
	object({ action: literal("type"), text: str({ minLength: 1, maxLength: MAX_MESSAGE_CHARS }) }),
	object({
		action: literal("attach"),
		files: arr(str({ minLength: 1, maxLength: 4_000 }), { minItems: 1, maxItems: 10 }),
		selector: opt(str({ minLength: 1, maxLength: 2_000 })),
		x: opt(coordinate()),
		y: opt(coordinate()),
		timeoutMs: opt(int({ minimum: 1, maximum: 60_000 })),
	}),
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
	downloads: opt(
		arr(object({ url: str(), name: str(), path: opt(str()), bytes: opt(int()), type: opt(str()), error: opt(str()) })),
	),
});

const ScreenshotSchema = object({
	sessionId: str(),
	type: literal("image"),
	data: str({ minLength: 1 }),
	mimeType: literal("image/png"),
	bytes: int({ minimum: 1 }),
	view: opt(object({ width: int({ minimum: 1 }), height: int({ minimum: 1 }), scale: num({ minimum: 0, maximum: 1 }) })),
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
		...(snapshot.downloads === undefined ? {} : { downloads: snapshot.downloads.map((download) => ({ ...download })) }),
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
				waitMs: opt(int({ minimum: 0 })),
				maxChars: opt(int({ minimum: 1, maximum: 100_000 })),
			}),
			structuredOutputSchema: SnapshotSchema,
			callers: ["tools"],
			async execute(args, api) {
				const snapshot = await sessions.open(api.conversationId, {
					url: args.url,
					...(args.waitMs === undefined ? {} : { waitMs: args.waitMs }),
					...(args.maxChars === undefined ? {} : { maxChars: args.maxChars }),
				});
				return { output: [{ type: "text", text: browserSnapshotPrompt(snapshot) }], structuredOutput: snapshotStructured(snapshot), details: { sessionId: snapshot.sessionId } };
			},
		}),
		defineTool({
			name: "browser_act",
			description: BROWSER_ACT_TOOL_DESCRIPTION,
			parameters: object({
				sessionId: opt(str({ minLength: 1, maxLength: 100 })),
				actions: arr(ActionSchema, { minItems: 1, maxItems: 20 }),
				maxChars: opt(int({ minimum: 1, maximum: 100_000 })),
				downloadsDir: opt(str({ minLength: 1, maxLength: 4_000 })),
			}),
			structuredOutputSchema: SnapshotSchema,
			callers: ["tools"],
			async execute(args, api, context) {
				const workspace = api.env === undefined ? undefined : { env: api.env, context };
				const snapshot = await sessions.act(api.conversationId, args.sessionId, args.actions as BrowserAction[], args.maxChars, workspace, args.downloadsDir);
				return { output: [{ type: "text", text: browserSnapshotPrompt(snapshot) }], structuredOutput: snapshotStructured(snapshot), details: { sessionId: snapshot.sessionId } };
			},
		}),
		defineTool({
			name: "browser_snapshot",
			description: BROWSER_SNAPSHOT_TOOL_DESCRIPTION,
			parameters: object({
				sessionId: opt(str({ minLength: 1, maxLength: 100 })),
				maxChars: opt(int({ minimum: 1, maximum: 100_000 })),
			}),
			structuredOutputSchema: SnapshotSchema,
			callers: ["tools"],
			async execute(args, api) {
				const snapshot = await sessions.read(api.conversationId, args.sessionId, args.maxChars);
				return { output: [{ type: "text", text: browserSnapshotPrompt(snapshot) }], structuredOutput: snapshotStructured(snapshot), details: { sessionId: snapshot.sessionId } };
			},
		}),
		defineTool({
			name: "browser_screenshot",
			description: BROWSER_SCREENSHOT_TOOL_DESCRIPTION,
			parameters: object({ sessionId: opt(str({ minLength: 1, maxLength: 100 })), view: opt(bool()) }),
			structuredOutputSchema: ScreenshotSchema,
			outputLimits: { maxBytes: 4_500_000 },
			callers: ["tools"],
			async execute(args, api) {
				const { png, view, sessionId } = await sessions.screenshot(api.conversationId, args.sessionId, { view: args.view === true });
				if (png.length > MAX_SCREENSHOT_BYTES) throw new Error(`screenshot is too large (${png.length} bytes); the page is too tall`);
				const data = png.toString("base64");
				return {
					output: [{ type: "text", text: view === undefined ? BROWSER_SCREENSHOT_NOTE : browserViewScreenshotNote(view) }],
					structuredOutput: { sessionId, type: "image", data, mimeType: "image/png", bytes: png.length, ...(view === undefined ? {} : { view: { width: view.width, height: view.height, scale: view.scale } }) },
					details: { sessionId, bytes: png.length },
				};
			},
		}),
		defineTool({
			name: "browser_close",
			description: BROWSER_CLOSE_TOOL_DESCRIPTION,
			parameters: object({ sessionId: opt(str({ minLength: 1, maxLength: 100 })) }),
			structuredOutputSchema: object({ closed: bool() }),
			callers: ["tools"],
			async execute(args, api) {
				const already = await sessions.close(api.conversationId, args.sessionId);
				return { output: [{ type: "text", text: already === undefined ? BROWSER_CLOSED_NOTE : browserAlreadyClosedNote(already) }], structuredOutput: { closed: true } };
			},
		}),
	];
}