// The bridge's terminal backend for Claw runs shells in the workspace container (here pi-env's local daemon standing in
// for the SSH workspace): cwd checks see the workspace filesystem and input/output/resize/exit use its PTY.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { expect, it, onTestFinished } from "vitest";
import type { TerminalBackendExit } from "@mgabor3141/pi-durable-t3";
import { workspaceTerminalBackend } from "../src/terminal.ts";
const until = async (what: string, check: () => boolean, ms = 8_000): Promise<void> => {
	const deadline = Date.now() + ms;
	for (;;) {
		if (check()) return;
		if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

it("checks cwd and runs a shell in the workspace's PTY daemon", { timeout: 30_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdc-terminal-"));
	const connection = new Connection({ command: [localDaemon()] });
	const env = new RemoteExecutionEnv({ connection, id: "pi-env:test-terminal", cwd: dir });
	const backend = workspaceTerminalBackend(connection, env, BACKGROUND_CONTEXT);
	onTestFinished(async () => {
		await connection.close();
		await rm(dir, { recursive: true, force: true });
	});
	expect(await backend.checkCwd(dir)).toEqual({ ok: true });
	expect(await backend.checkCwd(join(dir, "missing"))).toEqual({ ok: false, reason: "not-found" });
	const file = join(dir, "file");
	await writeFile(file, "x");
	expect(await backend.checkCwd(file)).toEqual({ ok: false, reason: "not-directory" });

	let output = "";
	let resolveExit!: (exit: TerminalBackendExit) => void;
	const exited = new Promise<TerminalBackendExit>((resolve) => (resolveExit = resolve));
	const process = await backend.open({
		threadId: "thread-1",
		terminalId: "term-1",
		cwd: dir,
		cols: 80,
		rows: 24,
		env: { TEST_VAR: "present" },
		onData: (data) => (output += data),
		onExit: (exit) => resolveExit(exit),
	});
	expect(process.pid).toBeGreaterThan(0);
	process.write(`printf 'where=%s:%s\\n' "$PWD" "$TEST_VAR"\n`);
	await until("the workspace shell answered", () => output.includes(`where=${dir}:present`));
	process.resize(100, 30);
	process.write("exit\n");
	expect(await exited).toEqual({ exitCode: 0, exitSignal: null });
});
