import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A Chromium for the browser tests: `CHROMIUM` names its executable, as in the bridge's tests (Chrome, Chromium, or
 * Playwright's chrome-headless-shell). It runs with a DevTools endpoint and a profile directory, as Browserless runs
 * one, and resolves every `*.test` host to this machine, so tests can use several site names without DNS.
 */
export const CHROMIUM = process.env["CHROMIUM"];

export interface LaunchedChromium {
	readonly wsUrl: string;
	readonly child: ChildProcess;
	stop(): Promise<void>;
}

export async function launchChromium(executable: string): Promise<LaunchedChromium> {
	const dir = await mkdtemp(join(tmpdir(), "claw-chromium-"));
	const child = spawn(
		executable,
		["--headless", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--host-resolver-rules=MAP *.test 127.0.0.1", "about:blank"],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	const wsUrl = await new Promise<string>((resolve, reject) => {
		let seen = "";
		const timer = setTimeout(() => reject(new Error(`no DevTools endpoint: ${seen}`)), 20_000);
		child.stderr!.on("data", (chunk: Buffer) => {
			seen += chunk.toString();
			const match = /DevTools listening on (ws:\/\/\S+)/u.exec(seen);
			if (match !== null) {
				clearTimeout(timer);
				resolve(match[1]!);
			}
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`chromium exited (${String(code)}): ${seen}`));
		});
	});
	return {
		wsUrl,
		child,
		async stop() {
			if (child.exitCode === null) child.kill("SIGKILL");
			await exited;
			// Chrome's other processes may still be writing the profile as they go.
			await rm(dir, { recursive: true, force: true, maxRetries: 5 });
		},
	};
}
