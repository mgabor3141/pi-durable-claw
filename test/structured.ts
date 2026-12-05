// What a tool that answers with JSON as its text gives a script: the same value as `structuredOutput`, which its
// `structuredOutputSchema` allows, so `await tools.<name>()` resolves to an object and not to a string to parse.
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { expect } from "vitest";

/** `result`'s value for scripts: checked to be the JSON its text holds and valid by the tool's schema, as pi-durable checks it. */
export function structuredOf(tool: ToolRegistration, result: unknown): unknown {
	const { output, structuredOutput } = result as { output: { type: string; text?: string }[]; structuredOutput?: unknown };
	expect(tool.structuredOutputSchema, `${tool.name} declares what scripts get`).toBeDefined();
	const validator = compile(tool.structuredOutputSchema as never, { unresolvedRefs: "reject" });
	expect(validator.errors(structuredOutput), `${tool.name}'s structuredOutput matches its schema`).toEqual([]);
	expect(structuredOutput, `${tool.name}'s structuredOutput is the value its text holds`).toEqual(JSON.parse(output.map((block) => block.text ?? "").join("")));
	return structuredOutput;
}
