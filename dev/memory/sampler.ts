// What the host process uses, read from outside it: `/proc` many times a second (a peak lasts seconds), and the
// inspector at a phase's end (the heap as the host's own memory log reports it, and what is left after a collection).
import { readFileSync } from "node:fs";

/** A reading of the process, in MB: all it has resident, the part that is its own (not files it maps), and its threads. */
export type Reading = { readonly rss: number; readonly anon: number; readonly threads: number };

export function readProcess(pid: number): Reading | undefined {
	let status: string;
	try {
		status = readFileSync(`/proc/${pid}/status`, "utf8");
	} catch {
		return undefined;
	}
	const field = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(status)?.[1] ?? 0);
	return { rss: field("VmRSS") / 1024, anon: field("RssAnon") / 1024, threads: field("Threads") };
}

/** A phase's readings: where it ended and the most it reached. */
export type PhaseReadings = { readonly end: Reading; readonly peak: Reading; readonly seconds: number };

export class Sampler {
	readonly #pid: number;
	readonly #timer: NodeJS.Timeout;
	#peak: Reading = { rss: 0, anon: 0, threads: 0 };
	#last: Reading = { rss: 0, anon: 0, threads: 0 };
	#since = performance.now();
	/** Every reading, for a chart: seconds since the start, then MB. */
	readonly series: { at: number; phase: string; rss: number; anon: number; threads: number }[] = [];
	#phase = "start";
	readonly #started = performance.now();

	constructor(pid: number, everyMs = 100) {
		this.#pid = pid;
		this.#timer = setInterval(() => this.#read(), everyMs);
	}

	#read(): void {
		const reading = readProcess(this.#pid);
		if (reading === undefined) return;
		this.#last = reading;
		this.#peak = { rss: Math.max(this.#peak.rss, reading.rss), anon: Math.max(this.#peak.anon, reading.anon), threads: Math.max(this.#peak.threads, reading.threads) };
		this.series.push({ at: Math.round((performance.now() - this.#started) / 100) / 10, phase: this.#phase, rss: Math.round(reading.rss), anon: Math.round(reading.anon), threads: reading.threads });
	}

	/** Name the phase that starts now. */
	begin(phase: string): void {
		this.#read();
		this.#phase = phase;
		this.#peak = this.#last;
		this.#since = performance.now();
	}

	/** The phase so far. */
	phase(): PhaseReadings {
		this.#read();
		return { end: this.#last, peak: this.#peak, seconds: (performance.now() - this.#since) / 1000 };
	}

	stop(): void {
		clearInterval(this.#timer);
	}
}

/** The heap as the host itself sees it, in MB (`process.memoryUsage()`). */
export type Heap = { readonly used: number; readonly total: number; readonly external: number; readonly arrayBuffers: number };

export type Inspector = {
	heap(): Promise<Heap>;
	/** A full collection, twice: what is in use afterwards is what the host holds. */
	collect(): Promise<void>;
	close(): void;
};

/** Attach to the host's inspector (it was started with `--inspect`). */
export async function attachInspector(port: number): Promise<Inspector> {
	const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { webSocketDebuggerUrl: string }[];
	const socket = new WebSocket(targets[0]!.webSocketDebuggerUrl);
	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("open", () => resolve(), { once: true });
		socket.addEventListener("error", () => reject(new Error("the inspector did not answer")), { once: true });
	});
	const waiting = new Map<number, (result: unknown) => void>();
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown };
		if (message.id !== undefined) {
			waiting.get(message.id)?.(message.result);
			waiting.delete(message.id);
		}
	});
	let next = 0;
	const send = (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
		new Promise((resolve) => {
			const id = ++next;
			waiting.set(id, resolve);
			socket.send(JSON.stringify({ id, method, params }));
		});
	const mb = (bytes: number) => bytes / 1e6;
	return {
		heap: async () => {
			const answer = (await send("Runtime.evaluate", { expression: "JSON.stringify(process.memoryUsage())", returnByValue: true })) as { result: { value: string } };
			const usage = JSON.parse(answer.result.value) as { heapUsed: number; heapTotal: number; external: number; arrayBuffers: number };
			return { used: mb(usage.heapUsed), total: mb(usage.heapTotal), external: mb(usage.external), arrayBuffers: mb(usage.arrayBuffers) };
		},
		collect: async () => {
			await send("HeapProfiler.collectGarbage");
			await send("HeapProfiler.collectGarbage");
		},
		close: () => socket.close(),
	};
}
