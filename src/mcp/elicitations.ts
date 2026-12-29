// Interactive MCP elicitations: what a server asks the user during a tool call (`elicitation/create`, form mode), and how
// a T3 approval card answers it. The shapes and the consent logic follow T3 Code's own MCP elicitation handling
// (`CodexMcpElicitation.ts` / `ClaudeAdapter.ts`): metadata names the app, options offer once / session / always when
// the requested form offers them, and the response tells the server which persistence the person chose (`_meta.persist`).
// URL elicitations and forms an approval card cannot answer are cancelled, as T3 does, with a log line.
import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { ToolPark } from "@earendil-works/pi-durable";
import type { T3Attachment } from "@mgabor3141/pi-durable-t3";
import type { ApprovalDecision, ApprovalOption } from "@mgabor3141/pi-durable-t3";

/** A tool call's MCP server request for input, routed to the thread owning the call. */
export interface McpElicitationInteraction {
	readonly server: string;
	readonly conversationId: number;
	/** The tool execution API: its task's signal and memo make the approval card durable across a park. */
	readonly api: Parameters<T3Attachment["requestApproval"]>[0];
	readonly context: Context;
	/** Set when the approval card parked the call; the tool returns this park and reruns after the answer. */
	park?: ToolPark;
	/** Abort the in-flight MCP tool call when the call parks on an approval card. */
	abort?: () => void;
}

export interface McpElicitationParams {
	readonly mode?: unknown;
	readonly message?: unknown;
	readonly requestedSchema?: unknown;
	readonly url?: unknown;
	readonly elicitationId?: unknown;
	readonly _meta?: unknown;
}

export type McpElicitationAction = "accept" | "decline" | "cancel";

export interface McpElicitationResponse {
	readonly action: McpElicitationAction;
	readonly content?: Record<string, unknown>;
	readonly _meta?: { readonly persist: "session" | "always" };
}

type PersistenceDecision = Extract<ApprovalDecision, "acceptForSession" | "acceptAlways">;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOf(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** A stable JSON rendering, so a repeated request gets the same card key. */
function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
	if (isRecord(value)) {
		const keys = Object.keys(value).sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
	}
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
	return JSON.stringify(value ?? null);
}

/** The `elicitation/create` message, or `""` when the request is malformed. */
export function elicitationMessage(params: McpElicitationParams): string {
	return stringOf(params.message) ?? "";
}

export function elicitationMode(params: McpElicitationParams): string {
	return stringOf(params.mode) ?? "form";
}

function metadataOf(params: McpElicitationParams): Record<string, unknown> | undefined {
	return isRecord(params._meta) ? params._meta : undefined;
}

function formOf(params: McpElicitationParams): { readonly properties: Record<string, Record<string, unknown>>; readonly required: readonly string[] } | undefined {
	if (elicitationMode(params) !== "form") return undefined;
	const schema = params.requestedSchema;
	if (!isRecord(schema)) return undefined;
	const rawProperties = schema.properties;
	if (!isRecord(rawProperties)) return undefined;
	const properties: Record<string, Record<string, unknown>> = {};
	for (const [key, value] of Object.entries(rawProperties)) {
		if (isRecord(value)) properties[key] = value;
	}
	const required = Array.isArray(schema.required) ? schema.required.filter((value): value is string => typeof value === "string") : [];
	return { properties, required };
}

type FieldOption = { readonly value: string; readonly label: string };

function fieldOptions(field: Record<string, unknown>): FieldOption[] {
	if (Array.isArray(field.oneOf)) {
		return field.oneOf.flatMap((option) => {
			if (!isRecord(option) || typeof option.const !== "string") return [];
			const title = stringOf(option.title);
			return [{ value: option.const, label: title ?? option.const }];
		});
	}
	if (Array.isArray(field.enum)) {
		const names = Array.isArray(field.enumNames) ? field.enumNames : [];
		return field.enum.flatMap((value, index) => {
			if (typeof value !== "string") return [];
			const label = names[index];
			return [{ value, label: typeof label === "string" && label !== "" ? label : value }];
		});
	}
	return [];
}

