// The workspace's load, for T3's machine load warnings (the bridge's `hostPressure`). T3 reads its own machine; the
// agent's commands run in the workspace container, whose limits are what runs out: its cgroup's memory.max and
// pids.max (a container that has used up its processes starts nothing, a shell included). Read through the
// environment, as every workspace file is. No PSI, load average or disk is read here, so CPU, storage waits and disk
// stay calm.
import type { Context } from "@earendil-works/chord/context";
import type { HostPressure, HostPressureLevel } from "@mgabor3141/pi-durable-t3";

/** What is read of the workspace: `readTextFile` of its `ExecutionEnv`. */
export type WorkspaceFiles = {
	readTextFile(path: string, context: Context): Promise<{ readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: { readonly message: string } }>;
};

const RANK = { none: 0, elevated: 1, severe: 2 } as const;
// T3 grades memory by how long work stalls for it (PSI), which this container's cgroup does not report, so the share
// left is graded instead, on lines that are claw's: severe below 10% (where T3 starts to count stalls of the whole
// machine, `SHORT_MEMORY_SHARE`), elevated below 15%. Processes take T3's rule for disk space (`diskLevel`), the one
// T3 has for what is left of a fixed size: elevated below 15%, severe below 5%. Both leave a level only a quarter
// above where it was entered, as T3's disk rule does, so it does not flicker.
const MEMORY_SHARES = { elevated: 0.15, severe: 0.1 } as const;
const PROCESS_SHARES = { elevated: 0.15, severe: 0.05 } as const;
const EXIT_FACTOR = 1.25;

function shareLevel(previous: HostPressureLevel, free: number, total: number, shares: { readonly elevated: number; readonly severe: number }): HostPressureLevel {
	const below = (level: "elevated" | "severe") => free < total * shares[level] * (RANK[previous] >= RANK[level] ? EXIT_FACTOR : 1);
	if (below("severe")) return "severe";
	return below("elevated") ? "elevated" : "none";
}

/**
 * Reads the workspace's cgroup (the one `/proc/self/cgroup` names, as T3 finds its own) at each call. Memory is what
 * is left under memory.max, the page cache (`file` less `shmem`) counted as free; processes are what is left under pids.max. Both are `memory`: T3 has no kind for processes, and its warning for
 * memory ("Stopping the largest agent helps the rest") is the one that fits. An unlimited one is calm. A workspace
 * without cgroup v2, or a file that cannot be read, fails the call, which the bridge logs.
 */
export function workspacePressure(files: WorkspaceFiles, context: Context): () => Promise<HostPressure> {
	let memory: HostPressureLevel = "none";
	let processes: HostPressureLevel = "none";
	const read = async (path: string): Promise<string> => {
		const result = await files.readTextFile(path, context);
		if (!result.ok) throw new Error(`${path}: ${result.error.message}`);
		return result.value;
	};
	const number = (path: string, text: string): number => {
		const value = Number(text.trim());
		if (text.trim() === "" || !Number.isFinite(value)) throw new Error(`${path}: not a number: ${JSON.stringify(text.trim())}`);
		return value;
	};
	const limit = async (path: string): Promise<number | null> => {
		const text = await read(path);
		return text.trim() === "max" ? null : number(path, text);
	};
	const count = async (path: string): Promise<number> => number(path, await read(path));
	return async () => {
		const path = /^0::(\/.*)$/m.exec(await read("/proc/self/cgroup"))?.[1];
		if (path === undefined) throw new Error("/proc/self/cgroup names no cgroup v2");
		const cgroup = `/sys/fs/cgroup${path.replace(/\/$/, "")}`;
		const memoryMax = await limit(`${cgroup}/memory.max`);
		if (memoryMax === null) memory = "none";
		else {
			const current = await count(`${cgroup}/memory.current`);
			// The page cache, which the kernel drops before memory runs out, less shared memory (tmpfs and the like), which
			// it cannot drop: closer to the kernel's MemAvailable than T3's `inactive_file` alone, since a file read twice
			// is active cache and would count as used, and without PSI the share left is all this grades.
			const stat = await read(`${cgroup}/memory.stat`);
			const field = (name: string) => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);
			const reclaimable = Math.max(0, field("file") - field("shmem"));
			memory = shareLevel(memory, memoryMax - (current - reclaimable), memoryMax, MEMORY_SHARES);
		}
		const pidsMax = await limit(`${cgroup}/pids.max`);
		processes = pidsMax === null ? "none" : shareLevel(processes, pidsMax - (await count(`${cgroup}/pids.current`)), pidsMax, PROCESS_SHARES);
		return { memory: RANK[processes] > RANK[memory] ? processes : memory, cpu: "none", io: "none", disk: "none", diskFreeBytes: null, heaviestAgents: [] };
	};
}
