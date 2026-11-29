import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BLOCK_BACKOFF, DomainLedger, ERROR_BACKOFF } from "../src/browser-ledger.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("the per-site ledger", () => {
	let dir: string;
	let now: number;
	let ledger: DomainLedger;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "claw-ledger-"));
		now = Date.parse("2026-11-23T12:00:00Z");
		ledger = new DomainLedger(join(dir, "state", "ledger.json"), join(dir, "events", "fetch.jsonl"), () => now);
	});

	afterEach(async () => {
		// The log is written behind each record: let it finish before its folder goes.
		await ledger.flush();
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	it("leaves a blocked site alone for a day, then two, four, and at most fourteen", () => {
		expect(BLOCK_BACKOFF.base).toBe(DAY);
		const waits: number[] = [];
		for (let attempt = 0; attempt < 6; attempt += 1) {
			const entry = ledger.record("ebay.com", attempt % 2 === 0 ? "blocked" : "challenge");
			waits.push((entry.until - now) / DAY);
			now = entry.until;
		}
		expect(waits).toEqual([1, 2, 4, 8, 14, 14]);
	});

	it("is closed while cooling down, and open again after", () => {
		ledger.record("g2.com", "challenge", { status: 403, vendor: "cloudflare" });
		const check = ledger.check("g2.com");
		expect(check).toEqual({ allowed: false, until: now + DAY, last: "challenge" });
		expect(ledger.cooling()).toBe(1);
		now += DAY;
		expect(ledger.check("g2.com")).toEqual({ allowed: true });
		expect(ledger.cooling()).toBe(0);
		expect(ledger.check("example.com")).toEqual({ allowed: true });
	});

	it("backs off a flaky site for minutes, not days, and an answer clears everything", () => {
		const first = ledger.record("slow.example", "timeout");
		expect(first.until - now).toBe(ERROR_BACKOFF.base);
		const second = ledger.record("slow.example", "error");
		expect(second.until - now).toBe(2 * ERROR_BACKOFF.base);
		for (let index = 0; index < 10; index += 1) ledger.record("slow.example", "error");
		expect(ledger.entry("slow.example")!.until - now).toBe(ERROR_BACKOFF.cap);
		// A 404 is an answer: the site is reachable.
		const answered = ledger.record("slow.example", "http-error", { status: 404 });
		expect(answered).toMatchObject({ blocks: 0, errors: 0, until: 0, last: "http-error", lastStatus: 404 });
		expect(ledger.check("slow.example")).toEqual({ allowed: true });
	});

	it("a success between blocks starts the backoff over", () => {
		ledger.record("adidas.com", "blocked");
		ledger.record("adidas.com", "blocked");
		ledger.record("adidas.com", "ok");
		expect(ledger.record("adidas.com", "blocked").until - now).toBe(DAY);
	});

	it("keeps its state across a restart, drops what it no longer needs, and logs every attempt", async () => {
		ledger.record("hermes.com", "challenge", { vendor: "datadome", config: "test" });
		ledger.record("example.com", "ok", { chars: 1234 });
		await ledger.flush();
		const saved = JSON.parse(await readFile(join(dir, "state", "ledger.json"), "utf8")) as Record<string, unknown>;
		expect(Object.keys(saved)).toEqual(["hermes.com"]);

		const reopened = new DomainLedger(join(dir, "state", "ledger.json"), join(dir, "events", "fetch.jsonl"), () => now);
		await reopened.load();
		expect(reopened.check("hermes.com")).toMatchObject({ allowed: false, last: "challenge" });

		// The flush above waited for the log: the lines are there, in the order the attempts were recorded.
		const lines = (await readFile(join(dir, "events", "fetch.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(lines).toEqual([
			{ at: "2026-11-23T12:00:00.000Z", domain: "hermes.com", outcome: "challenge", until: "2026-11-24T12:00:00.000Z", vendor: "datadome", config: "test" },
			{ at: "2026-11-23T12:00:00.000Z", domain: "example.com", outcome: "ok", chars: 1234 },
		]);
	});

	it("logs attempts in the order they were recorded, however fast they come", async () => {
		const domains = Array.from({ length: 60 }, (_, index) => `site${String(index)}.example`);
		for (const domain of domains) ledger.record(domain, "ok");
		await ledger.flush();
		const logged = (await readFile(join(dir, "events", "fetch.jsonl"), "utf8")).trim().split("\n").map((line) => (JSON.parse(line) as { domain: string }).domain);
		expect(logged).toEqual(domains);
	});

	it("clear forgets a site; a missing or torn state file is an empty ledger", async () => {
		ledger.record("etsy.com", "blocked");
		ledger.clear("etsy.com");
		expect(ledger.check("etsy.com")).toEqual({ allowed: true });
		await ledger.flush();

		const missing = new DomainLedger(join(dir, "none.json"), join(dir, "events.jsonl"));
		await missing.load();
		expect(missing.cooling()).toBe(0);

		const { writeFile } = await import("node:fs/promises");
		await writeFile(join(dir, "torn.json"), "{\"etsy.com\": {\"until\":");
		const torn = new DomainLedger(join(dir, "torn.json"), join(dir, "events.jsonl"));
		await torn.load();
		expect(torn.cooling()).toBe(0);
	});
});