function persistenceDecision(value: string): PersistenceDecision | null {
	const normalized = value.toLowerCase();
	if (normalized.includes("session")) return "acceptForSession";
	if (["always", "permanent", "forever", "persistent"].some((word) => normalized.includes(word))) return "acceptAlways";
	return null;
}

const SESSION_SCOPE_WORDS = new Set(["current", "during", "entire", "for", "in", "only", "session", "the", "this", "whole"]);
const APPROVING_CHOICE_WORDS = new Set(["accept", "accepted", "allow", "allowed", "approve", "approved", "enable", "enabled", "grant", "granted", "ok", "permit", "permitted", "persist", "remember", "trust", "trusted", "unblock", "unblocked", "yes"]);
const NEGATED_CHOICE_WORDS = new Set(["ban", "banned", "block", "blocked", "cancel", "canceled", "cancelled", "cannot", "cant", "decline", "declined", "deny", "denied", "disable", "disabled", "disallow", "disallowed", "dismiss", "dismissed", "dont", "forbid", "forbidden", "never", "no", "not", "prevent", "prevented", "prohibit", "prohibited", "refuse", "refused", "reject", "rejected", "revoke", "revoked", "skip", "skipped", "stop", "wont"]);

/** Whole words only, camelCase split first, so "unblock" is not read as a denial. */
function isApprovingSessionChoice(value: string): boolean {
	if (persistenceDecision(value) !== "acceptForSession") return false;
	const words = value
		.replace(/['’]/g, "")
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.split(/[^a-z]+/)
		.filter((word) => word.length > 0);
	if (words.length === 0 || words.some((word) => NEGATED_CHOICE_WORDS.has(word))) return false;
	return words.every((word) => SESSION_SCOPE_WORDS.has(word)) || words.some((word) => APPROVING_CHOICE_WORDS.has(word));
}

/** Whether the form offers an approving session-scope choice (T3 Claude's session grant check). */
export function mcpElicitationOffersSessionApproval(params: McpElicitationParams): boolean {
	const form = formOf(params);
	if (form === undefined) return false;
	return Object.values(form.properties).some((field) => fieldOptions(field).some((option) => isApprovingSessionChoice(option.value)));
}

function isPersistenceField(key: string, field: Record<string, unknown>): boolean {
	return persistenceDecision(key) !== null || key.toLowerCase() === "persist" || persistenceDecision(stringOf(field.title) ?? "") !== null || persistenceDecision(stringOf(field.description) ?? "") !== null;
}

/** What a card shows for this request: the app name from metadata (else the server), and the decisions it offers. */
export function describeMcpElicitation(params: McpElicitationParams, serverName: string): { readonly appName: string; readonly options: readonly ApprovalOption[] } {
	const metadata = metadataOf(params);
	const target = metadata !== undefined && isRecord(metadata.target) ? metadata.target : undefined;
	const toolParams = metadata !== undefined && isRecord(metadata.tool_params) ? metadata.tool_params : undefined;
	const message = elicitationMessage(params);
	const appName =
		stringOf(metadata?.app_name) ??
		stringOf(metadata?.appName) ??
		stringOf(metadata?.app) ??
		stringOf(target?.app) ??
		stringOf(target?.name) ??
		stringOf(toolParams?.app_name) ??
		stringOf(toolParams?.app) ??
		message.match(/^Allow ChatGPT to use (.+?)\?$/i)?.[1] ??
		stringOf(metadata?.connector_name) ??
		stringOf(metadata?.connectorName) ??
		serverName;
	const persistenceOptions = new Map<PersistenceDecision, string>();
	const persist = metadata?.persist;
	const persistValues = typeof persist === "string" ? [persist] : Array.isArray(persist) ? persist.filter((value): value is string => typeof value === "string") : [];
	for (const value of persistValues) {
		const decision = persistenceDecision(value);
		if (decision !== null) persistenceOptions.set(decision, "");
	}
	if (metadata?.allowPersistentApproval === true) persistenceOptions.set("acceptAlways", "");
	const form = formOf(params);
	for (const [key, field] of Object.entries(form?.properties ?? {})) {
		for (const option of fieldOptions(field)) {
			const decision = persistenceDecision(option.value);
			if (decision !== null) persistenceOptions.set(decision, option.label ?? "");
		}
		if (field.type === "boolean" && isPersistenceField(key, field)) {
			const title = stringOf(field.title);
			persistenceOptions.set("acceptAlways", title ?? "");
		}
	}
	const offers = (decision: ApprovalDecision) => toMcpElicitationResponse(params, decision).action === "accept";
	return {
		appName,
		options: [
			{ decision: "cancel", label: "Cancel" },
			{ decision: "decline", label: "Decline" },
			...(persistenceOptions.has("acceptForSession") && offers("acceptForSession")
				? [{ decision: "acceptForSession" as const, label: persistenceOptions.get("acceptForSession") || "Always allow this session" }]
				: []),
			...(persistenceOptions.has("acceptAlways") && offers("acceptAlways")
				? [{ decision: "acceptAlways" as const, label: persistenceOptions.get("acceptAlways") || "Always allow" }]
				: []),
			{ decision: "accept", label: "Approve" },
		],
	};
}

/** Whether an approval card can answer this request: a form whose required fields a decision fills. */
export function acceptanceSupported(params: McpElicitationParams): boolean {
	if (elicitationMode(params) !== "form") return false;
	const form = formOf(params);
	if (form === undefined) return false;
	const acceptance = toMcpElicitationResponse(params, "accept");
	return acceptance.action === "accept" && isRecord(acceptance.content);
}

/** The MCP `elicitation/create` response for a person's decision, as T3 Code builds it. */
export function toMcpElicitationResponse(params: McpElicitationParams, decision: ApprovalDecision): McpElicitationResponse {
	if (decision === "decline" || decision === "cancel") return { action: decision };
	if (elicitationMode(params) === "url") return { action: "cancel" };
	const persist = decision === "acceptForSession" ? "session" : decision === "acceptAlways" ? "always" : undefined;
	const form = formOf(params);
	if (form === undefined) return { action: "accept" };
	const content: Record<string, unknown> = {};
	for (const [key, field] of Object.entries(form.properties)) {
		const options = fieldOptions(field);
		const chosen = options.find((option) =>
			persist !== undefined
				? persistenceDecision(option.value) === decision
				: /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(option.value.trim()) && persistenceDecision(option.value) === null,
		);
		if (chosen !== undefined) content[key] = chosen.value;
		else if (field.type === "boolean" && isPersistenceField(key, field)) content[key] = decision === "acceptAlways";
		else if (field.default !== undefined && field.default !== null) content[key] = field.default;
	}
	if (form.required.some((key) => !Object.hasOwn(content, key))) return { action: "cancel" };
	return {
		action: "accept",
		...(persist === undefined ? {} : { _meta: { persist } }),
		content,
	};
}

/** The key of the approval card one elicitation asks on: stable across reruns, unique per question. */
export function elicitationCardKey(server: string, params: McpElicitationParams): string {
	const digest = createHash("sha256").update(`${server}\0${stableJson(params)}`).digest("hex").slice(0, 24);
	return `mcp:${server}:${digest}`;
}

/** What a session grant is for: this server's question and form, in one thread. */
export function sessionGrantKey(params: McpElicitationParams): string {
	const form = formOf(params);
	return `${elicitationMessage(params)}\0${stableJson(form?.properties ?? null)}\0${stableJson(form?.required ?? [])}`;
}

