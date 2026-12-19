import { posix } from "node:path";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { createBashTool, createEditTool, createReadTool, createWriteTool, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import type { ImageContent } from "@earendil-works/pi-ai";
import { READ_TOOL_DESCRIPTION, SSH_PARAMETERS, SSH_TOOL_DESCRIPTION, fileOver2GiB, unknownSizeTooLarge } from "./prompts.ts";
import { num, opt, str, union } from "@earendil-works/pi-schema";
import { literal, object } from "./schema.ts";
import { UNKNOWN_SIZE_MAX_BYTES, readRegularFile } from "./workspace.ts";

/**
 * The workspace's files and shell: pi-durable's own coding tools, which the model calls directly for a single step and
 * scripts call for several (pi-durable's default `callers`, both). `ssh` is for scripts only. They run against the call's `ExecutionEnv`, which the
 * harness builds as pi-env's `RemoteExecutionEnv` over SSH to the workspace container. `ssh` is `bash` running one
 * `ssh` command line, so a script passes the remote command as a plain string instead of quoting it twice. `images`
 * prepares the images `read` returns (`images.ts`).
 */
export function workspaceTools(images?: ImageProcessor): ToolRegistration[] {
	return [
		readTool(images),
		writeTool(),
		editTool(),
		createBashTool(),
		sshTool(),
	];
}

/** Count of lines in text: a trailing newline ends the last line, it does not start an empty one. */
function lineCount(content: string): number {
	return content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
}

/** Thousands as commas, independent of the host's locale. */
function grouped(count: number): string {
	return count.toLocaleString("en-US");
}

/** The write confirmation: how many lines and characters, and where. */
function writeMessage(content: string): string {
	const lines = lineCount(content);
	const chars = content.length;
	return "Successfully wrote " + grouped(lines) + (lines === 1 ? " line" : " lines") + " (" + grouped(chars) + (chars === 1 ? " char" : " chars") + ") in your workspace.";
}

/** The edit confirmation: blocks changed and added/removed lines, counted from pi-durable's diff. */
function editMessage(blocks: number, added: number, removed: number): string {
	return "Successfully replaced " + grouped(blocks) + (blocks === 1 ? " block" : " blocks") + " (+" + grouped(added) + "/-" + grouped(removed) + " lines) in your workspace.";
}

/** `write`: pi-durable's write, with the confirmation counting lines and characters instead of repeating the path. */
export function writeTool(): ToolRegistration {
	const write = createWriteTool();
	return {
		...write,
		async execute(args: { path: string; content: string }, api, context) {
			const result = await write.execute(args as never, api, context);
			if (result.isError === true) return result;
			return { ...result, output: [{ type: "text" as const, text: writeMessage(args.content) }] };
		},
	} as ToolRegistration;
}

/** `edit`: pi-durable's edit, with the confirmation counting blocks and changed lines instead of repeating the path. */
export function editTool(): ToolRegistration {
	const edit = createEditTool();
	return {
		...edit,
		async execute(args: { path: string; edits: readonly unknown[] }, api, context) {
			const result = await edit.execute(args as never, api, context);
			if (result.isError === true) return result;
			const diff = (result.details as { diff?: unknown } | undefined)?.diff;
			const lines = typeof diff === "string" ? diff.split("\n") : [];
			const added = lines.filter((line) => line.startsWith("+")).length;
			const removed = lines.filter((line) => line.startsWith("-")).length;
			return { ...result, output: [{ type: "text" as const, text: editMessage(args.edits.length, added, removed) }] };
		},
	} as ToolRegistration;
}

/**
 * What `read` gives a script: a text file's text, or an image as the block `image()` shows. pi-durable's `read` returns an
 * image block as its content, but a tool without an output schema gives scripts only its text, so the image would arrive
 * as "". Every other tool that returns an image (`browser_screenshot`, `models.generateImages`) already hands scripts
 * the block; this does the same for `read`.
 *
 * A text file is read whole (or the lines `offset` and `limit` select): pi-durable's `read` stops at 2,000 lines or 50 KB,
 * which is a limit on what the model sees, and that limit belongs where something reaches the model (codemode's output,
 * or the harness's bound on a direct call's output), not on what a script reads. Images still go through pi-durable's
 * `read`, which prepares them for the model with `images`: without a processor, it refuses one over the model's limits.
 */
const READ_RESULT_SCHEMA = union([
	object({ type: literal("text"), text: str() }),
	object({ type: literal("image"), data: str(), mimeType: str() }),
]);

export function readTool(images?: ImageProcessor): ToolRegistration {
	const read = createReadTool(images === undefined ? {} : { images });
	return {
		...read,
		description: READ_TOOL_DESCRIPTION,
		structuredOutputSchema: READ_RESULT_SCHEMA,
		async execute(args: { path: string; offset?: number; limit?: number }, api, context) {
			const env = api.env;
			if (env === undefined) throw new Error("No execution environment is configured");
			const path = args.path.startsWith("/") ? args.path : posix.join(env.cwd, args.path);
			// pi-env's own limit for a whole file, and its text.
			const file = await readRegularFile(env, path, args.path, 2 ** 31 - 1, context);
			if (!file.ok) throw new Error(`${args.path}: ${file.error.message}`);
			const bytes = file.value.bytes;
			if (bytes === undefined) throw new Error(file.value.size > 0 ? fileOver2GiB(args.path, file.value.size) : unknownSizeTooLarge(args.path, UNKNOWN_SIZE_MAX_BYTES));
			if (!isImage(bytes)) {
				const all = new TextDecoder().decode(bytes);
				const text = args.offset === undefined && args.limit === undefined ? all : selectLines(all, args.offset, args.limit);
				return { output: [{ type: "text" as const, text }], structuredOutput: { type: "text" as const, text } };
			}
			const result = await read.execute(args as never, api, context);
			// An error (a file too large to send, or one that is not there) carries its reason as an error diagnostic,
			// which a script's rejected call shows; no structured output, so nothing pretends to be read.
			if (result.isError === true) return result;
			const output = result.output ?? [];
			const picture = output.find((item) => item.type === "image");
			const structuredOutput: ImageContent | { type: "text"; text: string } =
				picture === undefined
					? { type: "text", text: output.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n") }
					: { type: "image", data: picture.data, mimeType: picture.mimeType };
			return { ...result, structuredOutput };
		},
	} as ToolRegistration;
}

/** The lines `offset` (1-based, default 1) and `limit` (default: to the end) select, as pi-durable's `read` counts them. */
function selectLines(text: string, offset: number | undefined, limit: number | undefined): string {
	const start = Math.max(0, Math.trunc(offset ?? 1) - 1);
	const lines = text.split("\n");
	return lines.slice(start, limit === undefined ? undefined : start + Math.max(0, Math.trunc(limit))).join("\n");
}

/** Whether bytes start like an image `read` shows (JPEG, PNG, GIF, WebP, and BMP, which the processor converts);
 * pi-durable's `read` checks it properly. */
function isImage(bytes: Uint8Array): boolean {
	const ascii = (at: number, text: string) => [...text].every((char, index) => bytes[at + index] === char.charCodeAt(0));
	return (
		(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
		(bytes[0] === 0x89 && ascii(1, "PNG")) ||
		ascii(0, "GIF87a") ||
		ascii(0, "GIF89a") ||
		(ascii(0, "RIFF") && ascii(8, "WEBP")) ||
		(ascii(0, "BM") && bytes.length >= 26 && [12, 40, 52, 56, 64, 108, 124].includes(new DataView(bytes.buffer, bytes.byteOffset).getUint32(14, true)))
	);
}

/** A single-quoted shell word: the shell passes it on exactly as it is. */
const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/**
 * The command line `ssh` runs in the workspace. The host and the remote command are each one quoted word, so the remote
 * shell receives the command exactly as given. `-n`: no stdin (nothing to read from, and nothing to hang on);
 * `BatchMode`: never prompt, so a password fails at once (exit 255) instead of waiting. `accept-new`: a host seen for
 * the first time is trusted and its key saved in `~/.ssh/known_hosts`, as the harness trusts the workspace's; a host
 * whose key CHANGED still fails. The agent could add a key itself (`ssh-keyscan`), so asking it to is only a detour.
 */
export function sshCommandLine(host: string, command: string): string {
	if (host === "" || /\s/.test(host) || host.startsWith("-")) {
		throw new Error(`ssh: ${JSON.stringify(host)} is not a host: give a name from ~/.ssh/config, user@host, or ssh://user@host:port`);
	}
	if (command.trim() === "") throw new Error("ssh: the command is empty");
	// The command goes to `bash -s` on stdin, not as the login shell's command line: sshd hands an argument to whatever
	// shell the account has (fish, say), and a command written for POSIX would be parsed by the wrong one.
	return `printf %s ${shellWord(command)} | ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -- ${shellWord(host)} bash -s`;
}

/** `ssh`: run a command on another machine, from the workspace, with bash's result (output, exitCode, truncated). */
export function sshTool(): ToolRegistration {
	const bash = createBashTool();
	return {
		...bash,
		name: "ssh",
		description: SSH_TOOL_DESCRIPTION,
		parameters: object({
			host: str({ description: SSH_PARAMETERS.host }),
			command: str({ description: SSH_PARAMETERS.command }),
			timeout: opt(num({ description: SSH_PARAMETERS.timeout })),
		}),
		callers: ["tools"],
		execute: (args: { host: string; command: string; timeout?: number }, api, context) =>
			bash.execute({ command: sshCommandLine(args.host, args.command), ...(args.timeout === undefined ? {} : { timeout: args.timeout }) }, api, context),
	} as ToolRegistration;
}
