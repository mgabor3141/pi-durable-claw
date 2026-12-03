// The rig's model: an OpenAI-compatible endpoint that does what the last user message tells it to, so a scenario is
// written as the messages a person would send. It is reached as production reaches a gateway: over HTTP, streaming,
// through pi-ai's `openai-completions` adapter, so the host's request path is the real one.
//
// A user message carries a plan on one line: `RIG {"steps":[...]}`. Each request answers the next step of the newest
// plan in the conversation: the steps before it are the assistant messages already written after that plan. A step is
//   {"tool": name, "args": {...}}            one tool call
//   {"tools": [{"name", "args"}, ...]}       tool calls in one message, which the host runs side by side
//   {"say": text, "words": n}                the answer, with n more words streamed after it
// A request with no plan (a title, a summary) is answered with a few words.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type Step =
	| { readonly tool: string; readonly args: Record<string, unknown> }
	| { readonly tools: readonly { readonly name: string; readonly args: Record<string, unknown> }[] }
	| { readonly say: string; readonly words?: number };
export type Plan = { readonly steps: readonly Step[] };

/** The line a scenario puts in a message for the model to follow. */
export const planLine = (plan: Plan): string => `RIG ${JSON.stringify(plan)}`;

type ChatMessage = { readonly role: string; readonly content?: unknown; readonly tool_calls?: unknown };

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part) => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("\n")
			: "";

/** The newest plan in the conversation and how many of its steps were answered already. */
function nextStep(messages: readonly ChatMessage[]): Step | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "user") continue;
		const line = /^RIG (\{.*\})\s*$/m.exec(textOf(message.content));
		if (line === null) continue;
		let plan: Plan;
		try {
			plan = JSON.parse(line[1]!) as Plan;
		} catch {
			return { say: "The plan in that message is not JSON." };
		}
		const answered = messages.slice(index + 1).filter((later) => later.role === "assistant").length;
		return plan.steps[answered] ?? { say: "The plan has no more steps." };
	}
	return undefined;
}

export type ModelServer = {
	readonly url: string;
	/** The page the browser phase opens. */
	readonly page: string;
	/** Requests answered so far. */
	requests(): number;
	close(): Promise<void>;
};

const WORDS = ["lorem", "ipsum", "dolor", "sit", "amet", "consectetur", "adipiscing", "elit", "sed", "do"];

/** A page for the browser phase (`GET /page`): tall, with text and colour, so a full-page screenshot has some weight. */
const PAGE = `<!doctype html><meta charset="utf-8"><title>Rig page</title><body style="font:16px system-ui;max-width:60em;margin:2em auto">${Array.from(
	{ length: 16 },
	(_, index) => `<h2 style="color:hsl(${(index * 37) % 360} 70% 40%)">Section ${index}</h2><p style="background:linear-gradient(90deg,hsl(${(index * 53) % 360} 80% 85%),hsl(${(index * 91) % 360} 80% 70%));padding:1em">${WORDS.join(" ")} ${index} `.repeat(6) + "</p>",
).join("")}</body>`;

/** Start the endpoint. `wordsPerSecond` paces a streamed answer, as a model's speed does. */
export async function startModelServer(port: number, wordsPerSecond = 400): Promise<ModelServer> {
	let requests = 0;
	let calls = 0;
	const read = (request: IncomingMessage): Promise<string> =>
		new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			request.once("error", reject);
		});
	const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		if (request.method === "GET" && request.url === "/page") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
			return;
		}
		if (request.method !== "POST" || !(request.url ?? "").endsWith("/chat/completions")) {
			response.writeHead(404, { "content-type": "application/json" }).end('{"error":{"message":"not found"}}');
			return;
		}
		const raw = await read(request);
		const body = JSON.parse(raw) as { model?: string; messages?: ChatMessage[]; stream?: boolean };
		requests++;
		const step = nextStep(body.messages ?? []) ?? { say: "Rig" };
		const id = `chatcmpl-rig-${requests}`;
		const created = Math.floor(Date.now() / 1000);
		const toolCalls =
			"tool" in step
				? [{ name: step.tool, args: step.args }]
				: "tools" in step
					? step.tools
					: undefined;
		const text = "say" in step ? [step.say, ...Array.from({ length: step.words ?? 0 }, (_, index) => WORDS[index % WORDS.length]!)].join(" ") : "";
		const usage = { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: Math.max(1, Math.ceil(text.length / 4)), total_tokens: 0 };
		usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
		const calledTools = toolCalls?.map((call) => ({ id: `call_rig_${++calls}`, type: "function" as const, function: { name: call.name, arguments: JSON.stringify(call.args) } }));
		if (body.stream !== true) {
			const message = calledTools === undefined ? { role: "assistant", content: text } : { role: "assistant", content: null, tool_calls: calledTools };
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, object: "chat.completion", created, model: body.model, choices: [{ index: 0, message, finish_reason: calledTools === undefined ? "stop" : "tool_calls" }], usage }));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
		const send = (payload: unknown) => response.write(`data: ${JSON.stringify(payload)}\n\n`);
		const chunk = (delta: unknown, finish: string | null = null) => send({ id, object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
		chunk({ role: "assistant", content: "" });
		if (calledTools !== undefined) {
			calledTools.forEach((call, index) => chunk({ tool_calls: [{ index, ...call }] }));
			chunk({}, "tool_calls");
		} else {
			// A few words at a time, at the pace asked for.
			const words = text.split(" ");
			const perChunk = 8;
			for (let at = 0; at < words.length; at += perChunk) {
				chunk({ content: (at === 0 ? "" : " ") + words.slice(at, at + perChunk).join(" ") });
				if (words.length > perChunk) await new Promise((resolve) => setTimeout(resolve, (perChunk / wordsPerSecond) * 1000));
			}
			chunk({}, "stop");
		}
		send({ id, object: "chat.completion.chunk", created, model: body.model, choices: [], usage });
		response.end("data: [DONE]\n\n");
	};
	const server: Server = createServer((request, response) => {
		answer(request, response).catch((error: unknown) => {
			if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: String(error) } }));
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => resolve());
	});
	return {
		url: `http://127.0.0.1:${port}/v1`,
		page: `http://127.0.0.1:${port}/page`,
		requests: () => requests,
		close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
	};
}
