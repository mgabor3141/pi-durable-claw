import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page, type Route } from "playwright-core";
import type { PreviewBrowserSource } from "@mgabor3141/pi-durable-t3";
import { getDomain } from "tldts";
import { classifyChallenge, pageSignals, type Challenge } from "./browser-challenge.ts";
import { watchPage } from "./browser-page.ts";
import { DomainLedger, type LedgerOutcome } from "./browser-ledger.ts";
import { assertFetchableUrl } from "./web.ts";
import { BROWSERLESS_TOKEN_MARKER } from "./prompts.ts";

/**
 * The one owner of the harness's browser connection.
 *
 * Browserless runs one Chromium per connection, and with a mounted profile directory only one Chromium can use it, so
 * the deployment allows one connection (CONCURRENT=1, QUEUED=0) and this module is the only client: T3's preview (and
 * with it the agent's `browser_*` tools) borrows it as its `source`, and `web_fetch`'s browser fallback opens its tabs
 * in it. Nothing else connects; a second client is refused at once by Browserless, and a refusal here is logged as
 * the slot being taken.
 *
 * - The connection is lazy: made at the first use, and after a failure not retried before its backoff is over (the
 *   caller gets an answer at once instead of a wait). There is no eager reconnect: the preview closes its tabs when the
 *   browser goes away and does not restore them, so a reconnect with nobody asking would only start an empty Chromium.
 * - Every page is leased. Preview pages are the preview's (its own idle sweep knows about viewers), so their leases do
 *   not expire; fetch pages expire shortly after their deadline. A reaper closes expired leases, contexts nobody owns,
 *   and profile pages nobody adopted (popups, restored tabs), each after a grace period, and keeps one blank page open:
 *   a headful Chromium exits when its last window closes.
 * - Fetch tabs never use the profile: each fetch gets a fresh context, closed with everything in it when the fetch
 *   ends. Two at a time, one per site, each with a deadline; a per-site ledger (`browser-ledger.ts`) backs off after a
 *   block or a challenge.
 */

export type TabKind = "preview" | "fetch";
export type BrokerState = "idle" | "connecting" | "up" | "backoff" | "closed";

export interface BrokerLog {
	info(message: string, fields?: Record<string, unknown>): void;
	warn(message: string, fields?: Record<string, unknown>): void;
}

export interface BrowserBrokerOptions {
	/** The CDP endpoint, token included: Browserless's `ws://…?token=…&launch=…`. */
	readonly endpoint: string;
	/** The per-site ledger's state file and its JSONL log of every browser fetch. */
	readonly ledgerPath: string;
	readonly eventsPath: string;
	/** How to connect; tests and other CDP servers. Default: Playwright's connectOverCDP. */
	readonly connect?: (endpoint: string, timeoutMs: number) => Promise<Browser>;
	/**
	 * Whether a fetch tab may request this URL: every request its page makes passes here first, and so does the URL it
	 * finishes on. Default: web_fetch's own rule (public http(s) only).
	 */
	readonly allowUrl?: (url: string) => boolean;
	readonly connectTimeoutMs?: number;
	readonly fetchConcurrency?: number;
	/** One fetch's deadline, from the moment it has a slot. */
	readonly fetchTimeoutMs?: number;
	/** The longest a fetch waits for a slot before it is answered "busy". */
	readonly queueWaitMs?: number;
	/** How long a loaded page may take to go network-idle before it is read anyway. */
	readonly settleMs?: number;
	/** How long a JavaScript interstitial (Cloudflare's "Just a moment") may take to clear by itself. */
	readonly interstitialMs?: number;
	/** How long a page or context nobody registered may live: a popup, a restored tab, a context left behind. */
	readonly unregisteredGraceMs?: number;
	readonly reapIntervalMs?: number;
	/** With no leased page for this long, the browser is closed (the next use starts a new one). */
	readonly idleCloseMs?: number;
	readonly fetchContextOptions?: BrowserContextOptions;
	/** Called for every page before its first navigation, both kinds: one identity for the preview and fetch tabs. */
	readonly preparePage?: (page: Page, kind: TabKind) => Promise<void>;
	/** Written to every ledger event, to tell configurations apart in measurements. */
	readonly configTag?: string;
	readonly log?: BrokerLog;
	readonly now?: () => number;
}

