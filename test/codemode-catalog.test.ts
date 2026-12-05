// The `codemode` section as a catalog (`codemode-catalog.ts`): every tool on one line, the model's own tools
// (read/write/edit/bash) named once, the rest's declarations from `describeTool()`. The section was about 26,000 characters, nine tenths of the prompt.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage, type TranscriptContext } from "@earendil-works/pi-ai/utils/transcript";
import { createRegistry, defineExtension, defineTool, Harness, type ToolRegistration } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it } from "vitest";
import { catalogSection, shapeOf, shownShape, summaryOf } from "../src/codemode-catalog.ts";
import { harnessExtensions, THREAD_NAMESPACE, threadToolExtensions } from "../src/harness.ts";
import { object } from "../src/schema.ts";

const dirs: string[] = [];
afterEach(async () => void (await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))));

const tool = (name: string, description: string, extra: Partial<ToolRegistration> = {}): ToolRegistration =>
	defineTool({ name, description, parameters: object({}), callers: ["tools"], execute: async () => ({ output: [] }), ...extra }) as ToolRegistration;

describe("summaryOf", () => {
	it("is the description's first sentence, on one line", () => {
		expect(summaryOf("Run a command over SSH. host: where.")).toBe("Run a command over SSH.");
		expect(summaryOf("Read a file (~/.mcp.json works)\nacross lines. More.")).toBe("Read a file (~/.mcp.json works) across lines.");
		expect(summaryOf("First paragraph without a stop\n\nSecond paragraph.")).toBe("First paragraph without a stop");
		expect(summaryOf("x".repeat(300))).toHaveLength(200);
	});

	it("does not end the sentence at a stop inside brackets or backticks", () => {
		expect(summaryOf("Copy a file: from and to are each { path, machine? } (no machine: the workspace). Overwrites.")).toBe("Copy a file: from and to are each { path, machine? } (no machine: the workspace).");
		expect(summaryOf("Run a check (e.g. lint. or test!) on `a.b. c`, [really? yes]. Then more.")).toBe("Run a check (e.g. lint. or test!) on `a.b. c`, [really? yes].");
		// A bracket closed without being opened does not hide the stops after it.
		expect(summaryOf("Pick one) of these. Then more.")).toBe("Pick one) of these.");
	});
});

