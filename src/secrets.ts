// The harness's secrets: named values the agent writes as `${NAME}` (`default`) instead of the value, kept in
// an owner-only file beside the harness's data — never in `durable.db`, never in the model's context.
//
// The agent is trusted (it may use, and even read, its secrets); this is hygiene, not a boundary. A value is
// substituted inside a tool's execution, after the call's arguments are recorded, so the record keeps the placeholder;
// a shell command gets the secrets it names as environment variables instead; and every value that comes back in a
// tool's output is scrubbed to its placeholder before the model or the record sees it. Scrubbing matches exact
// values, so a transformed value (base64, a substring) passes, as GitHub Actions' masking does: it catches accidents.
import { chmodSync, closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineTool, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import type { McpOAuthState } from "@earendil-works/pi-mcp/oauth";
import { SECRETS_TOOL_DESCRIPTION } from "./prompts.ts";
import { arr, bool, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { literal, object } from "./schema.ts";

/** A secret's name: an environment variable's, so a shell can use it as one. */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;
/** Shorter values are not scrubbed: they would match unrelated output. */
const MIN_SCRUB_LENGTH = 8;
/** The shortest start of a value scrubbed where a text was cut short: a shorter one would match the end of unrelated
 * text, and shows little of a value of MIN_SCRUB_LENGTH or more. */
const MIN_CUT_PREFIX = 4;
const PLACEHOLDER = /\$\{([A-Z][A-Z0-9_]{0,127})(?::-([^}]*))?\}/g;

type Logger = { info(message: string, fields?: Record<string, unknown>): void; warn(message: string, fields?: Record<string, unknown>): void };
type Stored = {
	readonly secrets: Record<string, { value: string; updatedAt: string }>;
	/** Each MCP server's OAuth sign-in (`mcp/oauth.ts`): its client, tokens, and a pending authorization. */
	readonly oauth?: Record<string, McpOAuthState>;
};

/** Whether `text` from `at` to its end is the start of `value`, compared without a copy: most places differ at once. */
function startOfAt(text: string, at: number, value: string): boolean {
	for (let index = at; index < text.length; index++) if (text.charCodeAt(index) !== value.charCodeAt(index - at)) return false;
	return true;
}

export class SecretStore {
	readonly #path: string;
	#secrets: Stored["secrets"] = {};
	#oauth: NonNullable<Stored["oauth"]> = {};
	readonly #listeners = new Set<() => void>();

	constructor(path: string) {
		this.#path = path;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Stored>;
			this.#secrets = parsed.secrets ?? {};
			this.#oauth = parsed.oauth ?? {};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot read the secrets file ${path}: ${(error as Error).message}`);
		}
	}

	names(): { name: string; updatedAt: string }[] {
		return Object.entries(this.#secrets).map(([name, entry]) => ({ name, updatedAt: entry.updatedAt })).sort((a, b) => a.name.localeCompare(b.name));
	}

	get(name: string): string | undefined {
		return this.#secrets[name]?.value;
	}

	async save(name: string, value: string): Promise<void> {
		if (!SECRET_NAME.test(name)) throw new Error(`Not a secret name: ${name}. Use an environment variable's name, like GITHUB_TOKEN.`);
		this.#secrets = { ...this.#secrets, [name]: { value, updatedAt: new Date().toISOString() } };
		this.#write();
	}

	async delete(name: string): Promise<boolean> {
		if (this.#secrets[name] === undefined) return false;
		const { [name]: _removed, ...rest } = this.#secrets;
		this.#secrets = rest;
		this.#write();
		return true;
	}

	oauthState(server: string): McpOAuthState | undefined {
		return this.#oauth[server];
	}

	oauthServers(): string[] {
		return Object.keys(this.#oauth);
	}

	/** Saved without telling `subscribe`rs: a refreshed token is not a changed secret. `undefined` forgets the sign-in. */
	async saveOAuthState(server: string, state: McpOAuthState | undefined): Promise<void> {
		const { [server]: _previous, ...rest } = this.#oauth;
		this.#oauth = state === undefined ? rest : { ...rest, [server]: state };
		this.#write(false);
	}

	/** Called after every change of a named secret (a server whose config names one reconnects with the new value). */
	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** `text` with each `${NAME}` of a known secret replaced by its value (an unknown name with a default, by the default;
	 * an unknown name without one is left as it is). Answers the secrets it used. */
	substitute(text: string): { text: string; used: string[]; missing: string[] } {
		const used = new Set<string>();
		const missing = new Set<string>();
		const result = text.replace(PLACEHOLDER, (match, name: string, fallback: string | undefined) => {
			const value = this.get(name);
			if (value !== undefined) {
				used.add(name);
				return value;
			}
			if (fallback !== undefined) return fallback;
			missing.add(name);
			return match;
		});
		return { text: result, used: [...used], missing: [...missing] };
	}

	/** Replace `${NAME}` only where NAME is a secret: every other `${...}` (a fallback included) is left as written, : a
	 * tool's arguments (a file's content, a remote shell's command). */
	substituteKnown(text: string, used: Set<string>): string {
		return text.replace(PLACEHOLDER, (match, name: string) => {
			const value = this.get(name);
			if (value === undefined) return match;
			used.add(name);
			return value;
		});
	}

	/** The secrets a command names bare, as `$NAME` (not `${NAME}`). */
	namedBare(command: string): string[] {
		return Object.keys(this.#secrets).filter((name) => new RegExp(`\\$${name}(?![A-Za-z0-9_])`).test(command));
	}

	/** The known secrets a shell command names (`$NAME` or `${NAME…}`). */
	referenced(command: string): string[] {
		return Object.keys(this.#secrets).filter((name) => new RegExp(`\\$(?:\\{${name}(?:[:}]|-)|${name}(?![A-Za-z0-9_]))`).test(command));
	}

	/** `text` with every secret value in it replaced by its placeholder, and every OAuth token or client secret by a
	 * marker naming its server. */
	scrub(text: string): string {
		let result = text;
		for (const [value, placeholder] of this.#scrubbed()) {
			if (result.includes(value)) result = result.split(value).join(placeholder);
		}
		return result;
	}

	/** `text` that was cut short at its end, scrubbed (`scrub`), and with the start of a value it ends with as that
	 * value's placeholder too: the cut may fall inside a value. */
	scrubCut(text: string): string {
		const scrubbed = this.scrub(text);
		const cut = this.startAtEnd(scrubbed, MIN_CUT_PREFIX);
		return cut === undefined ? scrubbed : scrubbed.slice(0, -cut.length) + cut.placeholder;
	}

	/** `text` scrubbed (`scrub`), and with the start of a value that ends right before a "…" as that value's placeholder
	 * too: the bridge marks where it cut a text short with "…" (a report's message, an answer, a title, a snippet), and
	 * the cut may fall inside a value. */
	scrubMarkedCuts(text: string): string {
		let result = this.scrub(text);
		for (let index = result.indexOf("…"); index !== -1; index = result.indexOf("…", index + 1)) {
			const cut = this.startAtEnd(result.slice(0, index), MIN_CUT_PREFIX);
			if (cut === undefined) continue;
			result = result.slice(0, index - cut.length) + cut.placeholder + result.slice(index);
			index += cut.placeholder.length - cut.length;
		}
		return result;
	}

	/** The longest end of `text`, of `min` characters or more, that is the start of a value `scrub` replaces (and not all
	 * of it), with that value's placeholder. */
	startAtEnd(text: string, min: number): { length: number; placeholder: string } | undefined {
		let found: { length: number; placeholder: string } | undefined;
		for (const [value, placeholder] of this.#scrubbed()) {
			// A start of the value can only begin where the text has the value's first character, within its last
			// `value.length - 1` characters; the earliest such place is the longest start.
			for (let at = text.indexOf(value[0]!, Math.max(0, text.length - value.length + 1)); at !== -1 && text.length - at >= min && text.length - at > (found?.length ?? 0); at = text.indexOf(value[0]!, at + 1)) {
				if (startOfAt(text, at, value)) {
					found = { length: text.length - at, placeholder };
					break;
				}
			}
		}
		return found;
	}

	/** Each value `scrub` replaces, with what replaces it, the longest first. */
	#scrubbed(): [string, string][] {
		const values: [string, string][] = Object.entries(this.#secrets).map(([name, entry]) => [entry.value, "${" + name + "}"]);
		for (const [server, state] of Object.entries(this.#oauth)) {
			const marker = `[${server} OAuth credential]`;
			for (const value of [state.tokens?.access_token, state.tokens?.refresh_token, (state.clientInformation as { client_secret?: string } | undefined)?.client_secret]) {
				if (value !== undefined) values.push([value, marker]);
			}
		}
		return values.filter(([value]) => value.length >= MIN_SCRUB_LENGTH).sort(([a], [b]) => b.length - a.length);
	}

	#write(notify = true): void {
		const temporary = join(dirname(this.#path), `.secrets.${process.pid}.${Date.now()}.tmp`);
		const fd = openSync(temporary, "wx", 0o600);
		try {
			writeSync(fd, `${JSON.stringify({ secrets: this.#secrets, oauth: this.#oauth }, null, 2)}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		chmodSync(temporary, 0o600);
		renameSync(temporary, this.#path);
		if (notify) for (const listener of this.#listeners) listener();
	}
}

/** Every string in a JSON value, mapped. */
function mapStrings<T>(value: T, map: (text: string) => string): T {
	if (typeof value === "string") return map(value) as T;
	if (Array.isArray(value)) return value.map((item) => mapStrings(item, map)) as T;
	if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, map)])) as T;
	return value;
}

/**
 * The bridge's `schedule_task` with a webhook's signing secret taken from the harness's secrets: `${NAME}` in
 * `schedule.signature.secret`, and nowhere else. A task's prompt is text for a model, so a secret's name in it stays
 * a name: resolved there, the value would be written into every thread the task starts.
 */
export function withSigningSecret(tool: ToolRegistration, store: SecretStore, log: Logger): ToolRegistration {
	return {
		...tool,
		async execute(args, api, context) {
			const signature = (args as { schedule?: { signature?: { secret?: unknown } | null } } | undefined)?.schedule?.signature;
			if (typeof signature?.secret !== "string") return tool.execute(args, api, context);
			const used = new Set<string>();
			const secret = store.substituteKnown(signature.secret, used);
			if (used.size > 0) log.info("secrets used", { tool: tool.name, names: [...used], conversationId: api.conversationId });
			const schedule = (args as { schedule: object }).schedule;
			return tool.execute({ ...(args as object), schedule: { ...schedule, signature: { ...signature, secret } } } as never, api, context);
		},
	};
}

/** A single-quoted shell word. */
const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/**
 * `tool` with the secrets resolved where it runs and scrubbed from what it returns. A shell command (`bash`) gets the
 * secrets it names exported in front of it. A remote command (`ssh`) gets `${NAME}` replaced where NAME is a secret,
 * and everything else left to the remote shell; a bare `$NAME` of a secret is refused, since an export cannot reach
 * that shell. Any other tool gets `${NAME}` replaced in its arguments. Output streamed
 * while it runs and its result are scrubbed. Each use is logged (names only).
 */
export function withSecrets(tool: ToolRegistration, store: SecretStore, log: Logger): ToolRegistration {
	return {
		...tool,
		async execute(args, api, context) {
			const used = new Set<string>();
			let runArgs = args;
			if (tool.name === "bash" && typeof (args as { command?: unknown }).command === "string") {
				const command = (args as { command: string }).command;
				const names = store.referenced(command);
				for (const name of names) used.add(name);
				if (names.length > 0) runArgs = { ...(args as object), command: `${names.map((name) => `export ${name}=${shellQuote(store.get(name)!)}`).join("; ")}; ${command}` } as typeof args;
			} else if (tool.name === "ssh" && typeof (args as { command?: unknown }).command === "string") {
				const command = (args as { command: string }).command;
				const bare = store.namedBare(command);
				if (bare.length > 0) {
					throw new Error(`ssh: write ${bare.map((name) => `\${${name}}`).join(", ")} to put the secret${bare.length === 1 ? "" : "s"} into the remote command; $${bare[0]} would be the remote shell's own variable`);
				}
				runArgs = mapStrings(args, (text) => store.substituteKnown(text, used));
			} else {
				// Only the names of secrets: anything else that looks like a template (a compose or shell default such as
				// `${PORT:-8080}` in a file being written) is the tool's text, left as written. Defaults for unknown names
				// are `.mcp.json`'s expansion (`substitute`), not a tool argument's.
				runArgs = mapStrings(args, (text) => store.substituteKnown(text, used));
			}
			if (used.size > 0) log.info("secrets used", { tool: tool.name, names: [...used], conversationId: api.conversationId });
			// A value can be split between two chunks of output (and a character between two chunks of bytes): the end of
			// a chunk that starts a value is held back until the next chunk shows whether the value goes on. Without a
			// text of its own (bash's), a result's text is what streamed.
			const decoder = new TextDecoder();
			let held = "";
			const flush = (scrub: (text: string) => string) => {
				held += decoder.decode();
				if (held !== "") api.output(scrub(held));
				held = "";
			};
			const scrubbing = new Proxy(api, {
				get(target, key, receiver) {
					if (key === "retainedOutput") return () => (flush((text) => store.scrub(text)), target.retainedOutput());
					if (key !== "output") return Reflect.get(target, key, receiver);
					return (chunk: string | Uint8Array, skipped?: never) => {
						// Output was left out before this chunk: what was held ends where it was cut.
						if (skipped !== undefined) flush((text) => store.scrubCut(text));
						const text = store.scrub(held + (typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })));
						const start = text.length - (store.startAtEnd(text, 1)?.length ?? 0);
						held = text.slice(start);
						if (start > 0 || skipped !== undefined) target.output(text.slice(0, start), skipped);
					};
				},
			}) as ToolExecutionApi;
			try {
				const result = (await tool.execute(runArgs as never, scrubbing as never, context)) as ToolExecutionResult<JsonValue>;
				return mapStrings(result, (text) => store.scrub(text));
			} catch (error) {
				if (error instanceof Error) error.message = store.scrub(error.message);
				throw error;
			} finally {
				flush((text) => store.scrub(text));
			}
		},
	} as ToolRegistration;
}

/** `text`, when it is JSON, parsed, scrubbed and written again (`undefined` when it is not JSON). */
function scrubbedJson(text: string, store: SecretStore): string | undefined {
	let value: JsonValue;
	try {
		value = JSON.parse(text) as JsonValue;
	} catch {
		return undefined;
	}
	return JSON.stringify(mapStrings(value, (string) => store.scrubMarkedCuts(string)));
}

/**
 * `result` with a saved secret's value as its placeholder, and the start of one cut short with "…" too
 * (`scrubMarkedCuts`). A text that is the JSON of the result's object, as the
 * bridge's tools write it (`JSON.stringify`), is written again from the scrubbed object: in the JSON a value with a
 * newline, a quote or a backslash is escaped, and the scrub would not find it there.
 */
function scrubbedResult(result: ToolExecutionResult<JsonValue>, store: SecretStore): ToolExecutionResult<JsonValue> {
	const scrubbed = mapStrings(result, (text) => store.scrubMarkedCuts(text));
	if (result.output === undefined) return scrubbed;
	// A refusal is its JSON text alone (`{ error }`), with no object to write it from: the text's own is parsed.
	if (result.structuredOutput === undefined) return result.isError === true ? { ...scrubbed, output: result.output.map((block, index) => (block.type === "text" ? { ...block, text: scrubbedJson(block.text, store) ?? store.scrubMarkedCuts(block.text) } : scrubbed.output![index]!)) } : scrubbed;
	const json = JSON.stringify(result.structuredOutput);
	const text = JSON.stringify(scrubbed.structuredOutput);
	return { ...scrubbed, output: result.output.map((block, index) => (block.type === "text" && block.text === json ? { ...block, text } : scrubbed.output![index]!)) };
}

/**
 * `tool` for what is kept and read back as text (long-term memory): a secret's name in its arguments stays a name, as
 * in a scheduled task's prompt (`withSigningSecret`). Resolved there, the value would be stored, and come back in every
 * context it is recalled to. A value that is written out all the same is scrubbed to its placeholder on the way in,
 * and what the tool returns is scrubbed as any tool's.
 */
export function withSecretsKeptOut(tool: ToolRegistration, store: SecretStore): ToolRegistration {
	return {
		...tool,
		async execute(args, api, context) {
			try {
				return scrubbedResult((await tool.execute(mapStrings(args, (text) => store.scrub(text)) as never, api, context)) as ToolExecutionResult<JsonValue>, store);
			} catch (error) {
				if (error instanceof Error) error.message = store.scrub(error.message);
				throw error;
			}
		},
	} as ToolRegistration;
}

/** The thread tools that read threads back into a context. A value a person typed into a message, or one a tool printed
 * before its secret was saved, is stored as it was. */
const THREAD_READS: ReadonlySet<string> = new Set(["thread_search", "thread_read", "thread_log"]);

/** `tool` with a saved secret's value in what it returns (and in its error) as the secret's placeholder. */
function withResultsScrubbed(tool: ToolRegistration, store: SecretStore): ToolRegistration {
	return {
		...tool,
		async execute(args, api, context) {
			try {
				return scrubbedResult(cutEndsScrubbed((await tool.execute(args, api, context)) as ToolExecutionResult<JsonValue>, store), store);
			} catch (error) {
				if (error instanceof Error) error.message = store.scrub(error.message);
				throw error;
			}
		},
	} as ToolRegistration;
}

/** `thread_list` gives a thread's last message as its first 200 characters, with nothing to say it was cut (the
 * bridge's `orchestration.ts`): one that long may end inside a value. */
const LAST_MESSAGE_LENGTH = 200;

/** `result` with each text the bridge cut short (`{ text, truncated: true }`, as `t3_queue` gives a queued message, and
 * a `lastMessage` of LAST_MESSAGE_LENGTH) scrubbed as one (`SecretStore.scrubCut`), in its object and in a text that is
 * the object's JSON. */
function cutEndsScrubbed(result: ToolExecutionResult<JsonValue>, store: SecretStore): ToolExecutionResult<JsonValue> {
	const cut = (value: JsonValue): JsonValue => {
		if (Array.isArray(value)) return value.map(cut);
		if (value === null || typeof value !== "object") return value;
		const object = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cut(item!)]));
		if (typeof object.lastMessage === "string" && object.lastMessage.length === LAST_MESSAGE_LENGTH) object.lastMessage = store.scrubCut(object.lastMessage);
		return object.truncated === true && typeof object.text === "string" ? { ...object, text: store.scrubCut(object.text) } : object;
	};
	if (result.structuredOutput === undefined) return result;
	const json = JSON.stringify(result.structuredOutput);
	const structuredOutput = cut(result.structuredOutput);
	return { ...result, structuredOutput, ...(result.output === undefined ? {} : { output: result.output.map((block) => (block.type === "text" && block.text === json ? { ...block, text: JSON.stringify(structuredOutput) } : block)) }) };
}

/** The bridge's thread tools with the harness's secrets: `schedule_task` takes a webhook's signing secret by name
 * (`withSigningSecret`), the reading tools give a saved secret's value back as its placeholder (`withSecretsKeptOut`),
 * and every other tool does in what it returns (`withResultsScrubbed`): a report, a list's last message, a queued
 * message, a question card, a task's prompt, a project's script, a title, and whatever a later bridge adds. Their
 * arguments go through as written: a prompt, an edit or an answer is the agent's to word, and a value in it is what the
 * agent meant to send. */
export function withThreadSecrets(tools: readonly ToolRegistration[], store: SecretStore, log: Logger): ToolRegistration[] {
	return tools.map((tool) => (tool.name === "schedule_task" ? withSigningSecret(tool, store, log) : THREAD_READS.has(tool.name) ? withSecretsKeptOut(tool, store) : withResultsScrubbed(tool, store)));
}

/** What `secrets` answers, by action, as its text and as the value a script gets. */
const SECRETS_RESULT = union([object({ secrets: arr(object({ name: str(), updatedAt: opt(str()) })) }), object({ deleted: bool() }), object({ saved: str() })]);

/** The agent's own tool for its secrets: list their names, set one it already has, delete one. Scripts only. */
export function secretsTool(store: SecretStore): ToolRegistration {
	return defineTool({
		name: "secrets",
		description: SECRETS_TOOL_DESCRIPTION,
		parameters: object({
			action: union([literal("list"), literal("set"), literal("delete")]),
			name: opt(str({ pattern: SECRET_NAME.source })),
			value: opt(str()),
		}),
		structuredOutputSchema: SECRETS_RESULT,
		callers: ["tools"],
		async execute(args) {
			const answer = (value: Static<typeof SECRETS_RESULT>) => ({ output: [{ type: "text" as const, text: JSON.stringify(value) }], structuredOutput: value });
			if (args.action === "list") return answer({ secrets: store.names() });
			if (args.name === undefined) throw new Error(`${args.action} needs a name.`);
			if (args.action === "delete") return answer({ deleted: await store.delete(args.name) });
			if (args.value === undefined || args.value === "") throw new Error("set needs a value.");
			await store.save(args.name, args.value);
			return answer({ saved: args.name });
		},
	});
}
