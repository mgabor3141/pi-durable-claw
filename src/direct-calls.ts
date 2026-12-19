// A call the model makes to a tool only scripts call. The model is offered `codemode`, `read`, `write`, `edit`, `bash`
// (and the bridge's `request_secret` and `ask_user`); `ssh`, the web and browser tools, MCP tools and the rest are `callers: ["tools"]`.
// A model sometimes calls one of those directly anyway, and pi-durable answers "Tool ssh is not available", which tells
// it nothing about what to do instead: it may give up on a tool it has. This turns that answer into the call it meant, as a script to
// send: the same tool, the same arguments, inside `codemode`. A name no tool has gets a pointer to `api()`.
import { defineExtension, hook, ToolTask, type Extension, type RegistryReader, type ToolExecutionResult } from "@earendil-works/pi-durable";

const UNAVAILABLE = "tool_unavailable";

/** The answer to a direct call of `name` with `args`: a script-only tool's script, or how to find the tool meant. */
export function directCallAnswer(name: string, args: unknown, scriptTool: boolean): string {
	if (!scriptTool) {
		return `There is no tool named \`${name}\` to call directly. Call \`codemode\` and run \`await api(${JSON.stringify(name)})\` (a name that is no tool searches), or \`await api({ query, namespace? })\` for an MCP server's tools.`;
	}
	const argument = args === undefined || (typeof args === "object" && args !== null && Object.keys(args).length === 0) ? "" : JSON.stringify(args, null, 2);
	return [
		`\`${name}\` is called from a script, not directly: nothing ran. Call \`codemode\` with this code:`,
		"",
		"```js",
		`return await tools.${name}(${argument});`,
		"```",
	].join("\n");
}

/** The extension: `afterTool` on a call the model made that pi-durable refused as unavailable. */
export function directCallsExtension(registry: RegistryReader): Extension {
	return defineExtension({
		name: "direct-calls",
		hooks: [
			hook(ToolTask, {
				afterTool: (call, result): ToolExecutionResult | undefined => {
					if (call.parent !== undefined || !(result.diagnostics ?? []).some((diagnostic) => diagnostic.code === UNAVAILABLE)) return undefined;
					const tool = registry.snapshot().tools().find((entry) => entry.tool.name === call.name)?.tool;
					const scriptTool = tool !== undefined && (tool.callers === undefined || tool.callers.includes("tools"));
					// pi-durable shows its diagnostic after the output ("<harness>[error] Tool bash is not available"); say the same
					// thing the answer does, so the two do not read as a contradiction. The host's plain results (`host.ts`) leave
					// it out: the answer says it.
					const diagnostics = (result.diagnostics ?? []).map((diagnostic) =>
						diagnostic.code === UNAVAILABLE && scriptTool ? { ...diagnostic, message: `Tool ${call.name} is called from codemode scripts, not directly` } : diagnostic,
					);
					return { ...result, output: [{ type: "text", text: directCallAnswer(call.name, call.arguments, scriptTool) }], diagnostics };
				},
			}),
		],
	});
}
