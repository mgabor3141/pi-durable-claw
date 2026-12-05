import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { FileError, FileSystem, Result } from "@earendil-works/pi-durable/env";
import { notARegularFile, ownFileNotRead, ownFileTooLarge } from "./prompts.ts";
import { HostKeyUnknownError, RemoteExecutionEnv, acceptHostKey, connectSsh, scanHostKey, type Connection, type SshTarget } from "@earendil-works/pi-env";

/** The workspace's one user and its home, where the agent works: its files, AGENTS.md, skills, `~/.mcp.json`. */
export const WORKSPACE_USER = "agent";
export const WORKSPACE_HOME = "/home/agent";
/** The name the workspace's host key is kept under, whatever address reaches it. */
export const WORKSPACE_HOST_KEY_ALIAS = "claw-workspace";

/** Where the workspace container is and where the harness keeps its SSH material (never inside the workspace). */
export interface WorkspaceConfig {
	host: string;
	port: number;
	/** Holds `id_ed25519` and `known_hosts`. */
	sshDir: string;
}

/** The workspace: key-only sshd, non-root `agent`, reached over SSH with pi-env. */
export function workspaceTarget(config: WorkspaceConfig): SshTarget {
	return {
		host: config.host,
		port: config.port,
		user: WORKSPACE_USER,
		identityFile: join(config.sshDir, "id_ed25519"),
		knownHostsFile: join(config.sshDir, "known_hosts"),
		hostKeyAlias: WORKSPACE_HOST_KEY_ALIAS,
	};
}

/** Generate the harness's keypair on first use; with `publishDir`, copy the public key there for the workspace. */
export function ensureKeypair(sshDir: string, publishDir?: string): void {
	mkdirSync(sshDir, { recursive: true, mode: 0o700 });
	const key = join(sshDir, "id_ed25519");
	if (!existsSync(key)) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "claw-harness", "-f", key]);
	if (publishDir !== undefined) {
		mkdirSync(publishDir, { recursive: true });
		copyFileSync(`${key}.pub`, join(publishDir, "id_ed25519.pub"));
	}
}

export type WorkspaceConnection = { connection: Connection; remote: { home: string; platform: string; arch: string } };

/**
 * Connect once and deploy pi-env's daemon. The host key is accepted on first use (scan + accept, kept in `sshDir`);
 * a CHANGED key is never accepted. Retries while the workspace is still starting.
 */
export async function connectWorkspace(config: WorkspaceConfig, timeoutMs = 60_000): Promise<WorkspaceConnection> {
	const target = workspaceTarget(config);
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			return await connectSsh(target);
		} catch (error) {
			if (error instanceof HostKeyUnknownError) {
				await acceptHostKey(target, (await scanHostKey(target)).lines);
				continue;
			}
			if (Date.now() > deadline || (error as Error).name === "HostKeyChangedError") throw error;
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}
	}
}

/** The workspace as a pi-durable ExecutionEnv: the agent's files and bash, over SSH. */
export function workspaceEnv(connection: Connection, cwd = "/home/agent"): RemoteExecutionEnv {
	return new RemoteExecutionEnv({ connection, id: "pi-env:claw-workspace", cwd });
}

/** The largest workspace file the harness reads for itself: far more than a `~/.mcp.json`, an AGENTS.md or a SKILL.md
 * needs, and little enough that reading it costs the harness nothing. */
export const OWN_FILE_MAX_BYTES = 1024 * 1024;
/** How long such a read may take: a megabyte over a slow SSH link, with room to spare. For `~/.mcp.json`, read before
 * every model request. */
export const OWN_FILE_TIMEOUT_MS = 10_000;
/** For AGENTS.md and a SKILL.md: as long as pi-env waits for a silent workspace (`SILENCE_LIMIT_MS`) before it drops
 * the connection. A thread whose prompt is rendered without them goes on without the user's rules, so a slow workspace
 * is waited for, as it was before reads had a limit. */
export const PROMPT_FILE_TIMEOUT_MS = 30_000;

/**
 * The text of a workspace file the harness reads for itself (`~/.mcp.json`, AGENTS.md, a SKILL.md): an ordinary file of
 * at most `OWN_FILE_MAX_BYTES`, read within `timeoutMs`, else a failure, as `readTextFile`'s are (`not_found`
 * for none). The workspace is the agent's, so the path may name a FIFO nobody writes to, a device without end, or
 * gigabytes; read whole, such a file would hold every thread's model request, or the harness's start. The file is
 * opened once and its kind and size are those of the opened file: pi-env opens without waiting for a FIFO's writer,
 * and refuses what is not a regular file (`invalid`). A read past its limit goes on until the daemon answers; while
 * it does, a read of the same path through the same `files` fails at once (`overdueReads`).
 */
