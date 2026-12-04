import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";

/** A workspace on this machine: pi-env's own daemon behind the `RemoteExecutionEnv` the harness uses over SSH, so a
 * file the agent makes is read as the harness reads it. `close()` stops the daemon. */
export function localWorkspace(cwd: string): { env: RemoteExecutionEnv; close: () => void } {
	const connection = new Connection({ command: [localDaemon()] });
	return { env: new RemoteExecutionEnv({ connection, id: "pi-env:local-test", cwd }), close: () => connection.close() };
}

/** A FIFO at `path`, as `mkfifo` in the workspace makes one; `release()` gives a reader stuck on it its end of file
 * (with no reader, there is nothing to release: opening it to write fails, and that is ignored). */
export function fifo(path: string): { release: () => void } {
	execFileSync("mkfifo", [path]);
	return {
		release: () => {
			try {
				closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
			} catch {}
		},
	};
}
