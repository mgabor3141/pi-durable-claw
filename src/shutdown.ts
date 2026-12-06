// Copied from pi-durable-t3's example agent (examples/coding-agent/src/shutdown.ts), same author and license.
// Signal-driven shutdown for the reference host. Ctrl-C (SIGINT) and SIGTERM stop the host fast and predictably:
// print one line, time-box the graceful close, then force the process out. A second signal exits immediately.
//
// Why force an exit: a graceful close runs `facet.close()` → `server.close()` → `runtime.close()`, and the last of
// these reaches pi-durable's scheduler `join()`, which aborts every in-flight run's signal and then AWAITS its
// invocation. A turn whose in-flight work ignores that signal — a real model provider's HTTP stream that lingers after
// abort — never settles, so a fully graceful close can hang for tens of seconds. We bound it: race the close against a
// short timeout and force `process.exit(0)` so the event loop (an unref'd handle, a lingering socket, a non-abortable
// invocation) can never keep us alive. Crash-safety is pi-durable's job: commits are durable, and an aborted turn
// resumes on the next start (pi-durable-t3 tests it; here, test/crash.test.ts). A forced exit is exactly that crash.
const GRACE_MS = 1_500;
/** How long a shutdown waits for the harness to close before it closes the rest anyway. The harness stops recording
 * at the start of its close, so what fails after that is not recorded either. */
const HARNESS_FIRST_MS = 500;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The host's close: the harness first, then the parts its tool calls use (`rest`: MCP servers, machines, the bridge,
 * the browser). The other way round, a call in flight fails on a connection closed under it, and that failure is what
 * the agent is told after the restart ("MCP connection closed"). The harness closed first cuts the call off as a restart
 * does: the next start tells it "interrupted", or runs it again. A harness close that lingers (a model stream that
 * ignores its abort) does not keep the rest from closing within the grace.
 */
export async function closeHarnessFirst(harness: () => Promise<void>, rest: () => Promise<void>): Promise<void> {
	const closed = harness();
	await Promise.race([closed.catch(() => {}), delay(HARNESS_FIRST_MS)]);
	await rest();
	await closed;
}

/**
 * Install SIGINT/SIGTERM handlers that stop the host within ~2 s. On the first signal: print "stopping", run `close()`
 * under a short grace, then `process.exit(0)`. A second signal calls `process.exit(0)` at once (uncleanly if `close()`
 * is mid-flight). `close()` is the best-effort graceful teardown (facet server, objects host, storage); it is allowed to
 * reject and is never awaited past the grace.
 */
export function installShutdown(close: () => Promise<void>): void {
	let stopping = false;
	const onSignal = (): void => {
		// Second signal (during the grace): exit now, skipping the in-flight close.
		if (stopping) process.exit(0);
		stopping = true;
		console.log("stopping");
		// Best-effort graceful close, bounded: a close that hangs (an in-flight turn that ignores its abort signal)
		// must not push shutdown past the grace. Force the exit either way.
		void Promise.race([close().catch(() => {}), delay(GRACE_MS)]).finally(() => process.exit(0));
	};
	for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, onSignal);
}