export interface BrowserFetchOptions {
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

export type BrowserFetchFailure =
	| "http-error"
	| "blocked"
	| "challenge"
	| "error"
	| "timeout"
	/** The site is cooling down after earlier failures; `retryAt` says until when. */
	| "cooldown"
	/** A fetch of the same site is already running. */
	| "domain-busy"
	/** No slot within the queue wait. */
	| "busy"
	/** No browser: it could not connect, is backing off, or went away mid-fetch. */
	| "unavailable"
	| "aborted"
	/** The page went where a fetch may not go (a private or internal address). */
	| "refused";

export type BrowserFetchResult =
	| {
			readonly ok: true;
			readonly outcome: "ok";
			readonly url: string;
			readonly domain: string;
			readonly finalUrl: string;
			readonly status: number;
			readonly title: string;
			readonly html: string;
			readonly text: string;
			readonly ms: number;
	  }
	| {
			readonly ok: false;
			readonly outcome: BrowserFetchFailure;
			readonly url: string;
			readonly domain: string;
			readonly status?: number;
			readonly vendor?: string;
			readonly retryAt?: number;
			readonly error?: string;
			readonly ms: number;
	  };

export interface BrokerHealth {
	readonly state: BrokerState;
	readonly generation: number;
	readonly connectedSince?: number;
	readonly lastError?: string;
	/** The last connect was refused because another client holds Browserless's only slot. */
	readonly slotTaken: boolean;
	readonly retryAt?: number;
	readonly leases: Readonly<Record<TabKind, number>>;
	readonly contexts: number;
	readonly pages: number;
	readonly fetchSlotsFree: number;
	readonly domainsCooling: number;
	/** With `deep`: a context and a blank page opened and closed, when connected (a probe never connects). */
	readonly probe?: { readonly ok: boolean; readonly ms: number; readonly error?: string };
}

class BrokerError extends Error {
	readonly retryAt: number | undefined;
	constructor(message: string, retryAt?: number) {
		super(message);
		this.name = "BrokerError";
		this.retryAt = retryAt;
	}
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Rejects when the signal fires. The loser's later rejection is expected (we close what it waits on) and swallowed. */
export function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	promise.catch(() => undefined);
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

const either = (a: AbortSignal | undefined, b: AbortSignal): AbortSignal => (a === undefined ? b : AbortSignal.any([a, b]));

/** A counting semaphore whose waiters can give up. A released permit goes to the next waiter directly. */
export class Semaphore {
	#free: number;
	readonly #waiters: (() => void)[] = [];

	constructor(permits: number) {
		this.#free = permits;
	}

	get available(): number {
		return this.#free;
	}

	async acquire(signal?: AbortSignal): Promise<() => void> {
		signal?.throwIfAborted();
		if (this.#free > 0) {
			this.#free -= 1;
			return this.#releaser();
		}
		await new Promise<void>((resolve, reject) => {
			const onAbort = () => {
				const index = this.#waiters.indexOf(wake);
				if (index >= 0) this.#waiters.splice(index, 1);
				reject(signal!.reason);
			};
			const wake = () => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.#waiters.push(wake);
		});
		return this.#releaser();
	}

	#releaser(): () => void {
		let done = false;
		return () => {
			if (done) return;
			done = true;
			const next = this.#waiters.shift();
			if (next !== undefined) next();
			else this.#free += 1;
		};
	}
}

class Lease {
	readonly id = randomUUID();
	readonly kind: TabKind;
	readonly page: Page;
	readonly generation: number;
	readonly context: BrowserContext | undefined;
	readonly expiresAt: number;
	#released = false;
	readonly #onRelease: (lease: Lease) => void;

	constructor(kind: TabKind, page: Page, generation: number, expiresAt: number, context: BrowserContext | undefined, onRelease: (lease: Lease) => void) {
		this.kind = kind;
		this.page = page;
		this.generation = generation;
		this.expiresAt = expiresAt;
		this.context = context;
		this.#onRelease = onRelease;
	}

	get released(): boolean {
		return this.#released;
	}

