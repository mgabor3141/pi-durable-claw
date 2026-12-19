import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import { directCallsExtension } from "./direct-calls.ts";

/**
 * Model-facing ergonomics for tool results: concise validation errors with the expected call signature, no copy of the
 * received arguments, and a warning for unknown fields in open schemas. The tool still runs when its schema is open.
 */

type ToolShape = { readonly parameters?: unknown; readonly structuredOutputSchema?: object };
type RegistryShape = Parameters<typeof directCallsExtension>[0];

/** A schema's declared top-level properties, when it is an open object schema without a union at the root. */
function objectProperties(schema: unknown): string[] | undefined {
	if (typeof schema !== "object" || schema === null) return undefined;
	const at = schema as Record<string, unknown>;
	if (at.type !== "object" || typeof at.properties !== "object" || at.properties === null) return undefined;
	if (at.anyOf !== undefined || at.oneOf !== undefined || at.allOf !== undefined || at.$ref !== undefined || at.patternProperties !== undefined) return undefined;
	return Object.keys(at.properties as Record<string, unknown>);
}

/** Is this an open object schema, not a union, reference or a closed object? */
function isOpenObjectSchema(schema: unknown): boolean {
	if (typeof schema !== "object" || schema === null) return false;
	const at = schema as Record<string, unknown>;
	if (at.anyOf !== undefined || at.oneOf !== undefined || at.$ref !== undefined) return false;
	return at.type === "object" && typeof at.properties === "object" && at.properties !== null;
}

/** Whether an object schema explicitly allows properties it does not name. */
function allowsExtra(schema: unknown): boolean {
	if (!isOpenObjectSchema(schema)) return false;
	return (schema as { additionalProperties?: unknown }).additionalProperties !== false;
}

/** Render a JSON Schema as a compact TypeScript type. */
function renderType(schema: unknown): string {
	if (typeof schema !== "object" || schema === null) return "unknown";
	const at = schema as Record<string, unknown>;
	if (Array.isArray(at.enum)) return at.enum.map((value) => JSON.stringify(value)).join(" | ");
	if (at.const !== undefined) return JSON.stringify(at.const);
	if (Array.isArray(at.anyOf)) return at.anyOf.map(renderType).join(" | ");
	if (Array.isArray(at.oneOf)) return at.oneOf.map(renderType).join(" | ");
	if (at.type === "array") return renderType(at.items ?? {}) + "[]";
	if (at.type === "object" && typeof at.properties === "object" && at.properties !== null) {
		const required = new Set(Array.isArray(at.required) ? at.required : []);
		const fields = Object.entries(at.properties as Record<string, unknown>).map(([key, value]) => key + (required.has(key) ? "" : "?") + ": " + renderType(value));
		return "{ " + fields.join("; ") + " }";
	}
	if (at.type === "string") return "string";
	if (at.type === "number" || at.type === "integer") return "number";
	if (at.type === "boolean") return "boolean";
	if (at.type === "null") return "null";
	if (Array.isArray(at.type)) return at.type.map((type) => typeof type === "string" ? type : "unknown").join(" | ");
	return "unknown";
}

/** A callable identifier for a tool name. */
function identifier(name: string): string {
	return name.replace(/[^A-Za-z0-9_]/gu, "_").replace(/^([0-9])/u, "n_$1");
}

/** The expected signature, compact, or the top-level field names when its type is too large. */
export function expectedSignature(name: string, tool: ToolShape): string {
	const schema = tool.parameters as Record<string, unknown> | undefined;
	const type = schema === undefined ? "unknown" : renderType(schema);
	if (type !== "unknown" && type.length <= 400) return identifier(name) + "(args: " + type + ")";
	const fields = objectProperties(schema);
	return fields === undefined ? identifier(name) + "(args: unknown)" : identifier(name) + "({ " + fields.join(", ") + " })";
}

/** The validation message without pi-ai's copy of the arguments, followed by the expected signature. */
export function conciseValidation(message: string, name: string, tool: ToolShape): string {
	const cut = message.indexOf("\n\nReceived arguments:");
	const head = (cut === -1 ? message : message.slice(0, cut)).trimEnd();
	const prefix = "Validation failed for tool \"" + name + "\":";
	const header = head.startsWith(prefix) ? "Invalid arguments for " + name + ":" + head.slice(prefix.length) : head;
	return header + "\nExpected: " + expectedSignature(name, tool);
}

/** A warning about argument names the tool does not declare, for an open top-level argument schema. */
export function unknownArgumentWarning(name: string, tool: ToolShape, value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const fields = objectProperties(tool.parameters);
	if (fields === undefined || !allowsExtra(tool.parameters)) return undefined;
	const unknown = Object.keys(value as Record<string, unknown>).filter((key) => !fields.includes(key));
	if (unknown.length === 0) return undefined;
	const quoted = unknown.map((key) => JSON.stringify(key)).join(", ");
	const valid = fields.length === 0 ? "none" : fields.join(", ");
	return "Warning: " + name + " has no parameter " + quoted + "; ignored. Valid parameters: " + valid + ".";
}

/** Add the expected signature to invalid-argument failures and warn about ignored unknown fields. */
export function toolResultsExtension(registry: RegistryShape) {
	return defineExtension({
		name: "tool-results",
		hooks: [
			hook(ToolTask, {
				afterTool: (call, result) => {
					const tool = registry.snapshot().tools().find((entry) => entry.tool.name === call.name)?.tool;
					const invalid = (result.diagnostics ?? []).find((diagnostic) => diagnostic.code === "invalid_arguments");
					if (invalid !== undefined && tool !== undefined) {
						const message = conciseValidation(invalid.message, call.name, tool as ToolShape);
						return {
							...result,
							output: [],
							diagnostics: (result.diagnostics ?? []).map((diagnostic) => diagnostic === invalid ? { ...diagnostic, message } : diagnostic),
							isError: true,
						};
					}
					if (result.isError === true || tool === undefined) return undefined;
					const warning = unknownArgumentWarning(call.name, tool as ToolShape, call.arguments);
					if (warning === undefined) return undefined;
					const output = [...(result.output ?? []), { type: "text" as const, text: warning }];
					const structured = result.structuredOutput;
					const structuredSchema = tool.structuredOutputSchema;
					if (structured !== undefined && structuredSchema !== undefined && allowsExtra(structuredSchema) && typeof structured === "object" && structured !== null && !Array.isArray(structured)) {
						return { ...result, output, structuredOutput: { ...structured as Record<string, unknown>, _warning: warning } };
					}
					return { ...result, output };
				},
			}),
		],
	});
}
