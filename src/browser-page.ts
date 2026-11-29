import type { Page, Request } from "playwright-core";
import { classifyChallenge, type Challenge } from "./browser-challenge.ts";
import { BROWSER_NOTES } from "./prompts.ts";

/**
 * Reading an agent's page: its visible text once it has stopped changing, and what to know before trusting that text.
 *
 * A page read the moment its document arrives is often a shell: a shop fills in its prices from a request it makes
 * afterwards, a bot wall shows a check where the page should be, a consent dialog sits over everything. Read as plain
 * text, each of those looks like a page with something missing, and the agent has to guess which. So a read waits,
 * within a few seconds, until the page has what it asked for and its text holds still, and comes with notes: the
 * harness's own words about the page's state, none of them page text.
 */
export interface PageRead {
	readonly url: string;
	readonly title: string;
	/** The body's visible text, trimmed, and cut at the limit asked for. */
	readonly text: string;
	/** The whole text's length. */
	readonly chars: number;
	/** `document.readyState`; `undefined` when the page did not answer (it is navigating, or busy). */
	readonly ready: string | undefined;
	/** The HTTP status the document was served with; 0 when the browser does not say (an error page, a restored one). */
	readonly status: number;
	readonly challenge: Challenge | undefined;
	/** The consent dialog open over the page, by its maker's name. */
	readonly consent: string | undefined;
	/**
	 * How the wait for the page ended: `settled` (it had what it asked for and its text held still), `changing` (the
	 * text was still changing), `waiting` (the text held still, but a request it had made was unanswered), or `leaving`
	 * (a navigation had started and not yet brought its document: this is the page being left).
	 */
	readonly state: PageState;
}

export type PageState = "settled" | "changing" | "waiting" | "leaving";

/** How long a read waits, at most, for the page to settle. */
export const SETTLE_MS = 4_000;
const SETTLE_STEP_MS = 250;
/** The text has settled when this many looks in a row found it unchanged: half a second of quiet. */
const SETTLED_LOOKS = 2;
/** A request that has run this long is not one to wait for: a long poll, a stream. */
const FETCH_WAIT_MS = 3_000;
/** The requests that can change what a page says: its document, its scripts, the data they ask for. */
const TEXT_REQUESTS: ReadonlySet<string> = new Set(["document", "script", "xhr", "fetch"]);
const READ_TIMEOUT_MS = 15_000;
/** Below this much text, a page is as good as empty. */
const ALMOST_NO_TEXT = 80;

/**
 * Consent dialogs by maker: a selector for the dialog, and for the ones that draw inside a shadow root (where the
 * page's text does not reach), a selector within it. Only named makers, and only a dialog that is visible: a guess from
 * the word "cookie" in a class name would call every footer link a dialog.
 */
const CONSENT_DIALOGS: readonly (readonly [maker: string, selector: string, withinShadow?: string])[] = [
	["OneTrust", "#onetrust-banner-sdk, #onetrust-pc-sdk"],
	["Cookiebot", "#CybotCookiebotDialog"],
	["Usercentrics", "#usercentrics-root, #usercentrics-cmp-ui", "[role='dialog'], [data-testid^='uc-default'], #uc-center-container"],
	["Didomi", "#didomi-popup, #didomi-notice"],
	["Sourcepoint", "div[id^='sp_message_container'], iframe[id^='sp_message_iframe']"],
	["consentmanager", "#cmpbox, #cmpwrapper", "#cmpbox, .cmpbox"],
	["Quantcast", "#qc-cmp2-ui"],
	["TrustArc", "#truste-consent-track, #trustarc-banner-overlay, .truste_overlay"],
	["CookieYes", ".cky-consent-container, .cky-modal.cky-modal-open"],
	["Complianz", ".cmplz-cookiebanner.cmplz-show"],
	["iubenda", "#iubenda-cs-banner"],
	["Klaro", ".klaro .cookie-modal, .klaro .cookie-notice"],
	["Google", ".fc-consent-root"],
];

// The page's side, without the DOM library's types: only what these two functions touch.
interface PageElement {
	readonly src?: string;
	readonly shadowRoot: { querySelectorAll(selector: string): Iterable<PageElement> } | null;
	getBoundingClientRect(): { readonly width: number; readonly height: number };
}
interface PageScope {
	readonly document: {
		readonly title: string;
		readonly readyState: string;
		readonly body: { readonly innerText: string } | null;
		readonly documentElement: { readonly outerHTML: string };
		querySelectorAll(selector: string): Iterable<PageElement>;
	};
	readonly performance: { getEntriesByType(type: string): readonly { readonly responseStatus?: number }[] };
	getComputedStyle(element: PageElement): { readonly display: string; readonly visibility: string; readonly opacity: string };
}