// What a script's call resolves to, at the end of each catalog line: an agent that went by the first sentence alone
// ("return its complete main-content Markdown") wrote `String(await tools.web_fetch({ url }))` and got `[object Object]`.
describe("shapeOf", () => {
	const string = { type: "string" };
	it("is string for a tool without an output schema, as a script gets its text", () => {
		expect(shapeOf(undefined)).toBe("string");
	});

	it("names the fields, ? for the optional ones, with the shape of nested objects and lists", () => {
		const schema = {
			type: "object",
			properties: {
				id: string,
				note: string,
				page: { type: "object", properties: { url: string, size: { type: "integer" } }, required: ["url"] },
				results: { type: "array", items: { type: "object", properties: { title: string, tags: { type: "array", items: string } }, required: ["title"] } },
				lines: { type: "array", items: string },
				matrix: { type: "array", items: { type: "array", items: { type: "number" } } },
				extra: { type: "object", additionalProperties: true },
			},
			required: ["id", "page", "results", "lines", "matrix", "extra"],
		};
		expect(shapeOf(schema)).toBe("{ id, note?, page: { url, size? }, results: { title, tags?: string[] }[], lines: string[], matrix: number[][], extra }");
		expect(shapeOf({ type: "array", items: { type: "integer" } })).toBe("number[]");
		expect(shapeOf({ type: "boolean" })).toBe("boolean");
	});

	it("shows constants and enums as values, whatever their type", () => {
		const schema = { type: "object", properties: { type: { type: "string", const: "image" }, done: { const: false }, version: { const: 2 }, mode: { type: "string", enum: ["fast", "slow"] } }, required: ["type", "done", "version", "mode"] };
		expect(shapeOf(schema)).toBe('{ type: "image", done: false, version: 2, mode: "fast" | "slow" }');
	});

	it("shows a union as its variants, also one written as a list of types, and a list of a union in parentheses", () => {
		const text = { type: "object", properties: { type: { const: "text" }, text: string }, required: ["type", "text"] };
		const image = { type: "object", properties: { type: { const: "image" }, data: string }, required: ["type", "data"] };
		expect(shapeOf({ anyOf: [text, image] })).toBe('{ type: "text", text } | { type: "image", data }');
		expect(shapeOf({ type: "object", properties: { next: { oneOf: [string, { type: "null" }] }, size: { type: ["integer", "null"] }, blocks: { type: "array", items: { anyOf: [text, image] } } } })).toBe(
			'{ next?: string | null, size?: number | null, blocks?: ({ type: "text", text } | { type: "image", data })[] }',
		);
	});

	it("shows each member of a union once, a list in parentheses only when its item is a union, and a tuple as one", () => {
		expect(shapeOf({ anyOf: [{ type: ["string", "null"] }, { type: "null" }] })).toBe("string | null");
		expect(shapeOf({ anyOf: [{ enum: ["local", "worktree", null] }, { type: "null" }] })).toBe('"local" | "worktree" | null');
		// A union inside the item's object, or a " | " inside a string, does not make the item a union.
		expect(shapeOf({ type: "array", items: { type: "object", properties: { at: { anyOf: [{ type: "string" }, { type: "null" }] } }, required: ["at"] } })).toBe("{ at: string | null }[]");
		expect(shapeOf({ type: "array", items: { const: "a | b" } })).toBe('"a | b"[]');
		expect(shapeOf({ type: "array", items: { anyOf: [{ const: "a | b" }, { type: "null" }] } })).toBe('("a | b" | null)[]');
		// pi-schema's `tuple()`: `prefixItems`, and `items: false`.
		expect(shapeOf({ type: "array", items: { type: "array", prefixItems: [{ type: "integer" }, { type: "integer" }], items: false } })).toBe("[number, number][]");
	});

	it("follows local $refs, and a $ref back into a schema it is inside of is unknown", () => {
		const schema = {
			$ref: "#/$defs/Page",
			$defs: {
				Page: { type: "object", properties: { link: { $ref: "#/$defs/Link" }, links: { type: "array", items: { $ref: "#/$defs/Link" } } }, required: ["link"] },
				Link: { type: "object", properties: { href: string }, required: ["href"] },
			},
		};
		expect(shapeOf(schema)).toBe("{ link: { href }, links?: { href }[] }");
		expect(shapeOf({ type: "array", items: { $ref: "#" } })).toBe("unknown[]");
		expect(shapeOf({ $ref: "#/$defs/List", $defs: { List: { type: "array", items: { $ref: "#/$defs/List" } } } })).toBe("unknown[]");
		expect(shapeOf({ anyOf: [string, { $ref: "#" }] })).toBe("string | unknown");
		expect(shapeOf({ $ref: "#/$defs/Missing" })).toBe("unknown");
	});

	it("follows a tree's node into its children, by pointer or by $id, down to the depth limit", () => {
		const node = (ref: string) => ({ type: "object", properties: { name: { type: "string" }, children: { type: "array", items: { $ref: ref } } }, required: ["name"] });
		const tree = "{ name, children?: { name, children?: { name, children? }[] }[] }";
		expect(shapeOf({ $ref: "#/$defs/Node", $defs: { Node: node("#/$defs/Node") } })).toBe(tree);
		// pi-schema's `recursive()`: the node has an `$id`, and its children refer to it by that.
		expect(shapeOf({ ...node("Node"), $id: "Node" })).toBe(tree);
		expect(shapeOf({ type: "object", properties: { roots: { type: "array", items: { ...node("Node"), $id: "Node" } } }, required: ["roots"] })).toBe("{ roots: { name, children?: { name, children? }[] }[] }");
		// An object that is also a union with itself makes no progress either.
		expect(shapeOf({ type: "object", properties: { a: { type: "string" } }, anyOf: [{ $ref: "#" }] })).toBe("unknown");
	});

	it("leaves out limits, formats, defaults and descriptions", () => {
		const schema = {
			type: "object",
			description: "A fetched page",
			properties: {
				data: { type: "string", minLength: 1, maxLength: 100, description: "Base64 data", format: "byte" },
				bytes: { type: "integer", minimum: 1, maximum: 10, default: 1, description: "Its size" },
				items: { type: "array", items: string, maxItems: 3, description: "Some items" },
			},
			required: ["data", "bytes", "items"],
		};
		expect(shapeOf(schema)).toBe("{ data, bytes, items: string[] }");
	});

	it("shows field names two levels below the top, and no shapes below that", () => {
		const level = (name: string, inner: object) => ({ type: "object", properties: { [name]: inner }, required: [name] });
		const deep = level("a", level("b", level("c", level("d", { type: "array", items: string }))));
		expect(shapeOf(deep)).toBe("{ a: { b: { c } } }");
		expect(shapeOf(level("a", level("b", { type: "object", properties: { c: { const: "x" }, d: { type: "array", items: string } } })))).toBe("{ a: { b: { c?, d? } } }");
		expect(shapeOf(level("a", level("b", string)), undefined, 0)).toBe("{ a }");
	});
});

