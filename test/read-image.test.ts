// `read` from a codemode script: a text file gives its text, an image gives the block `image()` shows. pi-durable's
// `read` already returns an image as its content, but a tool without an output schema gives scripts only its text, so
// the picture came back as "".
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, Harness } from "@earendil-works/pi-durable";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ImageContent } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, expect, it, vi } from "vitest";
import { imageCheckExtension } from "@mgabor3141/pi-durable-t3";
import { readTool } from "../src/tools.ts";
import { fifo, localWorkspace } from "./fixtures/local-workspace.ts";
import { fitImages, imageFitExtension, imageProcessor, imageSize } from "../src/images.ts";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { crc32, deflateSync } from "node:zlib";

const dirs: string[] = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function dir() {
	const made = await mkdtemp(join(tmpdir(), "pdc-read-"));
	dirs.push(made);
	return made;
}

/** A 1x1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

function api(cwd: string) {
	return {
		env: new NodeExecutionEnv({ cwd }),
		agent: async () => ({}),
		models: { getModel: () => undefined },
		output: () => {},
		retainedOutput: () => ({ text: "", truncated: false }),
		diagnostic: () => {},
	};
}

it("a text file arrives as its text", async () => {
	const cwd = await dir();
	await writeFile(join(cwd, "notes.md"), "alpha\nbeta\n");
	const result = (await readTool().execute({ path: join(cwd, "notes.md") } as never, api(cwd) as never, BACKGROUND_CONTEXT)) as {
		structuredOutput: { type: string; text: string };
	};
	expect(result.structuredOutput).toEqual({ type: "text", text: "alpha\nbeta\n" });
});

it("a large text file arrives whole, past pi-durable's 2,000 lines and 50 KB; offset and limit still select lines", async () => {
	const cwd = await dir();
	const lines = Array.from({ length: 5000 }, (_, index) => `line ${index + 1} ${"x".repeat(20)}`);
	const text = lines.join("\n");
	expect(Buffer.byteLength(text)).toBeGreaterThan(100_000);
	await writeFile(join(cwd, "big.log"), text);
	const whole = (await readTool().execute({ path: "big.log" } as never, api(cwd) as never, BACKGROUND_CONTEXT)) as unknown as { structuredOutput: { text: string } };
	expect(whole.structuredOutput.text).toBe(text);
	const some = (await readTool().execute({ path: "big.log", offset: 4999, limit: 5 } as never, api(cwd) as never, BACKGROUND_CONTEXT)) as unknown as { structuredOutput: { text: string } };
	expect(some.structuredOutput.text).toBe(`${lines[4998]}\n${lines[4999]}`);
});

it("an image arrives as the block image() shows", async () => {
	const cwd = await dir();
	await writeFile(join(cwd, "shot.png"), PNG);
	const result = (await readTool().execute({ path: join(cwd, "shot.png") } as never, api(cwd) as never, BACKGROUND_CONTEXT)) as unknown as {
		output: unknown[];
		structuredOutput: ImageContent;
	};
	// The model-facing content is unchanged (one image block); the script now gets the same block, which image() takes.
	expect(result.output).toEqual([{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }]);
	const shown: ImageContent = result.structuredOutput;
	expect(shown).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
});

/** A grey PNG of `width` x `height`, built by hand (8-bit greyscale, unfiltered rows). */
function greyPng(width: number, height: number): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(body));
		return Buffer.concat([length, body, crc]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8; // bit depth; colour type 0 (greyscale), compression, filter and interlace 0
	const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 0x80)]);
	const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
}

