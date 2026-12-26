// T3's integrated terminal shells run in the workspace container (where the agent's bash runs), never in the harness
// container that holds the keys. pi-env's daemon already runs a pseudo-terminal there; this adapter feeds the bridge's
// terminal backend with bytes decoded to text, input, resizes and exits.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { openTerminal, type Connection } from "@earendil-works/pi-env";
import type { TerminalBackend, TerminalBackendInput, TerminalBackendProcess, TerminalCwdCheck } from "@mgabor3141/pi-durable-t3";

/** Environment names a project script must not leak into the workspace terminal; the daemon owns PATH/HOME/etc. */
const BLOCKED_ENV = new Set(["PORT", "ELECTRON_RENDERER_PORT", "ELECTRON_RUN_AS_NODE", "TMUX", "TMUX_PANE", "STY", "WINDOW", "ZELLIJ", "ZELLIJ_SESSION_NAME", "ZELLIJ_PANE_ID"]);

function terminalEnv(input: TerminalBackendInput): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(input.env)) {
		const upper = key.toUpperCase();
		if (upper.startsWith("T3CODE_") || upper.startsWith("VITE_") || BLOCKED_ENV.has(upper)) continue;
		env[key] = value;
	}
	env.TERM = "xterm-256color";
	env.TERM_PROGRAM = "t3code";
	env.TERM_PROGRAM_VERSION = "0.1.18";
	env.T3CODE_THREAD_ID = input.threadId;
	if (!env.COLORTERM && input.env.COLORTERM === undefined) env.COLORTERM = "truecolor";
	const fishKey = Object.keys(env).find((key) => key.toLowerCase() === "fish_features") ?? "fish_features";
	const fish = env[fishKey];
	if (!fish?.includes("query-term")) env[fishKey] = fish ? `${fish},no-query-term` : "no-query-term";
	return env;
}

/**
 * Where T3's terminal runs for Claw: a pi-env daemon pseudo-terminal inside the workspace container. `files` is the
 * same RemoteExecutionEnv the agent uses, so cwd checks see the workspace filesystem (never the harness's).
 */
export function workspaceTerminalBackend(connection: Connection, files: Pick<ExecutionEnv, "fileInfo">, context: Context = BACKGROUND_CONTEXT): TerminalBackend {
	return {
		async checkCwd(cwd: string): Promise<TerminalCwdCheck> {
			const info = await files.fileInfo(cwd, context);
			if (!info.ok) {
				if (info.error.code === "not_found") return { ok: false, reason: "not-found" };
				if (info.error.code === "not_directory" || info.error.code === "is_directory") return { ok: false, reason: "not-directory" };
				return { ok: false, reason: "stat", cause: info.error };
			}
			return info.value.kind === "directory" ? { ok: true } : { ok: false, reason: "not-directory" };
		},
		async open(input: TerminalBackendInput): Promise<TerminalBackendProcess> {
			const decoder = new TextDecoder("utf-8");
			const terminal = await openTerminal(connection, {
				cwd: input.cwd,
				env: terminalEnv(input),
				cols: input.cols,
				rows: input.rows,
				onData: (bytes) => {
					const text = decoder.decode(bytes, { stream: true });
					if (text.length > 0) input.onData(text);
				},
			});
			void terminal.exited.then(
				(exitCode) => {
					const tail = decoder.decode();
					if (tail.length > 0) input.onData(tail);
					input.onExit({ exitCode: Number.isInteger(exitCode) ? exitCode : null, exitSignal: null });
				},
				(error: unknown) => {
					const tail = decoder.decode();
					if (tail.length > 0) input.onData(tail);
					input.onExit({ exitCode: null, exitSignal: null, error: error instanceof Error ? error.message : String(error) });
				},
			);
			return {
				pid: terminal.pid,
				write(data) {
					terminal.write(data);
				},
				resize(cols, rows) {
					terminal.resize(cols, rows);
				},
				close() {
					terminal.close();
				},
			};
		},
	};
}