// A long shape would make the line about its value longer than the line about the tool: `mcp`'s five answers were 245
// characters, a T3 project's 1,441.
describe("shownShape", () => {
	const string = { type: "string" };
	const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties) });
	const fields = (prefix: string, count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}${index}`, string]));

	it("is the whole shape while it fits in 160 characters", () => {
		const shape = shapeOf(object({ items: { type: "array", items: object(fields("field", 15)) } }));
		expect(shape.length).toBeLessThanOrEqual(160);
		expect(shownShape(object({ items: { type: "array", items: object(fields("field", 15)) } }))).toBe(shape);
	});

	it("goes up a level at a time while it does not, to the top-level names, per member of a union", () => {
		const deep = object({ a: object({ b: object(fields("deepField", 20)) }), c: string });
		expect(shownShape(deep)).toBe("{ a: { b }, c }");
		const wide = { anyOf: [object({ first: object(fields("innerField", 20)), kind: { const: "first" } }), object({ second: { type: "array", items: object(fields("itemField", 20)) } })] };
		expect(shownShape(wide)).toBe("{ first, kind } | { second }");
	});

	it("is { … } when even the top-level names do not fit, and points to the declaration", () => {
		expect(shownShape(object(fields("aLongFieldName", 15)))).toBe("{ … }: describeTool shows its fields");
		expect(shownShape({ anyOf: [object(fields("aLongFieldName", 15)), object(fields("anotherLongName", 15))] })).toBe("{ … }: describeTool shows its fields");
		// A list is not an object: its declaration shows its type, and a union's too.
		expect(shownShape({ type: "array", items: object(fields("aLongFieldName", 15)) })).toBe("{ … }[]: describeTool shows its type");
		expect(shownShape({ anyOf: [object(fields("aLongFieldName", 15)), string] })).toBe("{ … } | string: describeTool shows its type");
	});

	it("caps a shape that is not an object too, without saying it has fields", () => {
		expect(shownShape({ enum: Array.from({ length: 500 }, (_, index) => `value-${index}`) })).toBe("describeTool shows its type");
		expect(shownShape({ const: "x".repeat(300) })).toBe("describeTool shows its type");
		expect(shownShape({ type: "array", prefixItems: Array.from({ length: 100 }, () => ({ type: "number" })), items: false })).toBe("describeTool shows its type");
	});

	it("draws a runaway schema in bounded time, and one it cannot draw loses its own shape, not the section", { timeout: 20_000 }, () => {
		// Ten unions, each of all the others: 8.7 seconds before the visits were counted.
		const defs = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`T${index}`, { anyOf: Array.from({ length: 10 }, (_, other) => other).filter((other) => other !== index).map((other) => ({ $ref: `#/$defs/T${other}` })) }]));
		const started = performance.now();
		expect(shownShape({ $ref: "#/$defs/T0", $defs: defs })).toBe("unknown");
		expect(performance.now() - started).toBeLessThan(2_000);
		// Lists nested 20,000 deep overflowed the stack.
		let deep: unknown = string;
		for (let index = 0; index < 20_000; index++) deep = { type: "array", items: deep };
		expect(shownShape(deep)).toBe("describeTool shows its type");
		const broken = { type: "object", get properties(): never { throw new Error("a schema that cannot be read") } };
		const extensions = [defineExtension({ name: "odd", tools: [tool("good", "Good."), tool("deep", "Deep.", { structuredOutputSchema: deep as object }), tool("broken", "Broken.", { structuredOutputSchema: broken }), tool("after", "After.")] })];
		const section = catalogSection(extensions.flatMap((extension) => extension.tools ?? []), extensions)!;
		expect(section).toContain("- good: Good. → string\n- deep: Deep. → describeTool shows its type\n- broken: Broken. → describeTool shows its type\n- after: After. → string");
	});

	it("leaves the line of a tool whose cut shape matches another's its own: same as compares whole shapes", () => {
		const one = object(fields("aLongFieldName", 15));
		const other = object(fields("anotherLongName", 15));
		const extensions = [defineExtension({ name: "long", tools: [tool("one", "One.", { structuredOutputSchema: one }), tool("other", "Other.", { structuredOutputSchema: other }), tool("again", "Again.", { structuredOutputSchema: one })] })];
		const section = catalogSection(extensions.flatMap((extension) => extension.tools ?? []), extensions)!;
		expect(section).toContain("- one: One. → { … }: describeTool shows its fields\n- other: Other. → { … }: describeTool shows its fields\n- again: Again. → same as one");
	});
});