it("an image over the model's limits is refused without a processor, and shrunk to fit with claw's", { timeout: 60_000 }, async () => {
	const cwd = await dir();
	// A full-page screenshot's shape: taller than 2,000 pixels.
	await writeFile(join(cwd, "tall.png"), greyPng(1000, 4000));
	await expect(readTool().execute({ path: "tall.png" } as never, api(cwd) as never, BACKGROUND_CONTEXT)).resolves.toMatchObject({
		isError: true,
		diagnostics: [{ code: "unsupported_image", message: expect.stringContaining("no image processor is configured") }],
	});
	const result = (await readTool(await imageProcessor()).execute({ path: "tall.png" } as never, api(cwd) as never, BACKGROUND_CONTEXT)) as unknown as {
		structuredOutput: ImageContent;
		diagnostics: { message: string }[];
	};
	expect(result.structuredOutput.type).toBe("image");
	const shrunk = Buffer.from(result.structuredOutput.data, "base64");
	// PNG's IHDR: width and height at bytes 16 and 20.
	expect([shrunk.readUInt32BE(16), shrunk.readUInt32BE(20)]).toEqual([500, 2000]);
	expect(result.diagnostics[0]!.message).toContain("Resized from 1000x4000 to 500x2000. Multiply coordinates by 2.00");
	// A small image, read as a Buffer from Node's shared pool, which the worker could not be handed as it was.
	await writeFile(join(cwd, "dot.png"), PNG);
	const small = (await readTool(await imageProcessor()).execute({ path: "dot.png" } as never, api(cwd) as never, BACKGROUND_CONTEXT)) as unknown as { structuredOutput: ImageContent };
	expect(small.structuredOutput).toMatchObject({ type: "image", mimeType: "image/png" });
});

it("a missing file rejects, with no structured output pretending otherwise", async () => {
	const cwd = await dir();
	await expect(readTool().execute({ path: join(cwd, "nope.png") } as never, api(cwd) as never, BACKGROUND_CONTEXT)).rejects.toThrow(/nope\.png/);
});

it("a device or a FIFO is refused by name, not read without end", async () => {
	const cwd = await dir();
	const pipe = fifo(join(cwd, "pipe"));
	const workspace = localWorkspace(cwd);
	const read = (path: string) =>
		Promise.race([
			readTool().execute({ path } as never, { ...api(cwd), env: workspace.env } as never, BACKGROUND_CONTEXT).then(() => "read", (error: Error) => error.message),
			new Promise((resolve) => setTimeout(() => resolve("still reading"), 2_000)),
		]);
	try {
		expect(await read("pipe")).toBe("pipe: not a regular file (a device or a pipe), so it is not read. Read from it with bash, with a bound such as head -c or timeout.");
		// /dev/zero would be the same, and without end; /dev/null ends at once, so it shows the refusal safely.
		expect(await read("/dev/null")).toMatch(/^\/dev\/null: not a regular file/);
	} finally {
		pipe.release();
		workspace.close();
	}
});

it("a file of size 0 that never ends (as in /proc) is read up to a bound, and an ordinary one in /proc whole", async () => {
	const cwd = await dir();
	const workspace = localWorkspace(cwd);
	// Before the bound, /proc/self/pagemap was read until this abort (it holds about 256 GB), into the harness's memory.
	const read = (path: string) =>
		readTool()
			.execute({ path } as never, { ...api(cwd), env: workspace.env } as never, { ...BACKGROUND_CONTEXT, abortSignal: AbortSignal.timeout(1_000) } as never)
			.then((result) => (result as unknown as { structuredOutput: { text: string } }).structuredOutput.text, (error: Error) => error.message);
	try {
		expect(await read("/proc/self/pagemap")).toBe(
			"/proc/self/pagemap: a file of unknown size (as in /proc or /sys) that gave more than 67108864 bytes, so it is not read whole. Read from it with bash, with a bound such as head -c or timeout.",
		);
		expect(await read("/proc/self/status")).toMatch(/^Name:/);
	} finally {
		workspace.close();
	}
});

it("a file over 2 GiB is refused by its size, before any read, in pi-env's words", async () => {
	let reads = 0;
	const reader = { info: async () => ({ ok: true, value: { kind: "file", size: 3 * 2 ** 30 } }), read: async () => (reads++, { ok: true, value: new Uint8Array() }), close: async () => {} };
	const env = { cwd: "/home/agent", openBinaryReader: async () => ({ ok: true, value: reader }) };
	const said = await readTool().execute({ path: "disk.img" } as never, { ...api("/"), env } as never, BACKGROUND_CONTEXT).then(() => "read", (error: Error) => error.message);
	expect({ said, reads }).toEqual({ said: "disk.img: File size (3221225472) is greater than 2 GiB", reads: 0 });
});

