// A T3 client for the rig: the pairing handshake and the `/ws` frames, as the web app speaks them. A request is
// `{_tag:"Request", id, tag, payload, headers}`; a call answers with one `Exit` frame, and a stream sends `Chunk` frames
// that must be acked or it stalls after the first. No T3 code is imported: the frames are the wire.
export type Frame = {
	readonly _tag: string;
	readonly requestId?: string;
	readonly exit?: { readonly _tag: string; readonly value?: unknown; readonly cause?: unknown };
	readonly values?: readonly Record<string, unknown>[];
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether the host answers yet. */
export async function listening(base: string): Promise<boolean> {
	try {
		return (await fetch(`${base}/.well-known/t3/environment`, { signal: AbortSignal.timeout(1500) })).status === 200;
	} catch {
		return false;
	}
}

/** Trade a pairing code for a device's bearer token. */
export async function pair(base: string, code: string): Promise<string> {
	const response = await fetch(`${base}/oauth/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
			subject_token: code,
			subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
			requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
		}).toString(),
	});
	if (response.status !== 200) throw new Error(`pairing failed (${response.status}): ${await response.text()}`);
	return ((await response.json()) as { access_token: string }).access_token;
}

export type Client = {
	/** One call; the value it succeeded with. A failure throws with what the host said. */
	call<T = unknown>(tag: string, payload: unknown, timeoutMs?: number): Promise<T>;
	/** Subscribe to a stream; `onValue` sees each item of each chunk. Answers the request's id. */
	open(tag: string, payload: unknown, onValue: (value: Record<string, unknown>) => void): string;
	/** The extensions the socket negotiated (`permessage-deflate` when frames are compressed, as for a browser). */
	readonly extensions: string;
	/** Messages and characters received so far. */
	received(): { messages: number; chars: number };
	close(): void;
};

/** Connect to `/ws` as the web app does: protocol 2, a fresh ticket, every chunk acked. Nothing received is kept. */
export async function connect(base: string, token: string): Promise<Client> {
	const ticketResponse = await fetch(`${base}/api/auth/websocket-ticket`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
	if (ticketResponse.status !== 200) throw new Error(`no socket ticket (${ticketResponse.status}): ${await ticketResponse.text()}`);
	const { ticket } = (await ticketResponse.json()) as { ticket: string };
	const socket = new WebSocket(`${base.replace(/^http/, "ws")}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`);
	const waiting = new Map<string, (frame: Frame) => void>();
	const streams = new Map<string, (value: Record<string, unknown>) => void>();
	let messages = 0;
	let chars = 0;
	socket.addEventListener("message", (event) => {
		const text = typeof event.data === "string" ? event.data : String(event.data);
		messages++;
		chars += text.length;
		const frame = JSON.parse(text) as Frame;
		const id = frame.requestId;
		if (id === undefined) return;
		if (frame._tag === "Chunk") {
			socket.send(JSON.stringify({ _tag: "Ack", requestId: id }));
			const stream = streams.get(id);
			if (stream !== undefined) for (const value of frame.values ?? []) stream(value);
		} else if (frame._tag === "Exit" || frame._tag === "Defect") {
			waiting.get(id)?.(frame);
			waiting.delete(id);
		}
	});
	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("open", () => resolve(), { once: true });
		socket.addEventListener("error", () => reject(new Error("the socket did not open")), { once: true });
	});
	let next = 0;
	const request = (tag: string, payload: unknown): string => {
		const id = String(++next);
		socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
		return id;
	};
	return {
		call: async <T>(tag: string, payload: unknown, timeoutMs = 30_000): Promise<T> => {
			const id = request(tag, payload);
			const frame = await Promise.race([
				new Promise<Frame>((resolve) => waiting.set(id, resolve)),
				sleep(timeoutMs).then(() => {
					throw new Error(`${tag} was not answered within ${timeoutMs} ms`);
				}),
			]);
			if (frame._tag !== "Exit" || frame.exit?._tag !== "Success") throw new Error(`${tag} failed: ${JSON.stringify(frame).slice(0, 600)}`);
			return frame.exit.value as T;
		},
		open: (tag, payload, onValue) => {
			const id = request(tag, payload);
			streams.set(id, onValue);
			return id;
		},
		extensions: socket.extensions,
		received: () => ({ messages, chars }),
		close: () => socket.close(),
	};
}

export type Shell = { readonly id: string; readonly status: string; readonly latestVisibleMessage: { readonly role: string; readonly text: string } | null };

/** The sidebar, kept current from its stream: what each thread's row says now. */
export function watchShells(client: Client): { shell(threadId: string): Shell | undefined; shows(threadId: string, when: (shell: Shell) => boolean, what: string, timeoutMs?: number): Promise<Shell> } {
	const shells = new Map<string, Shell>();
	client.open("orchestration.subscribeShell", {}, (value) => {
		const snapshot = value["snapshot"] as { threads?: Shell[] } | undefined;
		for (const thread of snapshot?.threads ?? []) shells.set(thread.id, thread);
		if (value["kind"] === "thread.updated") shells.set((value["thread"] as Shell).id, value["thread"] as Shell);
	});
	return {
		shell: (threadId) => shells.get(threadId),
		shows: async (threadId, when, what, timeoutMs = 120_000) => {
			const deadline = Date.now() + timeoutMs;
			for (;;) {
				const shell = shells.get(threadId);
				if (shell !== undefined && when(shell)) return shell;
				if (Date.now() > deadline) throw new Error(`${threadId} never showed ${what}: ${JSON.stringify({ status: shell?.status, latest: shell?.latestVisibleMessage?.text.slice(0, 80) })}`);
				await sleep(20);
			}
		},
	};
}
