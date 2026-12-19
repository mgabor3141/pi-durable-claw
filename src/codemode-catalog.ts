/**
 * The `codemode` prompt section as a catalog: every tool a script can call on one line, a few in full, the rest's details
 * on demand with `api(name)`.
 *
 * pi-durable's section declares tools in full until a token budget runs out, cheapest first, and leaves the others
 * unnamed; `inlineBudget` now defaults to 0, so its declarations come from `api()` instead. claw passes an unlimited
 * budget and replaces the section with a catalog: the agent sees that every tool exists and what it is for, and reads
 * a tool's declaration when it first needs it, as tool search works in Claude Code, Codex and the MCP client guidance
 * (a catalog of names and one line, then the full definition on demand).
 *
 * - Tools the model also calls directly (`read`, `write`, `edit`, `bash`): not repeated, since their definitions are
 *   in the request already; one sentence says scripts call them as `tools.<name>(args)`, with the same arguments, and what each returns.
 *   What each returns is said of the call a script makes, `tools.read`: said of the plain name, it reads as if a
 *   script could call `read(...)`, which fails ("read is not defined").
 * - Every other tool: `- <name>: <first sentence of its description> → <what the call resolves to>`, grouped by the
 *   namespace its extension declares, as pi-durable groups them. Only namespaces with a listed tool get a heading.
 *   The arrow says what a script gets back, `string` or an object's fields (`shapeOf`), because the first sentence does
 *   not: it says what the tool does for the model ("return its complete main-content Markdown"), and an agent that went
 *   by it wrote `String(await tools.web_fetch({ url }))` and got `[object Object]`; the declaration, which said object,
 *   was never read. Limits and descriptions stay out: the line is about the shape, and `api(name)` has the rest.
 *   A tool whose shape a tool above it in its group has shown says `same as <that tool>` instead, where that is shorter.
 * - Deferred tools (MCP servers') stay out, as in pi-durable: `api()` finds them, and the `mcp-servers`
 *   section names the servers. pi-durable's section names every declared namespace, also an MCP server's without
 *   listed tools; here they are not repeated, since `mcp-servers` names them.
 *
 * The section is rendered once per thread, like the rest of the prompt (`fixed-prompt.ts`), so this extension must come
 * before `fixedPromptExtension` among the selected extensions: wraps apply in that order, the first innermost.
 */