it("a file of size 0 is read one piece after another, each where the last ended, as pi's read reads it", async () => {
	// As a file in /proc gives itself: about a page for each read, whatever is asked. Reads sent ahead at later offsets
	// made the kernel write such a file out again from its start for each one (/proc/kallsyms: over a minute).
	const text = Array.from({ length: 4_000 }, (_, line) => `line ${line}`).join("\n");
	const bytes = Buffer.from(text);
	const offsets: number[] = [];
	let reading = 0;
	let together = 0;
	const reader = {
		info: async () => ({ ok: true, value: { kind: "file", size: 0 } }),
		read: async (offset: number, length: number) => {
			offsets.push(offset);
			together = Math.max(together, ++reading);
			await new Promise((resolve) => setTimeout(resolve, 0));
			reading--;
			return { ok: true, value: bytes.subarray(offset, offset + Math.min(length, 4096)) };
		},
		close: async () => {},
	};
	const env = { cwd: "/", openBinaryReader: async () => ({ ok: true, value: reader }) };
	const result = (await readTool().execute({ path: "/proc/big" } as never, { ...api("/"), env } as never, BACKGROUND_CONTEXT)) as unknown as { structuredOutput: { text: string } };
	expect(result.structuredOutput.text).toBe(text);
	const pieces = Math.ceil(bytes.length / 4096);
	expect({ offsets, together }).toEqual({ offsets: [...Array.from({ length: pieces }, (_, piece) => piece * 4096), bytes.length], together: 1 });
});

it("a script that reads a PNG can show it: the codemode result carries the picture", { timeout: 60_000 }, async () => {
	const cwd = await dir();
	await writeFile(join(cwd, "shot.png"), PNG);
	const registry = createRegistry();
	registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 }) }) as never);
	registry.install(defineExtension({ name: "harness-tools", tools: [readTool()] }));
	const faux = fauxProvider({ provider: "faux" });
	const models = createModels();
	models.setProvider(faux.provider);
	// A script's result files (the images it shows) go to a new `pi-codemode-*` dir under the temp dir: here, the test's own.
	vi.stubEnv("TMPDIR", cwd);
	const harness = await Harness.open(await openNodeSqliteStorage(join(cwd, "durable.db")), { models, registry, env: () => new NodeExecutionEnv({ cwd }) }, BACKGROUND_CONTEXT);
	try {
		const conversation = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: faux.models[0]!.id } } });
		const code = `const r = await tools.read({ path: ${JSON.stringify(join(cwd, "shot.png"))} }); image(r); return r.type;`;
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code } as never, { id: "c1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("shown"),
		]);
		await conversation.submit({ type: "input", content: "look" }, BACKGROUND_CONTEXT);
		await conversation.waitForIdle(BACKGROUND_CONTEXT);
		const context = await conversation.context(BACKGROUND_CONTEXT);
		const result = context.messages.find((message) => message.role === "toolResult") as { content: { type: string; text?: string; data?: string; mimeType?: string }[] };
		expect(result.content.some((block) => block.type === "image" && block.data === PNG.toString("base64") && block.mimeType === "image/png")).toBe(true);
		expect(result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")).toContain("image");
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});

/** A script's run, with the harness's image check: the codemode result as the model gets it. */
async function runScript(cwd: string, code: string, images?: ImageProcessor): Promise<{ type: string; text?: string; data?: string; mimeType?: string }[]> {
	const registry = createRegistry();
	registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 }) }) as never);
	registry.install(defineExtension({ name: "harness-tools", tools: [readTool(images)] }));
	if (images !== undefined) registry.install(imageFitExtension(images));
	registry.install(imageCheckExtension());
	const faux = fauxProvider({ provider: "faux" });
	const models = createModels();
	models.setProvider(faux.provider);
	// A script's result files (the images it shows) go to a new `pi-codemode-*` dir under the temp dir: here, the test's own.
	vi.stubEnv("TMPDIR", cwd);
	const harness = await Harness.open(await openNodeSqliteStorage(join(cwd, "durable.db")), { models, registry, env: () => new NodeExecutionEnv({ cwd }) }, BACKGROUND_CONTEXT);
	try {
		const conversation = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux", modelId: faux.models[0]!.id } } });
		faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code } as never, { id: "c1" })], { stopReason: "toolUse" }), fauxAssistantMessage("seen")]);
		await conversation.submit({ type: "input", content: "look" }, BACKGROUND_CONTEXT);
		await conversation.waitForIdle(BACKGROUND_CONTEXT);
		const context = await conversation.context(BACKGROUND_CONTEXT);
		return (context.messages.find((message) => message.role === "toolResult") as { content: { type: string; text?: string; data?: string; mimeType?: string }[] }).content;
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
}

