// The workspace's load as T3's machine load warnings (`pressure.ts`): its cgroup's memory and process limits, read
// through the environment, graded with T3's thresholds.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import { workspacePressure } from "../src/pressure.ts";

const MiB = 1024 ** 2;

/** A workspace whose files are `files`; a path it lacks is not found. */
function workspace(files: Record<string, string>) {
	return {
		files,
		readTextFile: async (path: string) =>
			files[path] === undefined ? { ok: false as const, error: { code: "not_found" as const, message: "no such file or directory" } } : { ok: true as const, value: files[path]! },
	};
}

function container(memoryMb: number, pids: number) {
	return workspace({
		"/proc/self/cgroup": "0::/\n",
		"/sys/fs/cgroup/memory.max": `${2048 * MiB}\n`,
		"/sys/fs/cgroup/memory.current": `${memoryMb * MiB}\n`,
		"/sys/fs/cgroup/memory.stat": `anon 1\nfile ${150 * MiB}\nshmem ${50 * MiB}\ninactive_file ${30 * MiB}\nactive_file ${120 * MiB}\n`,
		"/sys/fs/cgroup/pids.max": "256\n",
		"/sys/fs/cgroup/pids.current": `${pids}\n`,
	});
}

it("is calm with room to spare, and names no agent: a thread's share of the workspace is not known", async () => {
	const read = workspacePressure(container(900, 90), BACKGROUND_CONTEXT);
	expect(await read()).toEqual({ memory: "none", cpu: "none", io: "none", disk: "none", diskFreeBytes: null, heaviestAgents: [] });
});

it("grades the memory left under memory.max, page cache counted as free (`file` less `shmem`, which cannot be dropped)", async () => {
	const files = container(1800, 90);
	const read = workspacePressure(files, BACKGROUND_CONTEXT);
	// 1800 MiB used, 150 MiB of it files and 50 MiB of those shared memory: 348 of 2048 MiB left, 17%.
	expect((await read()).memory).toBe("none");
	// 1900 - 100: 248 MiB left, 12%: below 15%.
	files.files["/sys/fs/cgroup/memory.current"] = `${1900 * MiB}`;
	expect((await read()).memory).toBe("elevated");
	// 2000 - 100: 148 MiB left, 7%: below T3's 10%, where it calls memory short.
	files.files["/sys/fs/cgroup/memory.current"] = `${2000 * MiB}`;
	expect((await read()).memory).toBe("severe");
	// 218 MiB left, 10.6%: a level is left only a quarter above where it was entered (T3's disk rule), at 12.5%.
	files.files["/sys/fs/cgroup/memory.current"] = `${1930 * MiB}`;
	expect((await read()).memory).toBe("severe");
	files.files["/sys/fs/cgroup/memory.current"] = `${1880 * MiB}`;
	expect((await read()).memory, "268 MiB left, 13%").toBe("elevated");
	files.files["/sys/fs/cgroup/memory.current"] = `${1760 * MiB}`;
	expect((await read()).memory, "388 MiB left, 19%: past 18.75%").toBe("none");
});

it("counts the page cache in use as free too: the kernel drops it before memory runs out", async () => {
	const files = container(1900, 90);
	// Most of the cache recently read again: active, not inactive.
	files.files["/sys/fs/cgroup/memory.stat"] = `anon ${1300 * MiB}\nfile ${600 * MiB}\nshmem ${200 * MiB}\ninactive_file ${50 * MiB}\nactive_file ${550 * MiB}\n`;
	// 1900 - (600 - 200): 548 MiB left, 27%. Counting only inactive_file, 198 MiB (10%) would read as short.
	expect((await workspacePressure(files, BACKGROUND_CONTEXT)()).memory).toBe("none");
});

it("counts processes near pids.max as memory, the warning that says to stop the largest agent", async () => {
	const files = container(900, 200);
	const read = workspacePressure(files, BACKGROUND_CONTEXT);
	expect((await read()).memory, "56 of 256 left, 22%").toBe("none");
	files.files["/sys/fs/cgroup/pids.current"] = "220";
	expect((await read()).memory, "36 left, 14%: below 15%").toBe("elevated");
	files.files["/sys/fs/cgroup/pids.current"] = "246";
	expect((await read()).memory, "10 left, 4%: below 5%").toBe("severe");
	files.files["/sys/fs/cgroup/pids.current"] = "243";
	expect((await read()).memory, "13 left, 5.1%: held until 6.25%").toBe("severe");
	files.files["/sys/fs/cgroup/pids.current"] = "200";
	expect((await read()).memory).toBe("none");
});

it("reads the cgroup /proc/self/cgroup names, and is calm where nothing is limited", async () => {
	const files = workspace({
		"/proc/self/cgroup": "0::/docker/abc\n",
		"/sys/fs/cgroup/docker/abc/memory.max": "max\n",
		"/sys/fs/cgroup/docker/abc/memory.current": `${4000 * MiB}\n`,
		"/sys/fs/cgroup/docker/abc/memory.stat": "file 0\nshmem 0\n",
		"/sys/fs/cgroup/docker/abc/pids.max": "max\n",
		"/sys/fs/cgroup/docker/abc/pids.current": "5000\n",
	});
	expect((await workspacePressure(files, BACKGROUND_CONTEXT)()).memory).toBe("none");
});

it("fails, naming the file, where the workspace has no cgroup v2 to read (the bridge logs it)", async () => {
	const read = workspacePressure(workspace({ "/proc/self/cgroup": "12:memory:/docker/abc\n" }), BACKGROUND_CONTEXT);
	await expect(read()).rejects.toThrow("/proc/self/cgroup names no cgroup v2");
	const missing = workspacePressure(workspace({ "/proc/self/cgroup": "0::/\n" }), BACKGROUND_CONTEXT);
	await expect(missing()).rejects.toThrow("/sys/fs/cgroup/memory.max: no such file");
});
