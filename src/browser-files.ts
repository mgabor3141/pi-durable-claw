import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { browserAttachNotAFile, browserAttachTooLarge, browserAttachTooMuch } from "./prompts.ts";

/**
 * The browser's files and the workspace's. The browser runs in another container (Browserless), and the harness's own
 * disk holds its keys: a file the agent attaches is read from the workspace through the call's environment and handed
 * to the page as bytes, never as a path. Playwright's path form would name a file on the harness, or, for a browser
 * elsewhere, one Playwright reads from the harness's disk and sends.
 */

/** The workspace a call reads and writes files in: the call's environment, and the call's context for it. */
export interface WorkspaceFiles {
	readonly env: ExecutionEnv;
	readonly context: Context;
}

/**
 * The most one attached file and one call's files may weigh. Each file is held whole on its way: read from the
 * workspace (once), turned into base64 by Playwright (a third more), and put into the DevTools message to the page (that
 * again), so a call costs the harness four to five times its files for a moment. 25 MB in all is about 120 MB at the
 * peak, which the harness takes beside its usual 300 MB; Playwright's own limit for bytes is 50 MB.
 */
export const MAX_ATTACH_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACH_BYTES = 25 * 1024 * 1024;

/** A file as Playwright gives it to a page: its name, its type (empty: Playwright's guess from the name), its bytes. */
export interface AttachedFile {
	readonly name: string;
	readonly mimeType: string;
	readonly buffer: Buffer;
}

/** The files at these workspace paths, read through the environment, after their sizes are checked against the limits. */
export async function readAttachments(workspace: WorkspaceFiles, paths: readonly string[]): Promise<AttachedFile[]> {
	const { env, context } = workspace;
	const found: { path: string; size: number }[] = [];
	for (const given of paths) {
		const path = value(await env.absolutePath(given, context), given);
		const info = value(await env.fileInfo(path, context), given);
		if (info.kind !== "file") throw new Error(browserAttachNotAFile(given));
		if (info.size > MAX_ATTACH_FILE_BYTES) throw new Error(browserAttachTooLarge(given, info.size, MAX_ATTACH_FILE_BYTES));
		found.push({ path, size: info.size });
	}
	const total = found.reduce((sum, file) => sum + file.size, 0);
	if (total > MAX_ATTACH_BYTES) throw new Error(browserAttachTooMuch(total, MAX_ATTACH_BYTES));
	const files: AttachedFile[] = [];
	for (const [index, file] of found.entries()) {
		const bytes = value(await env.readBinaryFile(file.path, context), paths[index]!);
		// Read whole after the check: a file that grew in between is still held to the limit.
		if (bytes.length > MAX_ATTACH_FILE_BYTES) throw new Error(browserAttachTooLarge(paths[index]!, bytes.length, MAX_ATTACH_FILE_BYTES));
		files.push({ name: file.path.slice(file.path.lastIndexOf("/") + 1), mimeType: "", buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
	}
	const read = files.reduce((sum, file) => sum + file.buffer.length, 0);
	if (read > MAX_ATTACH_BYTES) throw new Error(browserAttachTooMuch(read, MAX_ATTACH_BYTES));
	return files;
}

/** An environment's answer, or its failure as an error that names the path the agent gave. */
function value<T>(result: { ok: true; value: T } | { ok: false; error: Error }, path: string): T {
	if (!result.ok) throw new Error(`${path}: ${result.error.message}`);
	return result.value;
}
