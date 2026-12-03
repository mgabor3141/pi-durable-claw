// What the host process uses, read from outside it: `/proc` many times a second (a peak lasts seconds), and the
// inspector at a phase's end (the heap as the host's own memory log reports it, and what is left after a collection).
// Processor time too: a phase lasts as long as its scenario waits, so only this shows what a change costs in work.
import { readFileSync } from "node:fs";

/**
 * A reading of the process: in MB, all it has resident and the part that is its own (not files it maps); its threads;
 * and the processor time it has used since it started, in seconds, all its threads together.
 */
export type Reading = { readonly rss: number; readonly anon: number; readonly threads: number; readonly cpu: number };

/** The unit of the times in `/proc/<pid>/stat`: a hundredth of a second on Linux, whatever the kernel's own tick. */
const TICKS_PER_SECOND = 100;

export function readProcess(pid: number): Reading | undefined {
	let status: string;
	let stat: string;
	try {
		status = readFileSync(`/proc/${pid}/status`, "utf8");
		stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch {
		return undefined;
	}
	const field = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(status)?.[1] ?? 0);
	// The fields after the command's name, which is in brackets and may hold spaces: the state is the first, the time
	// in user mode the twelfth and in the kernel the thirteenth.
	const times = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return { rss: field("VmRSS") / 1024, anon: field("RssAnon") / 1024, threads: field("Threads"), cpu: (Number(times[11]) + Number(times[12])) / TICKS_PER_SECOND };
}

/** The most a phase reached. */
type Peak = Pick<Reading, "rss" | "anon" | "threads">;
/** A phase's readings: where it ended, the most it reached, how long it took and the processor time it used. */
export type PhaseReadings = { readonly end: Reading; readonly peak: Peak; readonly seconds: number; readonly cpuSeconds: number };

export class Sampler {
	readonly #pid: number;
	readonly #timer: NodeJS.Timeout;
	#peak: Peak = { rss: 0, anon: 0, threads: 0 };
	#last: Reading = { rss: 0, anon: 0, threads: 0, cpu: 0 };
	#since = performance.now();
	/** The processor time the process had used when the phase began. */
	#cpuBefore = 0;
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
		this.#cpuBefore = this.#last.cpu;
	}

	/** The phase so far. */
	phase(): PhaseReadings {
		this.#read();
		return { end: this.#last, peak: this.#peak, seconds: (performance.now() - this.#since) / 1000, cpuSeconds: this.#last.cpu - this.#cpuBefore };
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