	/** Close what the lease holds (a fetch lease: its whole context, popups and workers included) and forget it. */
	async release(): Promise<void> {
		if (this.#released) return;
		this.#released = true;
		try {
			if (this.context !== undefined) await this.context.close();
			else if (!this.page.isClosed()) await this.page.close({ runBeforeUnload: false });
		} catch {
			// Already gone with its browser.
		} finally {
			this.#onRelease(this);
		}
	}

	/** The browser went away: nothing left to close. */
	drop(): void {
		this.#released = true;
	}
}

interface FetchTab {
	readonly lease: Lease;
	/** A navigation of the main frame that the URL rule stopped. */
	refused: string | undefined;
}

export class BrowserBroker {
	readonly #endpoint: string;
	readonly #connect: (endpoint: string, timeoutMs: number) => Promise<Browser>;
	readonly #allowUrl: (url: string) => boolean;
	readonly #ledger: DomainLedger;
	readonly #slots: Semaphore;
	readonly #log: BrokerLog | undefined;
	readonly #now: () => number;
	readonly #o: {
		connectTimeoutMs: number;
		fetchTimeoutMs: number;
		queueWaitMs: number;
		settleMs: number;
		interstitialMs: number;
		unregisteredGraceMs: number;
		reapIntervalMs: number;
		idleCloseMs: number;
	};
	readonly #fetchContextOptions: BrowserContextOptions | undefined;
	readonly #preparePage: ((page: Page, kind: TabKind) => Promise<void>) | undefined;
	readonly #configTag: string | undefined;

	#state: BrokerState = "idle";
	#browser: Browser | undefined;
	#profile: BrowserContext | undefined;
	#sentinel: Page | undefined;
	#generation = 0;
	#connecting: Promise<Browser> | undefined;
	#attempt = 0;
	#retryAt = 0;
	#lastError: string | undefined;
	#slotTaken = false;
	#connectedAt: number | undefined;
	#lastActivity = 0;

	readonly #leases = new Map<string, Lease>();
	readonly #byPage = new WeakMap<Page, Lease>();
	readonly #owned = new Map<BrowserContext, { born: number; lease?: Lease }>();
	readonly #firstSeen = new WeakMap<Page | BrowserContext, number>();
	readonly #inflightDomains = new Set<string>();
	/** Browsers this broker is closing: a fetch that fails in one is not the site's fault. */
	readonly #discarded = new WeakSet<Browser>();
	#reapTimer: NodeJS.Timeout | undefined;
	#reaping: Promise<void> | undefined;
	#checking: Promise<void> | undefined;

	constructor(options: BrowserBrokerOptions) {
		this.#endpoint = options.endpoint;
		this.#connect = options.connect ?? ((endpoint, timeout) => chromium.connectOverCDP(endpoint, { timeout }));
		this.#allowUrl = options.allowUrl ?? defaultAllowUrl;
		this.#now = options.now ?? Date.now;
		this.#ledger = new DomainLedger(options.ledgerPath, options.eventsPath, this.#now);
		this.#slots = new Semaphore(options.fetchConcurrency ?? 2);
		this.#log = options.log;
		this.#o = {
			connectTimeoutMs: options.connectTimeoutMs ?? 15_000,
			fetchTimeoutMs: options.fetchTimeoutMs ?? 30_000,
			queueWaitMs: options.queueWaitMs ?? 10_000,
			settleMs: options.settleMs ?? 5_000,
			interstitialMs: options.interstitialMs ?? 8_000,
			unregisteredGraceMs: options.unregisteredGraceMs ?? 5 * 60_000,
			reapIntervalMs: options.reapIntervalMs ?? 30_000,
			idleCloseMs: options.idleCloseMs ?? 3 * 24 * 60 * 60_000,
		};
		this.#fetchContextOptions = options.fetchContextOptions;
		this.#preparePage = options.preparePage;
		this.#configTag = options.configTag;
	}

	/** Load the ledger. Does not connect. */
	async start(): Promise<void> {
		await this.#ledger.load();
	}

	// ---- connection ----