describe("catalogSection", () => {
	it("names the model's own tools once, lists every other on one line by namespace, and leaves out deferred and internal tools", () => {
		const extensions = [
			defineExtension({
				name: "own",
				tools: [
					tool("ssh", "Run a command over SSH. Long details nobody needs up front."),
					tool("bash", "Execute a bash command.", { callers: undefined }),
					tool("read", "Read a file.", { callers: ["model", "tools"] }),
					tool("pi.codemode.classify", "Internal."),
					tool("my-tool", "A tool whose name is not an identifier."),
				],
			}),
			defineExtension({ name: "threads", namespace: { name: "thread", description: "Other agents' threads" }, tools: [tool("thread_wait", "Wait for threads. Details.")] }),
			// An MCP server: its namespace has no listed tool, so no heading (the `mcp-servers` section names it).
			defineExtension({ name: "mcp:docs", namespace: { name: "mcp__docs", description: "Docs" }, tools: [tool("mcp__docs__search", "An MCP tool.", { deferred: true })] }),
		];
		const section = catalogSection(extensions.flatMap((extension) => extension.tools ?? []), extensions)!;
		// What a script gets is said of the call it makes: a plain `bash(...)` is not defined in a script.
		expect(section).toContain("Your own tools `bash` and `read` are not listed: scripts call them too, with the same arguments. In a script, `tools.bash` gives { output, exitCode, truncated, fullOutputPath? } (a nonzero exit resolves too: check exitCode); `tools.read` gives { type: \"text\", text } or an image block (show it with image()).");
		expect(section).not.toMatch(/`(?:bash|read)` gives/u);
		expect(section).not.toContain("- bash:");
		expect(section).not.toContain("Execute a bash command.");
		expect(section).not.toContain("```ts");
		expect(section).toContain("- ssh: Run a command over SSH.");
		expect(section).not.toContain("Long details");
		expect(section).toContain("## thread\nOther agents' threads\n- thread_wait: Wait for threads.");
		expect(section).toContain("- my_tool (my-tool): A tool whose name is not an identifier.");
		expect(section).not.toContain("mcp__docs");
		expect(section).not.toContain("pi.codemode");
		expect(section.indexOf("Your own tools")).toBeLessThan(section.indexOf("- ssh:"));
		expect(catalogSection([tool("mcp__docs__search", "x", { deferred: true })], [])).toBeUndefined();
	});

	it("names the tool above in the group whose shape a tool repeats, where that is shorter than the shape", () => {
		const page = { type: "object", properties: { url: { type: "string" }, title: { type: "string" }, notes: { type: "array", items: { type: "string" } } }, required: ["url", "title", "notes"] };
		const closed = { type: "object", properties: { closed: { type: "boolean" } }, required: ["closed"] };
		const extensions = [
			defineExtension({
				name: "pages",
				tools: [
					tool("page-open", "Open a page.", { structuredOutputSchema: page }),
					tool("page_close", "Close a page.", { structuredOutputSchema: closed }),
					tool("page_read", "Read a page.", { structuredOutputSchema: page }),
					tool("page_shut", "Shut a page.", { structuredOutputSchema: closed }),
					tool("page_note", "Note a page."),
					tool("page_act", "Act on a page.", { structuredOutputSchema: page }),
					tool("page_tell", "Tell a page."),
				],
			}),
			// Another group shows the shape again: a line refers only to a line above it in its own group.
			defineExtension({ name: "other", namespace: { name: "other", description: "" }, tools: [tool("other_read", "Read another page.", { structuredOutputSchema: page })] }),
		];
		const section = catalogSection(extensions.flatMap((extension) => extension.tools ?? []), extensions)!;
		expect(section).toContain(
			[
				"### Other tools",
				"- page_open (page-open): Open a page. → { url, title, notes: string[] }",
				"- page_close: Close a page. → { closed }",
				"- page_read: Read a page. → same as page_open",
				"- page_shut: Shut a page. → { closed }",
				"- page_note: Note a page. → string",
				"- page_act: Act on a page. → same as page_open",
				"- page_tell: Tell a page. → string",
			].join("\n"),
		);
		expect(section).toContain("## other\n- other_read: Read another page. → { url, title, notes: string[] }");
	});

	it("groups the bridge's thread_* tools as the thread namespace and leaves its other tools among the others, in order", () => {
		const bridge = defineExtension({
			name: "thread-tools",
			tools: [tool("thread_prompt", "Prompt a thread."), tool("schedule_task", "Create scheduled work."), tool("thread_wait", "Wait for threads."), tool("t3_queue", "Manage a queue.")],
		});
		const extensions = [defineExtension({ name: "own", tools: [tool("ssh", "Run a command over SSH.")] }), ...threadToolExtensions(bridge), defineExtension({ name: "html", tools: [tool("html_render", "Show a page.")] })];
		const section = catalogSection(extensions.flatMap((extension) => extension.tools ?? []), extensions)!;
		expect(section).toContain("### Other tools\n- ssh: Run a command over SSH. → string\n- schedule_task: Create scheduled work. → string\n- t3_queue: Manage a queue. → string\n- html_render: Show a page. → string");
		expect(section).toContain(`## thread\n${THREAD_NAMESPACE.description}\n- thread_prompt: Prompt a thread. → string\n- thread_wait: Wait for threads. → string`);
	});
});

