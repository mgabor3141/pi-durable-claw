import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { CDPSession, Download, Page } from "playwright-core";
import { BROWSER_DOWNLOAD_ERRORS, MAX_ATTACH_FILE_MB, MAX_ATTACH_MB, MAX_DOWNLOAD_FILES, MAX_DOWNLOAD_MB, MAX_DOWNLOADS_MB, browserAttachNotAFile, browserAttachTooLarge, browserAttachTooMuch } from "./prompts.ts";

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
export const MAX_ATTACH_FILE_BYTES = MAX_ATTACH_FILE_MB * 1024 * 1024;
export const MAX_ATTACH_BYTES = MAX_ATTACH_MB * 1024 * 1024;

/** A file as Playwright gives it to a page: its name, its type (empty: Playwright's guess from the name), its bytes. */
export interface AttachedFile {
	readonly name: string;
	readonly mimeType: string;
	readonly buffer: Buffer;
}

/** The files at these workspace paths, read through the environment, after their sizes are checked against the limits. */
export async function readAttachments(workspace: WorkspaceFiles, paths: readonly string[]): Promise<AttachedFile[]> {
	const { env, context } = workspace;
	const found: { path: string; name: string; size: number }[] = [];
	for (const given of paths) {
		const named = value(await env.absolutePath(given, context), given);
		// A link is attached as the file it names, under its own name: the environments look at the link itself.
		let info = value(await env.fileInfo(named, context), given);
		const path = info.kind === "symlink" ? value(await env.canonicalPath(named, context), given) : named;
		if (path !== named) info = value(await env.fileInfo(path, context), given);
		if (info.kind !== "file") throw new Error(browserAttachNotAFile(given));
		if (info.size > MAX_ATTACH_FILE_BYTES) throw new Error(browserAttachTooLarge(given, info.size, MAX_ATTACH_FILE_BYTES));
		found.push({ path, name: named.slice(named.lastIndexOf("/") + 1), size: info.size });
	}
	const total = found.reduce((sum, file) => sum + file.size, 0);
	if (total > MAX_ATTACH_BYTES) throw new Error(browserAttachTooMuch(total, MAX_ATTACH_BYTES));
	const files: AttachedFile[] = [];
	for (const [index, file] of found.entries()) {
		const given = paths[index]!;
		// The file as opened, and no more of it than the limit allows: one that grew since its size was checked is refused
		// without being held, and what is not a regular file (a FIFO, which has no end) cannot be opened.
		const reader = value(await env.openBinaryReader(file.path, undefined, context), given);
		let bytes: Uint8Array;
		try {
			const size = value(await reader.info(context), given).size;
			if (size > MAX_ATTACH_FILE_BYTES) throw new Error(browserAttachTooLarge(given, size, MAX_ATTACH_FILE_BYTES));
			bytes = value(await reader.read(0, MAX_ATTACH_FILE_BYTES + 1, context), given);
		} finally {
			await reader.close(context);
		}
		if (bytes.length > MAX_ATTACH_FILE_BYTES) throw new Error(browserAttachTooLarge(given, bytes.length, MAX_ATTACH_FILE_BYTES));
		files.push({ name: file.name, mimeType: "", buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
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

/**
 * The most one download may weigh. It is never held whole: it goes from the browser to the workspace a megabyte at a
 * time. What bounds it is the workspace's disk and the call's minute, in which it must arrive.
 */
export const MAX_DOWNLOAD_BYTES = MAX_DOWNLOAD_MB * 1024 * 1024;
/**
 * The most one call saves: a page can download any number of files without a click (thirty hidden frames), and the
 * workspace's disk is the user's.
 */
export const MAX_DOWNLOADS_BYTES = MAX_DOWNLOADS_MB * 1024 * 1024;
/** One read of a download from the browser, and one write of it to the workspace. */
const DOWNLOAD_CHUNK_BYTES = 1024 * 1024;
/** How long past the deadline a call waits for its downloads to say that they were late. */
const FINISH_GRACE_MS = 1_000;
/** How long a response taken as the browser's own download waits for the browser to announce it, with its name. */
export const DOWNLOAD_EVENT_MS = 2_000;
/** Where downloads go when the call names no folder. */
export const DEFAULT_DOWNLOAD_FOLDER = "~/Downloads";
/** The longest media type and address a download is told with, in characters. */
const MAX_TYPE_CHARS = 100;
const MAX_URL_CHARS = 2_000;
/** The longest name a download is saved under, in characters; a longer one keeps its end (the extension). */
const MAX_NAME_CHARS = 120;

/** A download as the model is told of it: where it came from, and where it is or why it is not. */
export interface DownloadOutcome {
	/** The address the file came from (a `data:` address is cut short). */
	readonly url: string;
	/** The name it is saved under, or would have been. */
	readonly name: string;
	/** Where it is in the workspace, when it was saved. */
	readonly path?: string;
	readonly bytes?: number;
	/** The type the server gave, when it gave one. */
	readonly type?: string;
	/** Why it was not saved. */
	readonly error?: string;
}

/**
 * The types a browser does not show as a page, which it downloads. Only these and responses marked `attachment` are
 * taken as they arrive: a response taken here is never shown, so a type the browser would show is left alone. A
 * download of another type (a link with a `download` attribute) is the browser's, and `DownloadCatcher` takes that one
 * from the browser instead.
 */
const DOWNLOADED_TYPES = new Set([
	"application/octet-stream",
	"application/zip",
	"application/x-zip-compressed",
	"application/gzip",
	"application/x-gzip",
	"application/x-tar",
	"application/x-bzip2",
	"application/x-xz",
	"application/x-7z-compressed",
	"application/vnd.rar",
	"application/x-rar-compressed",
	"application/java-archive",
	"application/x-msdownload",
	"application/msword",
	"application/vnd.ms-excel",
	"application/vnd.ms-powerpoint",
	"application/x-iso9660-image",
	"application/x-apple-diskimage",
	"application/vnd.android.package-archive",
	"application/x-debian-package",
	"application/x-rpm",
]);
const DOWNLOADED_TYPE_PREFIXES = ["application/vnd.openxmlformats-officedocument.", "application/vnd.oasis.opendocument."];

/** Whether a response to a page's navigation is a file to save rather than a page to show. */
export function isDownload(status: number, headers: Readonly<Record<string, string>>): boolean {
	if (status < 200 || status >= 300 || status === 204 || status === 205) return false;
	if (/^\s*attachment\s*(;|$)/iu.test(headers["content-disposition"] ?? "")) return true;
	const type = mediaType(headers["content-type"]);
	return type !== undefined && (DOWNLOADED_TYPES.has(type) || DOWNLOADED_TYPE_PREFIXES.some((prefix) => type.startsWith(prefix)));
}

/** An address as the model is told it: a `data:` one is the file itself, and any is cut to a length. */
function toldUrl(url: string): string {
	if (url.startsWith("data:")) return `${url.slice(0, 60)}…`;
	return url.length > MAX_URL_CHARS ? `${url.slice(0, MAX_URL_CHARS)}…` : url;
}

/** A header's media type, if it is one: the server's text goes to the model, so nothing but a type is kept. */
function mediaType(header: string | undefined): string | undefined {
	const type = header?.split(";")[0]?.trim().toLowerCase();
	return type !== undefined && type.length <= MAX_TYPE_CHARS && /^[a-z0-9][a-z0-9.+_-]*\/[a-z0-9][a-z0-9.+_-]*$/u.test(type) ? type : undefined;
}

/**
 * The name a server or a page asks for (Content-Disposition's `filename*` or `filename`, or the address's last part),
 * made safe to save under in one folder: no folder in it, no control characters, not hidden, not empty, not too long.
 * The name is the other side's choice, so it is data: a name that tries to leave the folder (`../../.ssh/x`) keeps only
 * its last part.
 */
export function downloadName(disposition: string | undefined, url: string, suggested?: string): string {
	const fromHeader = dispositionName(disposition);
	let raw = fromHeader ?? suggested;
	if (raw === undefined || raw === "") {
		try {
			const path = new URL(url).pathname;
			raw = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
		} catch {
			raw = "";
		}
	}
	// The last part of any path, with either separator.
	let name = raw.slice(Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\")) + 1);
	name = name.replace(/[\u0000-\u001f\u007f]/gu, "_").trim();
	// Not hidden, not "." or "..", and no trailing dots or spaces (which some systems drop).
	name = name.replace(/^[.\s]+/u, "").replace(/[.\s]+$/u, "");
	if (name === "") name = "download";
	if (name.length > MAX_NAME_CHARS) {
		const dot = name.lastIndexOf(".");
		const extension = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
		name = name.slice(0, MAX_NAME_CHARS - extension.length) + extension;
	}
	return name;
}

/** The file name a Content-Disposition header gives: RFC 6266's `filename*` (RFC 8187) before `filename`. */
function dispositionName(header: string | undefined): string | undefined {
	if (header === undefined) return undefined;
	const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/iu.exec(header);
	if (extended !== null) {
		try {
			const bytes = Buffer.from(extended[2]!.trim().replace(/%([0-9a-f]{2})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), "latin1");
			return new TextDecoder(extended[1]!.trim().toLowerCase() === "iso-8859-1" ? "latin1" : "utf-8").decode(bytes);
		} catch {
			// A malformed extended name: the plain one, if any.
		}
	}
	const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/iu.exec(header);
	if (plain === null) return undefined;
	return plain[1] !== undefined ? plain[1].replace(/\\(.)/gu, "$1") : plain[2]!.trim();
}

/** A source of a download's bytes, read a piece at a time; `undefined` at the end. */
type Pieces = () => Promise<Uint8Array | undefined>;

/**
 * The downloads being written now, by every call, as the paths they will have. A name is found free at the start of a
 * download and taken at its end: two calls at once (two pages of one script) saving the same name into one folder would
 * otherwise both find it free, and one file would replace the other.
 */
const WRITING = new Set<string>();

/** A download that did not finish: the reason is the model's to read. */
class DownloadFailure extends Error {}

/**
 * Where one call's downloads go: a folder of the workspace, made at the first download. Names are kept apart: a name
 * already in the folder, or being written by another download of any call, gets " (2)", " (3)", …; a file is written under a
 * hidden name of its own and renamed when it is whole, so a download that fails leaves nothing behind and none is seen
 * half written.
 */
export class DownloadFolder {
	readonly #workspace: WorkspaceFiles;
	readonly #given: string;
	#path: Promise<string> | undefined;
	/** The files the call began to save, and the bytes it holds of them, against the limits of one call. */
	#files = 0;
	#bytes = 0;

	constructor(workspace: WorkspaceFiles, folder: string = DEFAULT_DOWNLOAD_FOLDER) {
		this.#workspace = workspace;
		this.#given = folder;
	}

	/** Save the pieces under the name (or the first free one like it); the outcome says where, or why not. */
	async save(source: { url: string; name: string; type?: string; length?: number }, pieces: Pieces, deadline: number): Promise<DownloadOutcome> {
		const { env, context } = this.#workspace;
		const url = toldUrl(source.url);
		const told = { url, name: source.name, ...(source.type === undefined ? {} : { type: source.type }) };
		if (source.length !== undefined && source.length > MAX_DOWNLOAD_BYTES) return { ...told, error: BROWSER_DOWNLOAD_ERRORS.tooLarge(source.length, MAX_DOWNLOAD_BYTES, false) };
		if (this.#files >= MAX_DOWNLOAD_FILES) return { ...told, error: BROWSER_DOWNLOAD_ERRORS.tooMany(MAX_DOWNLOAD_FILES) };
		if (source.length !== undefined && this.#bytes + source.length > MAX_DOWNLOADS_BYTES) return { ...told, error: BROWSER_DOWNLOAD_ERRORS.tooMuch(MAX_DOWNLOADS_BYTES) };
		this.#files += 1;
		let partial: string | undefined;
		let held: string | undefined;
		let bytes = 0;
		try {
			const folder = await this.#folder();
			const name = await this.#free(folder, source.name);
			held = `${folder}/${name}`;
			partial = `${folder}/.${name}.${Math.random().toString(36).slice(2, 10)}.part`;
			let first = true;
			for (;;) {
				const piece = await beforeDeadline(pieces(), deadline);
				if (piece === undefined) break;
				bytes += piece.length;
				this.#bytes += piece.length;
				if (bytes > MAX_DOWNLOAD_BYTES) throw new DownloadFailure(BROWSER_DOWNLOAD_ERRORS.tooLarge(bytes, MAX_DOWNLOAD_BYTES, true));
				if (this.#bytes > MAX_DOWNLOADS_BYTES) throw new DownloadFailure(BROWSER_DOWNLOAD_ERRORS.tooMuch(MAX_DOWNLOADS_BYTES));
				written(first ? await env.writeFile(partial, piece, context) : await env.appendFile(partial, piece, context));
				first = false;
			}
			if (first) written(await env.writeFile(partial, new Uint8Array(0), context));
			const path = `${folder}/${name}`;
			written(await env.renameFile(partial, path, context));
			partial = undefined;
			return { ...told, name, path, bytes };
		} catch (error) {
			// Nothing of it is kept: its bytes are the call's to use again.
			this.#bytes -= bytes;
			return { ...told, error: error instanceof DownloadFailure ? error.message : BROWSER_DOWNLOAD_ERRORS.unsaved(error instanceof Error ? error.message : String(error)) };
		} finally {
			// Also when the thread was stopped: an aborted context makes every file operation fail, the cleanup too.
			if (partial !== undefined) await env.remove(partial, { force: true }, withoutAbortSignal(context)).catch(() => undefined);
			if (held !== undefined) WRITING.delete(held);
		}
	}

	/** A saved file under the name given (or the first free one like it); as it was when it cannot be moved. */
	async rename(saved: DownloadOutcome & { readonly path: string }, wanted: string): Promise<DownloadOutcome> {
		const { env, context } = this.#workspace;
		const folder = saved.path.slice(0, saved.path.lastIndexOf("/"));
		let held: string | undefined;
		try {
			const name = await this.#free(folder, wanted);
			held = `${folder}/${name}`;
			written(await env.renameFile(saved.path, held, context));
			return { ...saved, name, path: held };
		} catch {
			return saved;
		} finally {
			if (held !== undefined) WRITING.delete(held);
		}
	}

	#folder(): Promise<string> {
		this.#path ??= (async () => {
			const { env, context } = this.#workspace;
			const path = written(await env.absolutePath(this.#given, context));
			written(await env.createDir(path, { recursive: true }, context));
			return path.replace(/\/+$/u, "") || "/";
		})();
		// A folder that could not be made is tried again by the next download.
		this.#path.catch(() => {
			this.#path = undefined;
		});
		return this.#path;
	}

	async #free(folder: string, name: string): Promise<string> {
		const { env, context } = this.#workspace;
		const dot = name.lastIndexOf(".");
		const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
		for (let count = 1; count <= 1_000; count += 1) {
			const candidate = count === 1 ? name : `${stem} (${String(count)})${extension}`;
			const path = `${folder}/${candidate}`;
			if (WRITING.has(path)) continue;
			// Held before the folder is asked, so that no other download takes it in between.
			WRITING.add(path);
			const there = await env.exists(path, context);
			if (there.ok && !there.value) return candidate;
			WRITING.delete(path);
			// A folder that cannot be asked fails the download; a name already there is passed over.
			written(there);
		}
		throw new DownloadFailure(BROWSER_DOWNLOAD_ERRORS.crowded(folder, name));
	}
}

/**
 * The next piece, or the "late" failure at the deadline. A read waits for a megabyte or the end, so a server that sends
 * its headers and then nothing would hold it for ever, and with it the paused response and the page's navigation.
 */
function beforeDeadline<T>(piece: Promise<T>, deadline: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new DownloadFailure(BROWSER_DOWNLOAD_ERRORS.late)), Math.max(0, deadline - Date.now()));
		timer.unref();
		piece.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/** An environment's answer, or its failure as an error. */
function written<T>(result: { ok: true; value: T } | { ok: false; error: Error }): T {
	if (!result.ok) throw result.error;
	return result.value;
}

/**
 * Takes the downloads a page makes during one browser_act call into the workspace. Two ways, because a download is two
 * things to a browser:
 * - A response to a page's navigation that is a file (`isDownload`: a link to one, a form that answers with one, one of
 *   another site) is taken as it arrives: the page's DevTools session pauses every document's response at its headers
 *   (Fetch at the response stage), and one that is a download has its body read a piece at a time
 *   (`Fetch.takeResponseBodyAsStream`, `IO.read`) into the workspace; the request is then ended, and the page stays
 *   where it was, as a browser does. Nothing passes through a folder: the browser runs in another container, and the
 *   folder Playwright names for its downloads is the harness's.
 * - Every other download is one the browser starts itself (a link with a `download` attribute to a type it would show,
 *   a `blob:` or `data:` address a script made). Playwright's `download` event says so; the browser's copy, which would
 *   go to a folder of its own container, is cancelled, and the bytes are taken again: a `data:` address is decoded, a
 *   `blob:` one read from the page in pieces, and an http(s) one fetched once more by the browser as the page would,
 *   with its cookies (`Network.loadNetworkResource`). An answer to a form the page sent cannot be fetched again without
 *   sending the form twice: that one is reported, not saved.
 * Only while a call runs: the user's own clicks in the Browser panel between calls download as the browser does, and
 * page loads are not paused. Every paused response is answered, whatever happens to its download.
 */
export class DownloadCatcher {
	readonly #cdp: CDPSession;
	readonly #page: Page;
	readonly #folder: DownloadFolder;
	readonly #deadline: number;
	readonly #work = new Set<Promise<void>>();
	readonly #outcomes: DownloadOutcome[] = [];
	/** Downloads begun and not ended, as the model is told of them. */
	readonly #begun = new Set<{ readonly url: string; readonly name: string }>();
	#finished = false;
	/**
	 * Responses taken as files that were the browser's own downloads (a link with a `download` attribute), by address:
	 * the browser announces the download after its response was taken, with the name the page gave it.
	 */
	readonly #taken = new Map<string, (name: string) => void>();
	/** Navigations this call let through that sent a body: their address, if the browser then downloads the answer. */
	readonly #sent = new Set<string>();
	readonly #onPaused = (event: PausedResponse) => this.#track(this.#paused(event));
	readonly #onDownload = (download: Download) => this.#track(this.#browserDownload(download));
	/** Downloads begun so far: an action during which one began ended in it, whatever the action's own wait said. */
	started = 0;
	/** A later call on the page took the session over: pausing is its now, and this one must not turn it off. */
	#superseded = false;

	private constructor(cdp: CDPSession, page: Page, folder: DownloadFolder, deadline: number) {
		this.#cdp = cdp;
		this.#page = page;
		this.#folder = folder;
		this.#deadline = deadline;
	}

	/** Start taking the page's downloads into the folder, each to be whole by `deadline` (a time in ms). */
	static async start(cdp: CDPSession, page: Page, folder: DownloadFolder, deadline: number): Promise<DownloadCatcher> {
		const catcher = new DownloadCatcher(cdp, page, folder, deadline);
		cdp.on("Fetch.requestPaused", catcher.#onPaused);
		page.on("download", catcher.#onDownload);
		try {
			await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }] });
		} catch (error) {
			catcher.#stopListening();
			throw error;
		}
		return catcher;
	}

	/** Whether a download begins, after `count` had, within `ms`. */
	async begun(count: number, ms: number): Promise<boolean> {
		const until = Date.now() + ms;
		while (this.started <= count && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
		return this.started > count;
	}

	/**
	 * Wait for the downloads under way (until the deadline), stop pausing responses, and say what was saved. A download
	 * still under way then is told as late, and what it does afterwards is not told.
	 */
	async finish(): Promise<DownloadOutcome[]> {
		// Every read of a download ends at the deadline: a moment past it lets those say so themselves.
		const end = this.#deadline + FINISH_GRACE_MS;
		while (this.#work.size > 0 && Date.now() < end) {
			const left = end - Date.now();
			await Promise.race([Promise.allSettled([...this.#work]), new Promise((resolve) => setTimeout(resolve, left).unref())]);
		}
		this.#stopListening();
		if (!this.#superseded) await this.#cdp.send("Fetch.disable").catch(() => undefined);
		this.#finished = true;
		return [...this.#outcomes, ...[...this.#begun].map((begun) => ({ ...begun, error: BROWSER_DOWNLOAD_ERRORS.late }))];
	}

	/** A download has ended: told, unless the call's answer is given already. */
	#ended(begun: { readonly url: string; readonly name: string }, outcome: DownloadOutcome): void {
		this.#begun.delete(begun);
		if (!this.#finished) this.#outcomes.push(outcome);
	}

	/**
	 * Let a later call's catcher have the page's session: listen no more, so that its paused responses are its own, and
	 * leave pausing on at the end. What this one has begun still ends here, its paused responses answered.
	 */
	supersede(): void {
		this.#superseded = true;
		this.#stopListening();
	}

	#stopListening(): void {
		this.#cdp.off("Fetch.requestPaused", this.#onPaused);
		this.#page.off("download", this.#onDownload);
	}

	#track(work: Promise<void>): void {
		const tracked = work.catch(() => undefined).finally(() => this.#work.delete(tracked));
		this.#work.add(tracked);
	}

	async #paused(event: PausedResponse): Promise<void> {
		const requestId = event.requestId;
		const headers: Record<string, string> = {};
		for (const header of event.responseHeaders ?? []) headers[header.name.toLowerCase()] = header.value;
		if (event.responseStatusCode === undefined || !isDownload(event.responseStatusCode, headers)) {
			if (event.request.method !== "GET" && event.request.method !== "HEAD") this.#sent.add(event.request.url);
			await this.#cdp.send("Fetch.continueResponse", { requestId }).catch(() => undefined);
			return;
		}
		this.started += 1;
		const url = event.request.url;
		const type = mediaType(headers["content-type"]);
		const declared = Number(headers["content-length"]);
		const source = { url, name: downloadName(headers["content-disposition"], url), ...(type === undefined ? {} : { type }), ...(Number.isFinite(declared) && headers["content-length"] !== undefined ? { length: declared } : {}) };
		// No network id: the request is not a navigation but a download the browser began itself, and it says so later.
		let give: ((name: string) => void) | undefined;
		const named =
			event.networkId === undefined
				? new Promise<string | undefined>((resolve) => {
						give = resolve;
					})
				: undefined;
		if (give !== undefined) this.#taken.set(url, give);
		const begun = { url: toldUrl(url), name: source.name };
		this.#begun.add(begun);
		let outcome!: DownloadOutcome;
		let stream: string | undefined;
		try {
			if (source.length !== undefined && source.length > MAX_DOWNLOAD_BYTES) {
				outcome = await this.#folder.save(source, async () => undefined, this.#deadline);
				return;
			}
			stream = (await this.#cdp.send("Fetch.takeResponseBodyAsStream", { requestId })).stream;
			outcome = await this.#folder.save(source, this.#pieces(stream), this.#deadline);
		} catch (error) {
			outcome = { ...begun, error: BROWSER_DOWNLOAD_ERRORS.unsaved(error instanceof Error ? error.message : String(error)) };
		} finally {
			if (stream !== undefined) await this.#cdp.send("IO.close", { handle: stream }).catch(() => undefined);
			// The body is taken, or refused: the request ends here, and the page stays where it was. Ended only now,
			// because ending it cuts the body short.
			await this.#cdp.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }).catch(() => undefined);
			// The browser announces it only once the request has failed, however long its body took: the wait starts now.
			const name = named === undefined ? undefined : await Promise.race([named, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), DOWNLOAD_EVENT_MS).unref())]);
			if (give !== undefined && this.#taken.get(url) === give) this.#taken.delete(url);
			if (name !== undefined && outcome.path !== undefined && name !== outcome.name) outcome = await this.#folder.rename({ ...outcome, path: outcome.path }, name);
			this.#ended(begun, outcome);
		}
	}

	async #browserDownload(download: Download): Promise<void> {
		this.started += 1;
		const url = download.url();
		const name = downloadName(undefined, url, download.suggestedFilename());
		// The browser's own copy would go to a folder of its container that nothing reads.
		await download.cancel().catch(() => undefined);
		const taken = this.#taken.get(url);
		if (taken !== undefined) {
			// Its response was taken already: what is new is the name the page gave it.
			this.#taken.delete(url);
			taken(name);
			return;
		}
		const begun = { url: toldUrl(url), name };
		this.#begun.add(begun);
		this.#ended(begun, await this.#take(url, name).catch((error: unknown) => ({ ...begun, error: error instanceof DownloadFailure ? error.message : BROWSER_DOWNLOAD_ERRORS.unsaved(error instanceof Error ? error.message : String(error)) })));
	}

	/** The bytes of a download the browser began itself, by its address's kind. */
	async #take(url: string, name: string): Promise<DownloadOutcome> {
		if (url.startsWith("data:")) {
			// Decoded here: the address is the file, and it is already in the harness's memory.
			if (url.length * 0.75 > MAX_DOWNLOAD_BYTES) throw new DownloadFailure(BROWSER_DOWNLOAD_ERRORS.tooLarge(Math.round(url.length * 0.75), MAX_DOWNLOAD_BYTES, false));
			const answer = await fetch(url);
			const type = mediaType(answer.headers.get("content-type") ?? undefined);
			const bytes = new Uint8Array(await answer.arrayBuffer());
			let given = false;
			return await this.#folder.save({ url, name, ...(type === undefined ? {} : { type }) }, async () => (given ? undefined : ((given = true), bytes)), this.#deadline);
		}
		if (url.startsWith("blob:")) return await this.#blob(url, name);
		if (!url.startsWith("http:") && !url.startsWith("https:")) throw new DownloadFailure(BROWSER_DOWNLOAD_ERRORS.scheme(url.slice(0, url.indexOf(":") + 1)));
		if (this.#sent.has(url)) throw new DownloadFailure(BROWSER_DOWNLOAD_ERRORS.sent);
		return await this.#fetchAgain(url, name);
	}

	/** A `blob:` address: the page still holds the blob, unless its script let go of it already. Read in pieces. */
	async #blob(url: string, name: string): Promise<DownloadOutcome> {
		const blob = await this.#page.evaluateHandle(async (address) => await (await fetch(address)).blob(), url).catch(() => undefined);
		if (blob === undefined) throw new DownloadFailure(BROWSER_DOWNLOAD_ERRORS.blobGone);
		try {
			const { size, type } = await blob.evaluate((held) => ({ size: held.size, type: held.type }));
			if (size > MAX_DOWNLOAD_BYTES) throw new DownloadFailure(BROWSER_DOWNLOAD_ERRORS.tooLarge(size, MAX_DOWNLOAD_BYTES, false));
			let at = 0;
			const pieces: Pieces = async () => {
				if (at >= size && at > 0) return undefined;
				const end = Math.min(size, at + DOWNLOAD_CHUNK_BYTES);
				// As base64: the way bytes cross from the page.
				const data = await blob.evaluate(async (held, [start, stop]) => {
					const bytes = new Uint8Array(await held.slice(start, stop).arrayBuffer());
					let text = "";
					for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
					return btoa(text);
				}, [at, end] as const);
				at = end === 0 ? 1 : end;
				return Buffer.from(data, "base64");
			};
			const kind = mediaType(type);
			return await this.#folder.save({ url, name, length: size, ...(kind === undefined ? {} : { type: kind }) }, pieces, this.#deadline);
		} finally {
			await blob.dispose().catch(() => undefined);
		}
	}

	/** An http(s) download the browser started itself: fetched once more by the browser, as the page, with its cookies. */
	async #fetchAgain(url: string, name: string): Promise<DownloadOutcome> {
		const frameId = (await this.#cdp.send("Page.getFrameTree")).frameTree.frame.id;
		const { resource } = await this.#cdp.send("Network.loadNetworkResource", { frameId, url, options: { disableCache: false, includeCredentials: true } });
		const stream = resource.stream;
		if (!resource.success || stream === undefined) throw new DownloadFailure(BROWSER_DOWNLOAD_ERRORS.refetch(resource.netErrorName ?? (resource.httpStatusCode === undefined ? "no answer" : `HTTP ${String(resource.httpStatusCode)}`)));
		try {
			const headers: Record<string, string> = {};
			for (const [key, value] of Object.entries(resource.headers ?? {})) headers[key.toLowerCase()] = String(value);
			const type = mediaType(headers["content-type"]);
			return await this.#folder.save({ url, name, ...(type === undefined ? {} : { type }) }, this.#pieces(stream), this.#deadline);
		} finally {
			await this.#cdp.send("IO.close", { handle: stream }).catch(() => undefined);
		}
	}

	/** A DevTools stream, a megabyte at a time. */
	#pieces(stream: string): Pieces {
		let ended = false;
		return async () => {
			if (ended) return undefined;
			const read = await this.#cdp.send("IO.read", { handle: stream, size: DOWNLOAD_CHUNK_BYTES });
			ended = read.eof;
			return read.base64Encoded === true ? Buffer.from(read.data, "base64") : Buffer.from(read.data);
		};
	}
}

/** What `Fetch.requestPaused` gives at the response stage, as far as this reads it. */
interface PausedResponse {
	readonly requestId: string;
	readonly request: { readonly url: string; readonly method: string };
	/** The request's id in the Network domain; none for a download the browser began itself, which is not a navigation. */
	readonly networkId?: string;
	readonly responseStatusCode?: number;
	readonly responseHeaders?: readonly { readonly name: string; readonly value: string }[];
}