// A screenshot copied while it was still being written arrived cut short; the provider refused every request after it,
// and the thread could not continue. With the image check the script learns why, and nothing broken reaches the model.
it("a truncated PNG: read rejects with the reason, and image() of broken data shows the reason, not the image", { timeout: 60_000 }, async () => {
	const cwd = await dir();
	const cut = PNG.subarray(0, 50);
	await writeFile(join(cwd, "cut.png"), cut);
	const viaRead = await runScript(cwd, `try { await tools.read({ path: ${JSON.stringify(join(cwd, "cut.png"))} }); return "read it"; } catch (error) { return "refused: " + error.message; }`);
	const readText = viaRead.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	expect(readText).toContain("refused:");
	expect(readText).toContain("the PNG ends early, at 50 bytes");
	expect(viaRead.some((block) => block.type === "image")).toBe(false);

	const viaImage = await runScript(cwd, `image("data:image/png;base64,${cut.toString("base64")}"); return "shown";`);
	expect(viaImage.some((block) => block.type === "image"), "the broken image never reaches the model").toBe(false);
	expect(viaImage.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")).toContain("[Image not shown to the model: the PNG ends early, at 50 bytes");
});

it("an image a script shows that is over the model's limits is fitted; every other image is left exactly as it is", { timeout: 60_000 }, async () => {
	const cwd = await dir();
	const tall = greyPng(1000, 4000).toString("base64");
	const images = await imageProcessor();
	const content = await runScript(cwd, `image("data:image/png;base64,${tall}"); image("data:image/png;base64,${PNG.toString("base64")}"); return "two";`, images);
	const shown = content.filter((block) => block.type === "image");
	expect(shown).toHaveLength(2);
	const fitted = Buffer.from(shown[0]!.data!, "base64");
	expect(imageSize(fitted)).toEqual({ width: 500, height: 2000 });
	expect(shown[1]).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
	const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	expect(text).toContain("[Image shown to the model resized from 1000x4000 to 500x2000, to fit its limits; a saved file is the original. Multiply coordinates by 2.00 to map them to the original.]");
	// The note follows the image it is about.
	const index = content.indexOf(shown[0]!);
	expect(content[index + 1]).toMatchObject({ type: "text", text: expect.stringContaining("resized from 1000x4000") });

	// Nothing over the limits: the result is not touched, and nothing is decoded.
	const prepare = vi.fn(images.prepare);
	expect(await fitImages({ output: [{ type: "text", text: "hi" }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png" }] }, { prepare })).toBeUndefined();
	expect(prepare).not.toHaveBeenCalled();
});

it("an image's size comes from its header", () => {
	const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x0b, 0xb8, 0x07, 0xd0, 0x03, 0, 0, 0, 0, 0, 0, 0, 0]);
	expect(imageSize(jpeg)).toEqual({ width: 2000, height: 3000 });
	const webp = Buffer.alloc(30);
	webp.write("RIFF", 0, "ascii");
	webp.write("WEBP", 8, "ascii");
	webp.write("VP8X", 12, "ascii");
	webp.writeUIntLE(4999, 24, 3);
	webp.writeUIntLE(99, 27, 3);
	expect(imageSize(webp)).toEqual({ width: 5000, height: 100 });
	expect(imageSize(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"))).toEqual({ width: 1, height: 1 });
	expect(imageSize(greyPng(3, 7))).toEqual({ width: 3, height: 7 });
	expect(imageSize(Buffer.from("not an image"))).toBeUndefined();
});