it("ends each line of the harness's tools with what a script's call resolves to", () => {
	const extensions = harnessExtensions({ browser: true, web: { searxngUrl: "http://searxng:8080", readerUrl: "http://reader:8000" } });
	const section = catalogSection(extensions.flatMap((extension) => extension.tools ?? []), extensions)!;
	const page = "{ sessionId, url, title, status?, notes: string[], text, truncated, console: string[], evaluated?, downloads?: { url, name, path?, bytes?, type?, error? }[] }";
	expect(section.split("\n").filter((line) => line.startsWith("- "))).toEqual([
		"- ssh: Run a command on another machine over SSH, from the workspace with its ~/.ssh keys and config. → { output, truncated, fullOutputPath?, exitCode }",
		"- web_search: Search the public web. → { query, results: { title, url, snippet, engine?, published? }[] }",
		"- web_fetch: Read a web page and return its complete main-content Markdown. → string",
		`- browser_open: Open a page in a new tab of the user's browser, beside the tabs already open, for clicking, typing, JavaScript, or a screenshot. → ${page}`,
		"- browser_act: Run actions in an open browser page, by CSS selector or at a point of the view, attach workspace files to it, then return the page text; files it downloads are saved in the workspace. → same as browser_open",
		"- browser_snapshot: Read the current page text, title, URL, and console messages from an open browser page. → same as browser_open",
		'- browser_screenshot: Take a PNG screenshot of the whole page, or with view: true of only the view, whose points browser_act can click, and return an image block; call image(shot) in the same script to attach it. → { type: "image", data, mimeType: "image/png", bytes, view?: { width, height, scale } }',
		"- browser_close: Close an open browser page and its tab in the T3 Browser panel. → { closed }",
		"- summarize: Summarize or extract from a workspace file or supplied text in one model call. → string",
	]);
});