	/** The connected browser, connecting on demand. While backing off after a failure, it fails at once. */
	async browser(): Promise<Browser> {
		if (this.#state === "closed") throw new BrokerError("the browser broker is closed");
		if (this.#browser?.isConnected() === true) return this.#browser;
		if (this.#connecting !== undefined) return this.#connecting;
		if (this.#now() < this.#retryAt) {
			throw new BrokerError(`the browser is unavailable until ${new Date(this.#retryAt).toISOString()}: ${this.#lastError ?? "unknown error"}`, this.#retryAt);
		}
		this.#connecting = this.#open().finally(() => {
			this.#connecting = undefined;
		});
		return this.#connecting;
	}

	/** The browser's own context: its profile. Preview tabs live here, fetch tabs never do. */
	async profileContext(): Promise<BrowserContext> {
		await this.browser();
		if (this.#profile === undefined) throw new BrokerError("the browser has no profile context");
		return this.#profile;
	}

	async #open(): Promise<Browser> {
		this.#state = "connecting";
		let browser: Browser | undefined;
		try {
			browser = await this.#connect(this.#endpoint, this.#o.connectTimeoutMs);
			const profile = browser.contexts()[0];
			if (profile === undefined) throw new Error("the browser has no default context");
			const sentinel = profile.pages()[0] ?? (await profile.newPage());
			// close() came while this connected and found no browser to let go of: this one is let go of here, as it would have.
			// (Cast here and below: TypeScript keeps the state set above, but close() changes it while this awaits.)
			if ((this.#state as BrokerState) === "closed") {
				await this.#closeBrowser(browser);
				throw new BrokerError("the browser broker is closed");
			}
			const generation = ++this.#generation;
			this.#browser = browser;
			this.#profile = profile;
			this.#sentinel = sentinel;
			this.#state = "up";
			this.#attempt = 0;
			this.#retryAt = 0;
			this.#slotTaken = false;
			this.#lastError = undefined;
			this.#connectedAt = this.#now();
			this.#lastActivity = this.#now();
			browser.on("disconnected", () => this.#onDisconnected(generation));
			profile.on("page", (page) => this.#firstSeen.set(page, this.#now()));
			this.#reapTimer = setInterval(() => void this.reap(), this.#o.reapIntervalMs);
			this.#reapTimer.unref();
			this.#log?.info("browser connected", { generation });
			return browser;
		} catch (error) {
			await browser?.close().catch(() => undefined);
			if ((this.#state as BrokerState) === "closed") throw new BrokerError("the browser broker is closed");
			this.#lastError = this.#withoutToken(message(error));
			this.#slotTaken = /\b429\b|too many requests/iu.test(this.#lastError);
			// Another client holding the only slot will not let go soon: wait longer.
			const delay = (this.#slotTaken ? 4 : 1) * Math.min(30_000, 1_000 * 2 ** this.#attempt) * (0.5 + Math.random() / 2);
			this.#attempt += 1;
			this.#retryAt = this.#now() + delay;
			this.#state = "backoff";
			this.#log?.warn(this.#slotTaken ? "browser refused: another client holds Browserless's only slot" : "browser connect failed", {
				error: this.#lastError,
				retryInMs: Math.round(delay),
			});
			throw new BrokerError(`could not connect to the browser: ${this.#lastError}`, this.#retryAt);
		}
	}

	/** `text` with Browserless's token (the endpoint's `token`) taken out, in each way a URL writes it: Playwright quotes
	 * an http(s):// endpoint whole when it cannot connect, and the error reaches the model and the log. */
	#withoutToken(text: string): string {
		const token = new URL(this.#endpoint).searchParams.get("token");
		if (token === null || token === "") return text;
		// As the endpoint itself writes it, which is what Playwright quotes: "+" for a space, a lower-case escape.
		const written = /[?&]token=([^&#]*)/.exec(this.#endpoint)?.[1] ?? token;
		let result = text;
		for (const form of new Set([written, token, encodeURIComponent(token), new URLSearchParams({ token }).toString().slice("token=".length)])) result = result.split(form).join(BROWSERLESS_TOKEN_MARKER);
		return result;
	}

	#onDisconnected(generation: number): void {
		if (generation !== this.#generation) return;
		if (this.#reapTimer !== undefined) clearInterval(this.#reapTimer);
		this.#reapTimer = undefined;
		for (const lease of this.#leases.values()) lease.drop();
		this.#leases.clear();
		this.#owned.clear();
		this.#browser = undefined;
		this.#profile = undefined;
		this.#sentinel = undefined;
		this.#connectedAt = undefined;
		if (this.#state === "closed") return;
		this.#state = this.#now() < this.#retryAt ? "backoff" : "idle";
		this.#log?.info("browser disconnected", { generation });
	}

	/**
	 * Let go of the browser, gracefully (Chromium writes its profile to disk); the next use starts a new one. For a
	 * browser that failed its check (`checkOrRestart`) and for an idle one.
	 */
	async restart(reason: string): Promise<void> {
		const browser = this.#browser;
		if (browser === undefined) return;
		this.#log?.info("browser restart", { reason });
		await this.#closeBrowser(browser);
	}

	/**
	 * The preview suspects the browser (a crashed tab, an agent page that would not open): a blank page in the profile
	 * context must open and answer within five seconds, or the browser is restarted. A slow site fails the preview's
	 * open, not this check, so it does not cost every other tab and fetch. Checks do not overlap.
	 */
	checkOrRestart(reason: string): Promise<void> {
		this.#checking ??= this.#checkOrRestart(reason).finally(() => {
			this.#checking = undefined;
		});
		return this.#checking;
	}

	async #checkOrRestart(reason: string): Promise<void> {
		const browser = this.#browser;
		const profile = this.#profile;
		if (browser === undefined || profile === undefined || !browser.isConnected()) return;
		const check = await this.#probe(async () => ({ page: await profile.newPage() }));
		if (check.ok) {
			this.#log?.info("browser checked and kept", { reason, ms: check.ms });
			return;
		}
		if (this.#browser !== browser) return;
		await this.restart(`${reason}; the check failed: ${check.error ?? "no answer"}`);
	}

	async #closeBrowser(browser: Browser): Promise<void> {
		this.#discarded.add(browser);
		for (const context of this.#owned.keys()) await context.close().catch(() => undefined);
		try {
			// Browser.close lets Chromium exit as a user's would; a bare disconnect leaves that to Browserless's kill.
			const session = await browser.newBrowserCDPSession();
			await withSignal(session.send("Browser.close"), AbortSignal.timeout(5_000));
		} catch {
			// Gone already, or it would not answer: the disconnect below ends it.
		}
		await browser.close().catch(() => undefined);
	}

	// ---- registry ----

	#register(kind: TabKind, page: Page, expiresAt: number, context?: BrowserContext): Lease {
		const lease = new Lease(kind, page, this.#generation, expiresAt, context, (released) => this.#forget(released));
		this.#leases.set(lease.id, lease);
		this.#byPage.set(page, lease);
		if (context !== undefined) {
			const owned = this.#owned.get(context);
			if (owned !== undefined) owned.lease = lease;
		}
		this.#lastActivity = this.#now();
		page.once("close", () => {
			if (this.#byPage.get(page) === lease) void lease.release();
		});
		return lease;
	}

	#forget(lease: Lease): void {
		this.#leases.delete(lease.id);
		if (lease.context !== undefined) this.#owned.delete(lease.context);
		this.#lastActivity = this.#now();
	}

	#leaseOf(page: Page): Lease | undefined {
		const lease = this.#byPage.get(page);
		return lease === undefined || lease.released ? undefined : lease;
	}

	/**
	 * Take a page the preview opened in the profile context: it is the preview's until it closes (the preview's own
	 * idle sweep decides when), and is prepared like every page.
	 */
	async adoptPreviewPage(page: Page): Promise<void> {
		if (this.#profile === undefined || page.context() !== this.#profile) throw new BrokerError("a preview page must be in the browser's profile context");
		if (this.#leaseOf(page) === undefined) this.#register("preview", page, Number.POSITIVE_INFINITY);
		// Before the page loads anything: the browser tools then know its requests from the first one, and a read can
		// wait for exactly what the page asked for (`browser-page.ts`).
		watchPage(page);
		await this.#preparePage?.(page, "preview");
	}

	/** The preview's view of this broker: T3's `preview.source`. */
	previewSource(): PreviewBrowserSource {
		return {
			browser: () => this.browser(),
			context: () => this.profileContext(),
			adoptPage: (page) => this.adoptPreviewPage(page),
			restart: (reason) => this.checkOrRestart(reason),
		};
	}

	// ---- reaper ----

	/** One sweep; it also runs on a timer while connected. Sweeps do not overlap. */
	reap(): Promise<void> {
		this.#reaping ??= this.#reap().finally(() => {
			this.#reaping = undefined;
		});
		return this.#reaping;
	}

	async #reap(): Promise<void> {
		const browser = this.#browser;
		const profile = this.#profile;
		if (browser === undefined || profile === undefined || !browser.isConnected()) return;
		const now = this.#now();
		const grace = this.#o.unregisteredGraceMs;
		const seen = (item: Page | BrowserContext): number => {
			const first = this.#firstSeen.get(item);
			if (first !== undefined) return first;
			this.#firstSeen.set(item, now);
			return now;
		};

		for (const lease of [...this.#leases.values()]) {
			if (lease.expiresAt > now) continue;
			this.#log?.warn("browser lease expired", { kind: lease.kind, url: lease.page.url() });
			await lease.release();
		}

		for (const context of browser.contexts()) {
			if (context === profile) continue;
			const owned = this.#owned.get(context);
			const live = owned?.lease !== undefined && !owned.lease.released;
			if (live) continue;
			// Ours without a live lease (a fetch that failed while opening), or nobody's (left by a crashed caller, or a
			// short-lived one such as html_preview's): either way it gets the grace period first.
			if (now - (owned?.born ?? seen(context)) < grace) continue;
			this.#log?.warn(owned === undefined ? "closing a browser context nobody owns" : "closing an orphaned fetch context");
			this.#owned.delete(context);
			await context.close().catch(() => undefined);
		}

		for (const page of profile.pages()) {
			if (page === this.#sentinel || this.#leaseOf(page) !== undefined) continue;
			if (now - seen(page) < grace) continue;
			this.#log?.info("closing a profile page nobody adopted", { url: page.url() });
			await page.close({ runBeforeUnload: false }).catch(() => undefined);
		}

		// A headful Chromium exits with its last window: keep one blank page open.
		if (this.#sentinel === undefined || this.#sentinel.isClosed()) this.#sentinel = await profile.newPage().catch(() => undefined);

		if (this.#leases.size === 0 && now - this.#lastActivity >= this.#o.idleCloseMs) await this.restart("idle");
	}

	// ---- fetch ----

	/** Whether a site may be fetched now, and if not, until when. */
	cooldown(url: string): { readonly allowed: boolean; readonly until?: number } {
		const check = this.#ledger.check(domainOf(url));
		return check.allowed ? { allowed: true } : { allowed: false, until: check.until };
	}

	/** Forget a site's failures: a deliberate retest. */
	clearCooldown(url: string): void {
		this.#ledger.clear(domainOf(url));
	}

	/**
	 * Read one page in a fresh context (never the profile), within the deadline. A failure is an answer, not an
	 * exception: blocked, a challenge, cooling down, busy, or no browser. Only what the site did is written to its ledger.
	 */
	async fetchPage(url: string, options: BrowserFetchOptions = {}): Promise<BrowserFetchResult> {
		const started = this.#now();
		const domain = domainOf(url);
		const fail = (outcome: BrowserFetchFailure, extra: Partial<Omit<Extract<BrowserFetchResult, { ok: false }>, "ok" | "outcome">> = {}): BrowserFetchResult => ({
			ok: false,
			outcome,
			url,
			domain,
			ms: this.#now() - started,
			...extra,
		});
		if (!this.#allowUrl(url)) return fail("refused", { error: "not a public http(s) URL" });
		const gate = this.#ledger.check(domain);
		if (!gate.allowed) return fail("cooldown", { retryAt: gate.until });
		if (this.#inflightDomains.has(domain)) return fail("domain-busy");
		this.#inflightDomains.add(domain);
		let releaseSlot: (() => void) | undefined;
		let tab: FetchTab | undefined;
		try {
			try {
				releaseSlot = await this.#slots.acquire(either(options.signal, AbortSignal.timeout(this.#o.queueWaitMs)));
			} catch {
				return fail(options.signal?.aborted === true ? "aborted" : "busy");
			}
			let browser: Browser;
			try {
				browser = await this.browser();
			} catch (error) {
				return fail("unavailable", { error: message(error), ...(error instanceof BrokerError && error.retryAt !== undefined ? { retryAt: error.retryAt } : {}) });
			}
			const timeoutMs = options.timeoutMs ?? this.#o.fetchTimeoutMs;
			const deadline = either(options.signal, AbortSignal.timeout(timeoutMs));
			const generation = this.#generation;
			let phase: "open" | "read" = "open";
			try {
				tab = await withSignal(this.#openFetchTab(browser, started + timeoutMs + 10_000, deadline), deadline);
				phase = "read";
				const result = await withSignal(this.#read(tab, url, domain, started), deadline);
				if (result.ok || (result.outcome !== "refused" && result.outcome !== "aborted")) {
					this.#ledger.record(domain, result.outcome as LedgerOutcome, {
						url,
						status: result.status,
						...(result.ok ? { chars: result.text.length } : { vendor: result.vendor }),
						ms: result.ms,
						...(this.#configTag === undefined ? {} : { config: this.#configTag }),
					});
				}
				return result;
			} catch (error) {
				// Not the site's doing: no ledger entry.
				if (generation !== this.#generation || !browser.isConnected() || this.#discarded.has(browser)) return fail("unavailable", { error: "the browser went away during the fetch" });
				if (options.signal?.aborted === true) return fail("aborted");
				if (phase === "open") return fail("unavailable", { error: message(error) });
				const outcome = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "error";
				this.#ledger.record(domain, outcome, { url, error: message(error), ...(this.#configTag === undefined ? {} : { config: this.#configTag }) });
				return fail(outcome, { error: message(error) });
			}
		} finally {
			await tab?.lease.release();
			releaseSlot?.();
			this.#inflightDomains.delete(domain);
		}
	}

	async #openFetchTab(browser: Browser, expiresAt: number, deadline: AbortSignal): Promise<FetchTab> {
		const context = await browser.newContext({ ...this.#fetchContextOptions, serviceWorkers: "block" });
		this.#owned.set(context, { born: this.#now() });
		// The caller may have given up while the context opened; nobody else would close it before the reaper's grace.
		if (deadline.aborted) {
			this.#owned.delete(context);
			await context.close().catch(() => undefined);
			throw deadline.reason;
		}
		const tab: { lease?: Lease; refused: string | undefined } = { refused: undefined };
		// Every request a fetch page makes passes the URL rule: a public page cannot load the workspace network. (A
		// redirect's later hops do not reach a route handler; the page's final URL is checked when it is read.)
		await context.route("**/*", (route: Route) => {
			const request = route.request();
			const target = request.url();
			if (!/^https?:/iu.test(target) || this.#allowUrl(target)) return route.continue().catch(() => undefined);
			if (request.isNavigationRequest() && request.frame().parentFrame() === null) tab.refused = target;
			return route.abort("blockedbyclient").catch(() => undefined);
		});
		const page = await context.newPage();
		tab.lease = this.#register("fetch", page, expiresAt, context);
		await this.#preparePage?.(page, "fetch");
		return tab as FetchTab;
	}

	async #read(tab: FetchTab, url: string, domain: string, started: number): Promise<BrowserFetchResult> {
		const page = tab.lease.page;
		let status = 0;
		page.on("response", (response) => {
			try {
				if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) status = response.status();
			} catch {
				// A service worker's response has no frame.
			}
		});
		const base = () => ({ url, domain, status, ms: this.#now() - started });
		try {
			const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 0 });
			if (response !== null) status = response.status();
		} catch (error) {
			if (tab.refused !== undefined) return { ok: false, outcome: "refused", ...base(), error: `the page went to ${tab.refused}` };
			throw error;
		}
		await page.waitForLoadState("networkidle", { timeout: this.#o.settleMs }).catch(() => undefined);
		let challenge = await this.#challenge(page);
		// An interstitial may clear itself: let it run, a second at a time. Nothing is clicked or solved.
		for (let waited = 0; challenge?.kind === "interstitial" && waited < this.#o.interstitialMs; waited += 1_000) {
			await page.waitForTimeout(1_000);
			challenge = await this.#challenge(page);
		}
		if (tab.refused !== undefined || !this.#allowUrl(page.url())) {
			return { ok: false, outcome: "refused", ...base(), error: `the page went to ${tab.refused ?? page.url()}` };
		}
		if (challenge !== undefined && challenge.vendor !== "navigating") return { ok: false, outcome: "challenge", vendor: challenge.vendor, ...base() };
		if (status === 401 || status === 403 || status === 429) return { ok: false, outcome: "blocked", ...base() };
		if (status >= 500) return { ok: false, outcome: "error", ...base() };
		if (status >= 400) return { ok: false, outcome: "http-error", ...base() };
		await page.waitForLoadState("domcontentloaded").catch(() => undefined);
		const [html, title, text] = await Promise.all([
			page.content(),
			page.title(),
			page.evaluate(() => (globalThis as unknown as { document: { body: { innerText: string } | null } }).document.body?.innerText ?? ""),
		]);
		return { ok: true, outcome: "ok", finalUrl: page.url(), title, html, text, ...base() };
	}

	async #challenge(page: Page): Promise<Challenge | undefined> {
		const signals = await pageSignals(page);
		// No signals: the document is being replaced (an interstitial clearing). Look again.
		if (signals === undefined) return { vendor: "navigating", kind: "interstitial" };
		return classifyChallenge(signals);
	}

	// ---- health and lifecycle ----

	async health(options: { readonly deep?: boolean } = {}): Promise<BrokerHealth> {
		const browser = this.#browser?.isConnected() === true ? this.#browser : undefined;
		const contexts = browser?.contexts() ?? [];
		const leases: Record<TabKind, number> = { preview: 0, fetch: 0 };
		for (const lease of this.#leases.values()) leases[lease.kind] += 1;
		return {
			state: this.#state,
			generation: this.#generation,
			...(this.#connectedAt === undefined ? {} : { connectedSince: this.#connectedAt }),
			...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
			slotTaken: this.#slotTaken,
			...(this.#retryAt > this.#now() ? { retryAt: this.#retryAt } : {}),
			leases,
			contexts: contexts.length,
			pages: contexts.reduce((count, context) => count + context.pages().length, 0),
			fetchSlotsFree: this.#slots.available,
			domainsCooling: this.#ledger.cooling(),
			...(options.deep === true && browser !== undefined ? { probe: await this.#probeFreshContext(browser) } : {}),
		};
	}

	/** A context of its own, closed afterwards: the deep health check. */
	#probeFreshContext(browser: Browser): Promise<{ ok: boolean; ms: number; error?: string }> {
		return this.#probe(async () => {
			const context = await browser.newContext();
			this.#owned.set(context, { born: this.#now() });
			return { context, page: await context.newPage() };
		});
	}

	/** Open a page, run one line of script in it, close what was opened: within five seconds, or it failed. */
	async #probe(open: () => Promise<{ readonly page: Page; readonly context?: BrowserContext }>): Promise<{ ok: boolean; ms: number; error?: string }> {
		const started = this.#now();
		let opened: { readonly page: Page; readonly context?: BrowserContext } | undefined;
		let done = false;
		const cleanup = async (): Promise<void> => {
			const held = opened;
			opened = undefined;
			if (held === undefined) return;
			if (held.context !== undefined) this.#owned.delete(held.context);
			const closing = held.context !== undefined ? held.context.close() : held.page.close({ runBeforeUnload: false });
			await withSignal(closing, AbortSignal.timeout(5_000)).catch(() => undefined);
		};
		const run = (async (): Promise<boolean> => {
			opened = await open();
			// Opened after the check gave up: close it now, nobody else will before the reaper's grace.
			if (done) {
				await cleanup();
				return false;
			}
			return (await opened.page.evaluate(() => 1 + 1)) === 2;
		})();
		try {
			return { ok: await withSignal(run, AbortSignal.timeout(5_000)), ms: this.#now() - started };
		} catch (error) {
			return { ok: false, ms: this.#now() - started, error: message(error) };
		} finally {
			done = true;
			await cleanup();
		}
	}

	/** Close for good: fetch contexts, then the browser gracefully, then write the ledger. */
	async close(): Promise<void> {
		if (this.#state === "closed") return;
		this.#state = "closed";
		if (this.#reapTimer !== undefined) clearInterval(this.#reapTimer);
		this.#reapTimer = undefined;
		const browser = this.#browser;
		if (browser !== undefined) await this.#closeBrowser(browser);
		await this.#ledger.flush();
	}
}

/** Browserless's URL with its token, as the preview used to build it: the `launch` parameters stay as configured. */
export function browserEndpoint(url: string, token: string | undefined): string {
	const endpoint = new URL(url);
	if (token !== undefined && token !== "") endpoint.searchParams.set("token", token);
	return endpoint.toString();
}

function defaultAllowUrl(url: string): boolean {
	try {
		assertFetchableUrl(url);
		return true;
	} catch {
		return false;
	}
}

/** The ledger's key: the registrable domain (`www.ebay.com` and `ebay.com` are one site to a bot wall). */
export function domainOf(url: string): string {
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase();
	} catch {
		return url;
	}
	return getDomain(host) ?? host;
}