export async function readOwnFile(files: Pick<FileSystem, "openBinaryReader">, path: string, context: Context, timeoutMs = OWN_FILE_TIMEOUT_MS): Promise<Result<string, { code: string; message: string }>> {
	const notRead = { ok: false, error: { code: "unknown", message: ownFileNotRead(timeoutMs / 1000) } } as const;
	const overdue = overdueReads.get(files) ?? new Set<string>();
	overdueReads.set(files, overdue);
	if (overdue.has(path)) return notRead;
	const read = async (): Promise<Result<string, { code: string; message: string }>> => {
		const opened = await files.openBinaryReader(path, undefined, context);
		if (!opened.ok) return opened;
		try {
			const info = await opened.value.info(context);
			if (!info.ok) return info;
			if (info.value.size > OWN_FILE_MAX_BYTES) return { ok: false, error: { code: "invalid", message: ownFileTooLarge(info.value.size, OWN_FILE_MAX_BYTES) } };
			const bytes = await opened.value.read(0, info.value.size, context);
			// `ignoreBOM`: the text as `readTextFile` gives it, a byte-order mark included.
			return bytes.ok ? { ok: true, value: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.value) } : bytes;
		} finally {
			await opened.value.close(context);
		}
	};
	const reading = read();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<Result<string, { code: string; message: string }>>((resolve) => {
		timer = setTimeout(() => {
			overdue.add(path);
			const ended = () => overdue.delete(path);
			reading.then(ended, ended);
			resolve(notRead);
		}, timeoutMs);
	});
	try {
		return await Promise.race([reading, late]);
	} finally {
		clearTimeout(timer);
	}
}

/** By the object read through (`files`), the paths whose read outlived its limit and has not ended (a hung network mount
 * under the file): the harness checks `~/.mcp.json` before every model request, and each check would otherwise leave
 * one more request stuck in the daemon, and one more open file, until the connection restarts. `~/.mcp.json` is read
 * through one object for the harness's life (`host.ts`), so this holds there. AGENTS.md and a SKILL.md are read through
 * the `env` pi-durable builds anew for each request, so a read of them is never refused here; that is right for them:
 * they are read once for a prompt, and refused there the thread would run without the user's rules. */
const overdueReads = new WeakMap<object, Set<string>>();

/** The most `read` or `summarize` takes of a file whose size is unknown (0, as for a file in /proc or /sys, which may
 * never end): more than such a file holds, and little enough to hold in the harness's memory. */
export const UNKNOWN_SIZE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The bytes of a file the agent asked `read` or `summarize` for (`shown`: the path as the agent wrote it), read through
 * the one file pi-env opened (without waiting for a FIFO's writer), so its kind and size are those of what is read. A
 * device, a FIFO or a socket would be read without end, into the harness's memory: refused by name. As pi's `read`
 * reads (`readLocalFileChunks`): a regular file up to its size when opened, one of size 0 until its end, here at most
 * `UNKNOWN_SIZE_MAX_BYTES`. `bytes` is `undefined` when the file has more than `max` (or that cap): by its size, before
 * any read, or by what came.
 */
export async function readRegularFile(files: Pick<FileSystem, "openBinaryReader">, path: string, shown: string, max: number, context: Context): Promise<Result<{ size: number; bytes: Uint8Array | undefined }, FileError>> {
	const opened = await files.openBinaryReader(path, undefined, context);
	if (!opened.ok) {
		if (opened.error.code === "invalid") throw new Error(notARegularFile(shown));
		return opened;
	}
	try {
		const info = await opened.value.info(context);
		if (!info.ok) return info;
		const size = info.value.size;
		if (size > max) return { ok: true, value: { size, bytes: undefined } };
		if (size > 0) {
			const bytes = await opened.value.read(0, size, context);
			return bytes.ok ? { ok: true, value: { size, bytes: bytes.value } } : bytes;
		}
		// Unknown size: one read after another, as pi's `read` reads. A file in /proc gives about a page for each read, and
		// reads sent ahead at later offsets make the kernel write the file out again from its start, each time.
		const cap = Math.min(max, UNKNOWN_SIZE_MAX_BYTES);
		const chunks: Uint8Array[] = [];
		let total = 0;
		while (total <= cap) {
			const part = await opened.value.read(total, 256 * 1024, context);
			if (!part.ok) return part;
			if (part.value.length === 0) break;
			chunks.push(part.value);
			total += part.value.length;
		}
		return { ok: true, value: { size, bytes: total > cap ? undefined : Buffer.concat(chunks, total) } };
	} finally {
		await opened.value.close(context);
	}
}