/** Runs in the page: how far it has loaded, and a fingerprint of its text. */
function lookAtText(): { ready: string; mark: string } {
	const { document } = globalThis as unknown as PageScope;
	const text = document.body?.innerText ?? "";
	let hash = 0;
	for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) | 0;
	return { ready: document.readyState, mark: `${String(text.length)}:${String(hash)}` };
}

/** Runs in the page: what it shows, and the signals the notes are made from. */
function lookAtPage(input: { limit: number; dialogs: readonly (readonly [string, string, string?])[] }): {
	title: string;
	text: string;
	/** The text's start, whatever the limit: what a bot wall is recognised by. */
	head: string;
	chars: number;
	ready: string;
	status: number;
	html: string;
	frames: string[];
	consent: string | undefined;
} {
	const scope = globalThis as unknown as PageScope;
	const { document } = scope;
	const text = (document.body?.innerText ?? "").trim();
	const visible = (element: PageElement): boolean => {
		const box = element.getBoundingClientRect();
		if (box.width < 2 || box.height < 2) return false;
		const style = scope.getComputedStyle(element);
		return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
	};
	let consent: string | undefined;
	for (const [maker, selector, withinShadow] of input.dialogs) {
		for (const element of document.querySelectorAll(selector)) {
			const root = element.shadowRoot;
			const shown = withinShadow === undefined || root === null ? visible(element) : Array.from(root.querySelectorAll(withinShadow)).some(visible);
			if (shown) consent = maker;
			if (consent !== undefined) break;
		}
		if (consent !== undefined) break;
	}
	return {
		title: document.title,
		text: text.slice(0, input.limit),
		head: text.slice(0, 5_000),
		chars: text.length,
		ready: document.readyState,
		status: scope.performance.getEntriesByType("navigation")[0]?.responseStatus ?? 0,
		html: document.documentElement.outerHTML.slice(0, 200_000),
		frames: Array.from(document.querySelectorAll("iframe"), (frame) => frame.src ?? ""),
		consent,
	};
}

/** What a page is waiting for, as far as its requests tell. */
export interface PageActivity {
	/** A navigation has started and not yet brought its document: what the page shows is what it is leaving. */
	leaving(): boolean;
	/** A request that can change the text was made in the last few seconds and has not ended. */
	fetching(): boolean;
	/** How long ago the last such request ended, in ms; 0 while one is under way, Infinity when none was seen. */
	quietFor(): number;
	/** Whether the page's document was loaded under watch: if not, its first requests were not seen. */
	sawLoad(): boolean;
}

const QUIET: PageActivity = { leaving: () => false, fetching: () => false, quietFor: () => Number.POSITIVE_INFINITY, sawLoad: () => false };
const watched = new WeakMap<Page, PageActivity>();

/**
 * Watch a page's requests, from the first call on (later calls give the same watch). A script may ask for data, or go
 * to another page, a moment after the document arrived or a click returned; until that ends, the text is not what it
 * will be. Watched: the requests that can change the text, and of those the young ones (a long poll, a stream and a
 * worker's script run for minutes, and nothing waits for them). Not watched: images, fonts, styles, beacons, sockets.
 *
 * The broker starts the watch when it takes a preview page, before the page loads anything (`browser-broker.ts`), so
 * the browser tools know a new tab's requests from its first one.
 */
export function watchPage(page: Page): PageActivity {
	const existing = watched.get(page);
	if (existing !== undefined) return existing;
	let navigation: Request | undefined;
	// A page that has loaded nothing yet will be seen whole; one that already shows a document was not.
	let sawLoad = page.url() === "about:blank";
	let lastEnded = Number.NEGATIVE_INFINITY;
	const started = new Map<Request, number>();
	const young = (): boolean => {
		const recent = Date.now() - FETCH_WAIT_MS;
		for (const at of started.values()) if (at > recent) return true;
		return false;
	};
	page.on("request", (request) => {
		if (TEXT_REQUESTS.has(request.resourceType())) started.set(request, Date.now());
		try {
			if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
				navigation = request;
				// From here on, everything the next document asks for is seen.
				sawLoad = true;
			}
		} catch {
			// A service worker's request has no frame.
		}
	});
	const ended = (request: Request): void => {
		if (started.delete(request)) lastEnded = Date.now();
		// Ended without a document (a download, a failure): the page stays where it is.
		if (navigation === request) navigation = undefined;
	};
	page.on("requestfinished", ended);
	page.on("requestfailed", ended);
	page.on("framenavigated", (frame) => {
		if (frame === page.mainFrame()) navigation = undefined;
	});
	const activity: PageActivity = {
		leaving: () => navigation !== undefined,
		fetching: young,
		quietFor: () => (young() ? 0 : Date.now() - lastEnded),
		sawLoad: () => sawLoad,
	};
	watched.set(page, activity);
	return activity;
}