it("the harness's prompt is the catalog, fixed for the thread, describeTool() gives a listed tool's declaration, and describeNamespace() a declared namespace", { timeout: 60_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "claw-catalog-"));
	dirs.push(dir);
	const registry = createRegistry();
	for (const extension of harnessExtensions({ browser: true, web: { searxngUrl: "http://searxng:8080", readerUrl: "http://reader:8000" } })) registry.install(extension);
	for (const extension of threadToolExtensions(defineExtension({ name: "thread-tools", tools: [tool("thread_wait", "Wait for threads."), tool("schedule_task", "Create scheduled work.")] }))) registry.install(extension);
	const faux = fauxProvider({ provider: "faux" });
	const models = createModels();
	models.setProvider(faux.provider);
	const prompts: string[] = [];
	const descriptions: string[] = [];
	const record = (reply: AssistantMessage) => (context: TranscriptContext) => {
		// The system message in effect: its sections, and the tools offered to the model.
		const system = getCurrentSystemMessage(context.messages) as { sections?: Record<string, string>; toolsAdded?: { name: string; description: string }[] };
		prompts.push(system.sections?.codemode ?? "");
		descriptions.push(system.toolsAdded?.find((candidate) => candidate.name === "codemode")?.description ?? "");
		return reply;
	};
	faux.setResponses([
		record(fauxAssistantMessage([fauxToolCall("codemode", { code: 'return [await describeTool("ssh"), JSON.stringify(await describeNamespace("thread"))].join("\\n");' } as never, { id: "c1" })], { stopReason: "toolUse" })),
		record(fauxAssistantMessage("described")),
	]);
	const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "durable.db")), { models, registry, env: () => new NodeExecutionEnv({ cwd: dir }) }, ctx);
	try {
		const conversation = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: faux.models[0]!.id } } });
		await conversation.submit({ type: "input", content: "go" }, ctx);
		// A tool registered mid-thread: the prompt the thread started with stays as it was.
		registry.install(defineExtension({ name: "late", tools: [tool("late_tool", "Arrives late.")] }));
		await conversation.waitForIdle(ctx);

		const [first, second] = prompts;
		expect(first).toContain("Your own tools `read`, `write`, `edit` and `bash` are not listed");
		expect(first).toContain("- ssh: Run a command on another machine over SSH");
		expect(first, "ssh's details are not in the prompt").not.toContain("No terminal, no stdin");
		expect(first!.length, "the section stays small; a tool belongs on one line").toBeLessThan(5_000);
		expect(second).toBe(first);
		expect(second).not.toContain("late_tool");
		expect(descriptions[0]).toContain("lists the tools scripts can call, one line each, besides your own tools");

		const context = await conversation.context(ctx);
		const result = context.messages.find((message) => message.role === "toolResult") as { content: { type: string; text?: string }[] };
		const described = result.content.map((block) => block.text ?? "").join("\n");
		expect(described).toContain("No terminal, no stdin");
		expect(described).toContain("host: string");
		expect(first).toContain("## thread");
		expect(described, "describeNamespace() knows the namespace the extension declares").toContain('{"name":"thread","description":"Other agents\' threads');
		expect(described).toContain('"tools":["thread_wait"]');
	} finally {
		await harness.close(ctx);
	}
});