import { defineExtension, wrapSection, type Extension, type ToolNamespace, type ToolRegistration, type Wrap } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, namespacesOf } from "@earendil-works/pi-durable/codemode";
import { resolveSchemaRef, toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";

/** What a script gets from each tool the model also calls directly, where it differs from what the model sees. */
const SCRIPT_RESULTS: Readonly<Record<string, string>> = {
	read: '{ type: "text", text } or an image block (show it with image())',
	bash: "{ output, exitCode, truncated, fullOutputPath? } (a nonzero exit resolves too: check exitCode)",
	write: "its message",
	edit: "its message",
};
/** pi-durable's internal tools (`models.*`), which scripts reach only through globals. */
const INTERNAL_PREFIX = "pi.codemode.";
const SUMMARY_MAX = 200;

const HEADER = "Tools scripts can call, as `await tools.<name>(args)`, one line each: before you first call one, `await api(name)` gives its description and TypeScript declaration; `await api({ query, namespace? })` searches for one by what it does.";
const MCP_LINE = "MCP tools are not listed: `await api(\"<server>\")` lists a server's tools, and `await api({ query, namespace? })` searches them.";

/** Whether the model is offered the tool too (pi-durable's default `callers` is both). */
const direct = (tool: ToolRegistration) => tool.callers === undefined || tool.callers.includes("model");

/** The sentence about the tools the model also calls directly, which the list leaves out. */
function directLine(tools: readonly ToolRegistration[]): string | undefined {
	if (tools.length === 0) return undefined;
	const names = tools.map((tool) => `\`${toCodemodeIdentifier(tool.name)}\``);
	const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
	const results = tools.flatMap((tool) => (SCRIPT_RESULTS[tool.name] === undefined ? [] : [`\`tools.${toCodemodeIdentifier(tool.name)}\` gives ${SCRIPT_RESULTS[tool.name]}`]));
	const calls = tools.map((tool) => `\`tools.${toCodemodeIdentifier(tool.name)}(args)\``);
	const callList = calls.length === 1 ? calls[0] : `${calls.slice(0, -1).join(", ")} and ${calls.at(-1)}`;
	return `Your own tools ${list} are not listed: scripts call them as ${callList}, with the same arguments.${results.length === 0 ? "" : ` In a script, ${results.join("; ")}.`}`;
}

/** The codemode tool's sentence about the section, and the catalog's. */
const SECTION_SENTENCE = "the tools and namespaces in the `codemode` section.";
const CATALOG_SENTENCE = "the `codemode` section of the system prompt lists the tools scripts can call, one line each, besides your own tools, which scripts call as `tools.<name>(args)`; `await api(name)` gives a tool's declaration, and `await api({ query })` searches.";

/** A description's first sentence, on one line: what the catalog says about a tool. */
export function summaryOf(description: string): string {
	const paragraph = (description.trim().split(/\n\s*\n/u)[0] ?? "").replace(/\s+/gu, " ").trim();
	const sentence = firstSentence(paragraph);
	return sentence.length > SUMMARY_MAX ? `${sentence.slice(0, SUMMARY_MAX - 1)}…` : sentence;
}

/** Up to the first ., ! or ? before a space or the end, outside brackets and backticks: in `{ path, machine? }`, `(e.g.
 * a.b)` or `` `x.y` `` it is part of the sentence, and cutting there left `copy_file`'s line at "{ path, machine?". */
function firstSentence(paragraph: string): string {
	let depth = 0;
	let code = false;
	for (let index = 0; index < paragraph.length; index++) {
		const char = paragraph[index]!;
		if (char === "`") code = !code;
		else if (code) continue;
		else if ("([{".includes(char)) depth++;
		else if (")]}".includes(char)) depth = Math.max(0, depth - 1);
		else if (depth === 0 && ".!?".includes(char) && (index + 1 === paragraph.length || paragraph[index + 1] === " ")) return paragraph.slice(0, index + 1);
	}
	return paragraph;
}

/** Field shapes too plain to be worth showing: a field without a shape after its name is one of these. */
const PLAIN = new Set(["string", "number", "boolean", "null", "object", "unknown"]);

/**
 * What a script's call resolves to, in short, as TypeScript reads: `string` for a tool without an output schema (its
 * text), else the value's field names (`?` when optional), with the shape of fields that are objects, lists, unions or
 * constants, down to `depth` levels below the top. Limits and descriptions stay in `api(name)`. Local `$ref`s
 * resolve against `root`, by pointer (`#/$defs/Node`) or by `$id` (pi-schema's `recursive()`). A tree's node is shown
 * again in its children, a level down each time; a schema met again inside itself at the same level (a list of itself,
 * a union with itself) would never end, and is `unknown`. Past VISITS schemas, what is left is `unknown` too.
 */
export function shapeOf(schema: unknown, root: unknown = schema, depth = 2, inside: readonly (readonly [unknown, number])[] = [], visits = { left: VISITS }): string {
	if (schema === undefined) return "string";
	if (--visits.left < 0) return "unknown";
	let node = schema;
	for (const seen = new Set<unknown>(); typeof node === "object" && node !== null && typeof (node as { $ref?: unknown }).$ref === "string" && !seen.has(node); ) {
		seen.add(node);
		const ref = (node as { $ref: string }).$ref;
		node = resolveSchemaRef(ref, root) ?? withId(root, ref) ?? node;
	}
	if (typeof node !== "object" || node === null || inside.some(([above, level]) => above === node && level === depth)) return "unknown";
	const at = node as Record<string, unknown>;
	const down = (child: unknown, levels: number) => shapeOf(child, root, levels, [...inside, [node, depth]], visits);
	const variants = at.anyOf ?? at.oneOf;
	if (Array.isArray(variants) && variants.length > 0) return union(variants.map((variant) => down(variant, depth)));
	if (at.const !== undefined) return JSON.stringify(at.const);
	if (Array.isArray(at.enum)) return union(at.enum.map((value) => JSON.stringify(value)));
	if (Array.isArray(at.type)) return union(at.type.map((type) => down({ ...at, type }, depth)));
	if (Array.isArray(at.prefixItems)) return `[${at.prefixItems.map((item) => down(item, depth)).join(", ")}]`;
	if (at.type === "array") {
		const item = down(at.items ?? {}, depth);
		return members(item).length > 1 ? `(${item})[]` : `${item}[]`;
	}
	if (at.type === "object" || at.properties !== undefined) {
		if (depth < 0 && at.properties !== undefined) return "{ … }";
		const required = new Set(Array.isArray(at.required) ? at.required : []);
		const fields = Object.entries((at.properties ?? {}) as Record<string, unknown>).map(([name, field]) => {
			const shape = depth > 0 ? down(field, depth - 1) : "";
			return `${name}${required.has(name) ? "" : "?"}${shape === "" || PLAIN.has(shape) ? "" : `: ${shape}`}`;
		});
		return fields.length === 0 ? "object" : `{ ${fields.join(", ")} }`;
	}
	return at.type === "integer" ? "number" : typeof at.type === "string" ? at.type : "unknown";
}

/** The longest shape a line shows. Picked by the catalog with the bridge's output schemas: the browser tools' page (157
 * characters, so one more field shows it a level less deep), `t3_queue`'s three answers (122) and `thread_wait`'s
 * reports (160 at one level down) fit; `mcp`'s five answers (245) and a T3 project (1,441) do not. */
const SHAPE_MAX = 160;

/** How many schemas one shape visits at most; past that, the rest is `unknown`. Unions that refer to each other are
 * visited again on every path: ten of them took 8.7 seconds, and the prompt waits for it. */
const VISITS = 3_000;

/** A shape that cannot be shown on a line: too long even cut, or one this cannot draw. */
const UNSHOWN = "api(name) shows its type";

/**
 * A tool's shape on its line: as many levels down as fit in SHAPE_MAX, then the top-level field names; then objects as
 * `{ … }`, whose declaration has the rest (its fields, or for a list or a union its type). A shape still too long (an
 * enum of hundreds of values), or one that throws (nested past the stack), is UNSHOWN: that tool's line loses its
 * shape, and the section keeps every line.
 */
export function shownShape(schema: unknown): string {
	try {
		for (const depth of [2, 1, 0]) {
			const shape = shapeOf(schema, schema, depth);
			if (shape.length <= SHAPE_MAX) return shape;
		}
		const outline = shapeOf(schema, schema, -1);
		if (outline.length <= SHAPE_MAX) return `${outline}: api(name) shows its ${outline === "{ … }" ? "fields" : "type"}`;
	} catch {
		// UNSHOWN below.
	}
	return UNSHOWN;
}

/** A union of shapes, each member once: `string | null` and `null` make `string | null`. */
function union(shapes: readonly string[]): string {
	return [...new Set(shapes.flatMap(members))].join(" | ");
}

/** A shape's members if it is a union: split at its own ` | `, not at one inside brackets or a string. */
function members(shape: string): string[] {
	const found: string[] = [];
	let depth = 0;
	let quoted = false;
	let start = 0;
	for (let index = 0; index < shape.length; index++) {
		const char = shape[index]!;
		if (quoted) {
			if (char === "\\") index++;
			else if (char === '"') quoted = false;
		} else if (char === '"') quoted = true;
		else if ("([{".includes(char)) depth++;
		else if (")]}".includes(char)) depth--;
		else if (depth === 0 && shape.startsWith(" | ", index)) {
			found.push(shape.slice(start, index));
			start = index + 3;
		}
	}
	return [...found, shape.slice(start)];
}

/** The subschema of `schema` whose `$id` is `id`. */
function withId(schema: unknown, id: string, seen = new Set<unknown>()): unknown {
	if (typeof schema !== "object" || schema === null || seen.has(schema)) return undefined;
	seen.add(schema);
	if ((schema as { $id?: unknown }).$id === id) return schema;
	for (const child of Object.values(schema)) {
		const found = withId(child, id, seen);
		if (found !== undefined) return found;
	}
	return undefined;
}

/** A group's lines. A tool that resolves to the same shape as one above it in the group says `same as <that tool>`
 * where that is shorter: the browser tools that return a page would repeat its nine fields three times. */
function lines(tools: readonly ToolRegistration[]): string {
	const first = new Map<string, string>();
	return tools
		.map((tool) => {
			const id = toCodemodeIdentifier(tool.name);
			// The same value is told by its whole shape, which two long ones cut to `{ … }` need not share. One that cannot
			// be drawn is the same as none.
			const whole = (() => {
				try {
					return shapeOf(tool.structuredOutputSchema);
				} catch {
					return undefined;
				}
			})();
			const shape = shownShape(tool.structuredOutputSchema);
			const same = whole !== undefined && first.has(whole) ? `same as ${first.get(whole)}` : undefined;
			if (same === undefined && whole !== undefined) first.set(whole, id);
			return `- ${id === tool.name ? id : `${id} (${tool.name})`}: ${summaryOf(tool.description)} → ${same !== undefined && same.length < shape.length ? same : shape}`;
		})
		.join("\n");
}

/** The section's text, for the tools scripts can call, grouped by the namespaces the selected `extensions` declare.
 * `undefined` without any tool, as pi-durable's section without tools. */
export function catalogSection(callable: readonly ToolRegistration[], extensions: readonly Extension[]): string | undefined {
	const tools = callable.filter((tool) => !tool.name.startsWith(INTERNAL_PREFIX) && tool.deferred !== true);
	if (tools.length === 0) return undefined;
	const namespaces = namespacesOf(extensions);
	const own = tools.filter(direct);
	const rest = tools.filter((tool) => !direct(tool));
	const loose = rest.filter((tool) => !namespaces.has(tool.name));
	const grouped = new Map<string, { namespace: ToolNamespace; tools: ToolRegistration[] }>();
	for (const tool of rest) {
		const namespace = namespaces.get(tool.name);
		if (namespace === undefined) continue;
		const group = grouped.get(namespace.name) ?? { namespace, tools: [] };
		group.tools.push(tool);
		grouped.set(namespace.name, group);
	}
	const parts = [[HEADER, directLine(own), MCP_LINE].filter((part) => part !== undefined).join(" ")];
	if (loose.length > 0) parts.push(`### Other tools\n${lines(loose)}`);
	for (const { namespace, tools: members } of [...grouped.values()].sort((a, b) => a.namespace.name.localeCompare(b.namespace.name))) {
		const description = namespace.description.trim();
		parts.push(`## ${namespace.name}${description ? `\n${description}` : ""}\n${lines(members)}`);
	}
	return parts.join("\n\n");
}

/**
 * The catalog: wraps the `codemode` section (and the codemode tool's sentence about it). Select it before
 * `fixedPromptExtension`, so the fixed prompt keeps what this renders.
 */
export function codemodeCatalogExtension(): Extension {
	const tool: Wrap = {
		kind: "tool",
		tool: CODEMODE_TOOL_NAME,
		wrap: (codemode: ToolRegistration) => {
			if (!codemode.description.includes(SECTION_SENTENCE)) throw new Error(`codemode catalog: the codemode tool's description no longer says "${SECTION_SENTENCE}"`);
			return { ...codemode, description: codemode.description.replace(SECTION_SENTENCE, CATALOG_SENTENCE) };
		},
	};
	return defineExtension({
		name: "codemode-catalog",
		wraps: [
			wrapSection("codemode", (section) => ({ ...section, render: (input) => catalogSection(input.agent.callable, input.agent.extensions) })),
			tool,
		],
	});
}