/** `promise`, or `undefined` when it fails or takes longer than `ms`: a page that is navigating or busy has no answer. */
function answer<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	return new Promise<T | undefined>((resolve) => {
		const timer = setTimeout(() => resolve(undefined), Math.max(1, ms));
		timer.unref();
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			() => {
				clearTimeout(timer);
				resolve(undefined);
			},
		);
	});
}

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms).unref();
	});

/**
 * Wait until the page has settled, `budgetMs` at most: no navigation under way, nothing it asked for still on its way,
 * and the same text at three looks in a row (half a second). Whole-network idleness is not asked for: shops poll and
 * stream, and never go idle.
 *
 * A document that was loaded before `activity` watched (`sawLoad` false) has requests nobody here saw. Playwright has
 * counted every request since the navigation and says when none has been in flight for half a second; that is waited
 * for instead, and a page that never gets there (a video, a long poll) is read when the wait is over.
 *
 * What a timer in the page will do later, nobody can see coming.
 */
export async function settle(page: Page, budgetMs: number, activity: PageActivity = QUIET): Promise<PageState> {
	const deadline = Date.now() + budgetMs;
	let networkIdle = activity.sawLoad();
	if (!networkIdle) {
		void page.waitForLoadState("networkidle", { timeout: Math.max(1, budgetMs) }).then(
			() => {
				networkIdle = true;
			},
			() => undefined,
		);
	}
	let mark: string | undefined;
	let held = 0;
	for (;;) {
		const look = activity.leaving() ? undefined : await answer(page.evaluate(lookAtText), deadline - Date.now());
		if (look === undefined) {
			// Navigating, or not answering: what was seen before is not what it will show.
			mark = undefined;
			held = 0;
		} else {
			held = look.mark === mark ? held + 1 : 0;
			mark = look.mark;
			// Quiet for a step after the last answer came: the script that asked has had its turn to show it.
			if (held >= SETTLED_LOOKS && (networkIdle || activity.sawLoad()) && activity.quietFor() >= SETTLE_STEP_MS) return "settled";
		}
		if (Date.now() + SETTLE_STEP_MS > deadline) break;
		await sleep(SETTLE_STEP_MS);
	}
	if (activity.leaving()) return "leaving";
	if (held < SETTLED_LOOKS) return "changing";
	return activity.fetching() ? "waiting" : "settled";
}

export interface ReadOptions {
	/** How long to wait for the page to settle; 0: read it as it is. Default `SETTLE_MS`. */
	readonly settleMs?: number;
	/** The page's requests (`watchPage`). Absent: nothing is known of them. */
	readonly activity?: PageActivity;
}

/** Read the page: wait for it to settle, then take the text, `limit` characters of it. */
export async function readPage(page: Page, limit: number, options: ReadOptions = {}): Promise<PageRead> {
	const activity = options.activity ?? QUIET;
	const settleMs = options.settleMs ?? SETTLE_MS;
	const waited = settleMs > 0 ? await settle(page, settleMs, activity) : "settled";
	const shown = await answer(page.evaluate(lookAtPage, { limit, dialogs: CONSENT_DIALOGS }), READ_TIMEOUT_MS);
	const url = page.url();
	// It may have set off since the wait ended.
	const state = activity.leaving() ? "leaving" : waited;
	if (shown === undefined) return { url, title: "", text: "", chars: 0, ready: undefined, status: 0, challenge: undefined, consent: undefined, state };
	return {
		url,
		title: shown.title,
		text: shown.text,
		chars: shown.chars,
		ready: shown.ready,
		status: shown.status,
		challenge: classifyChallenge({ title: shown.title, text: shown.head, html: shown.html, frames: shown.frames }),
		consent: shown.consent,
		state,
	};
}

/** What to know about a page before trusting its text, most important first. */
export function pageNotes(read: PageRead): string[] {
	if (read.ready === undefined) return [BROWSER_NOTES.unreadable];
	const notes: string[] = [];
	if (read.state === "leaving") notes.push(BROWSER_NOTES.leaving);
	if (read.challenge !== undefined) notes.push(BROWSER_NOTES[read.challenge.kind === "block" ? "blocked" : read.challenge.kind](read.challenge.vendor));
	if (read.status >= 400) notes.push(BROWSER_NOTES.status(read.status));
	if (read.ready === "loading") notes.push(BROWSER_NOTES.loading);
	else if (read.state === "changing") notes.push(BROWSER_NOTES.changing);
	else if (read.state === "waiting") notes.push(BROWSER_NOTES.waiting);
	// A bot check is short by nature, and already named.
	if (read.chars < ALMOST_NO_TEXT && read.challenge === undefined) notes.push(BROWSER_NOTES.empty(read.chars));
	if (read.consent !== undefined) notes.push(BROWSER_NOTES.consent(read.consent));
	return notes;
}
