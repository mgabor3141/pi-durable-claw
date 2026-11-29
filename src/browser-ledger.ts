import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * What the browser fallback learned about each site, so it does not keep knocking on a door that is shut. One egress
 * IP serves everything here, and a bot wall that sees retries raises its score for the IP, so a block is remembered
 * for a day and longer after each repeat; a flaky site (timeouts, 5xx) is left alone for minutes. A site that answers
 * (any 2xx, or a 404) clears its record.
 *
 * Kept per registrable domain (`www.ebay.com` and `ebay.com` are one site to a bot wall). The state is one small JSON
 * file; every attempt is also appended to a JSONL log, which is the measurement record.
 */
export type LedgerOutcome = "ok" | "http-error" | "blocked" | "challenge" | "error" | "timeout";

export interface DomainEntry {
	/** Blocks and challenges in a row. */
	blocks: number;
	/** Timeouts and errors in a row. */
	errors: number;
	/** Epoch ms until which the domain is not tried; 0: free. */
	until: number;
	last: LedgerOutcome;
	lastStatus?: number;
	lastAt: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** 1 day, 2, 4, 8, then 14 at most. */
export const BLOCK_BACKOFF = { base: DAY, cap: 14 * DAY } as const;
/** 10 minutes, 20, 40, ... 6 hours at most. */
export const ERROR_BACKOFF = { base: 10 * MINUTE, cap: 6 * HOUR } as const;

export type LedgerCheck = { readonly allowed: true } | { readonly allowed: false; readonly until: number; readonly last: LedgerOutcome };

export class DomainLedger {
	readonly #statePath: string;
	readonly #eventsPath: string;
	readonly #now: () => number;
	readonly #entries = new Map<string, DomainEntry>();
	#flushTimer: NodeJS.Timeout | undefined;
	#writing: Promise<void> = Promise.resolve();
	/** The event log's writes, one after another: its lines are in the order the attempts were recorded. */
	#logging: Promise<void> = Promise.resolve();

	constructor(statePath: string, eventsPath: string, now: () => number = Date.now) {
		this.#statePath = statePath;
		this.#eventsPath = eventsPath;
		this.#now = now;
	}

	/** Read the state file. A missing file is an empty ledger; a corrupt one is too, and is overwritten. */
	async load(): Promise<void> {
		let raw: string;
		try {
			raw = await readFile(this.#statePath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		try {
			for (const [domain, entry] of Object.entries(JSON.parse(raw) as Record<string, DomainEntry>)) {
				if (typeof entry?.until === "number") this.#entries.set(domain, entry);
			}
		} catch {
			// A torn or hand-edited file: start empty rather than refuse to start.
		}
	}

	check(domain: string): LedgerCheck {
		const entry = this.#entries.get(domain);
		if (entry === undefined || entry.until <= this.#now()) return { allowed: true };
		return { allowed: false, until: entry.until, last: entry.last };
	}

	/** Domains still cooling down. */
	cooling(): number {
		const now = this.#now();
		let count = 0;
		for (const entry of this.#entries.values()) if (entry.until > now) count += 1;
		return count;
	}

	entry(domain: string): DomainEntry | undefined {
		const entry = this.#entries.get(domain);
		return entry === undefined ? undefined : { ...entry };
	}

	record(domain: string, outcome: LedgerOutcome, meta: Readonly<Record<string, unknown>> = {}): DomainEntry {
		const now = this.#now();
		const entry = this.#entries.get(domain) ?? { blocks: 0, errors: 0, until: 0, last: "ok", lastAt: 0 };
		if (outcome === "ok" || outcome === "http-error") {
			entry.blocks = 0;
			entry.errors = 0;
			entry.until = 0;
		} else if (outcome === "blocked" || outcome === "challenge") {
			entry.blocks += 1;
			entry.errors = 0;
			entry.until = now + Math.min(BLOCK_BACKOFF.base * 2 ** (entry.blocks - 1), BLOCK_BACKOFF.cap);
		} else {
			entry.errors += 1;
			entry.until = now + Math.min(ERROR_BACKOFF.base * 2 ** (entry.errors - 1), ERROR_BACKOFF.cap);
		}
		entry.last = outcome;
		entry.lastAt = now;
		if (typeof meta.status === "number" && meta.status > 0) entry.lastStatus = meta.status;
		this.#entries.set(domain, entry);
		const line = JSON.stringify({ at: new Date(now).toISOString(), domain, outcome, ...(entry.until > 0 ? { until: new Date(entry.until).toISOString() } : {}), ...meta });
		this.#logging = this.#logging
			.then(() => mkdir(dirname(this.#eventsPath), { recursive: true }))
			.then(() => appendFile(this.#eventsPath, `${line}\n`))
			.catch(() => undefined);
		this.#scheduleFlush();
		return { ...entry };
	}

	/** Forget a domain: a deliberate retest after a change. */
	clear(domain: string): void {
		this.#entries.delete(domain);
		this.#scheduleFlush();
	}

	#scheduleFlush(): void {
		if (this.#flushTimer !== undefined) return;
		this.#flushTimer = setTimeout(() => {
			this.#flushTimer = undefined;
			void this.flush();
		}, 2_000);
		this.#flushTimer.unref();
	}

	/**
	 * Write the state now (atomically), once the event lines recorded so far are in the log. Entries with nothing left
	 * to remember are dropped.
	 */
	flush(): Promise<void> {
		if (this.#flushTimer !== undefined) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = undefined;
		}
		const logged = this.#logging;
		this.#writing = this.#writing.then(async () => {
			await logged;
			const now = this.#now();
			const kept = [...this.#entries].filter(([, entry]) => entry.until > now || entry.blocks > 0 || entry.errors > 0);
			await mkdir(dirname(this.#statePath), { recursive: true });
			const temporary = `${this.#statePath}.${String(process.pid)}.tmp`;
			await writeFile(temporary, JSON.stringify(Object.fromEntries(kept)));
			await rename(temporary, this.#statePath);
		}).catch(() => undefined);
		return this.#writing;
	}
}
