/**
 * A machine's commands, run as the logged-in user's own session would run them.
 *
 * A command sent over SSH lands in a logind session with no seat: the user's shell, but none of the environment a
 * desktop session sets up, and polkit treats it as a session that is not active, so things like mounting a removable
 * disk resolve to `auth_admin` and fail without a prompt. A coding agent running at that desk would simply have them.
 *
 * Nothing here names a desktop, a socket or a path: the user's systemd manager already knows its session (`systemctl
 * --user show-environment` carries `DISPLAY`, `WAYLAND_DISPLAY`, the session bus, all of it, as the desktop imported
 * it at login), and a command run as a transient scope of that manager (`systemd-run --user --scope`) inherits it and
 * lands in the user's own slice of the session, where polkit answers as it would at the desk. Both facts are probed at
 * each connection, so a machine without systemd, or a user manager that is not running, runs commands as before.
 *
 * `--expand-environment=no` matters: systemd-run expands `$VAR` in a command line by default since v256, and a command
 * is data for the shell that will run it, not for systemd. `--scope` (rather than a service) keeps the command as the
 * child of the caller: its stdio, exit code and signals stay what the daemon expects.
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { RemoteExecutionEnv, type Connection } from "@earendil-works/pi-env";
import type { ExecutionEnv, ShellExecOptions } from "@earendil-works/pi-durable/env";

/** What a machine's session has now: the variables the user's manager holds, and the command wrapper that uses them. */
export interface Session {
	readonly env: Readonly<Record<string, string>>;
}

/**
 * Variables that are the caller's, not the session's: the daemon's PATH decides which tools run, and the SSH
 * connection's own variables describe that connection, not the desk.
 */
const NOT_FROM_SESSION = new Set(["PATH", "PWD", "OLDPWD", "SHLVL", "_", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]);

/** `systemctl --user show-environment` as a map: `KEY=VALUE` lines, a later line winning. */
export function parseEnvironment(output: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const line of output.split("\n")) {
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq);
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
		if (NOT_FROM_SESSION.has(key)) continue;
		env[key] = line.slice(eq + 1);
	}
	return env;
}

/** A word for a POSIX shell: bare when it needs nothing, single-quoted when it does. */
const shellWord = (value: string): string => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

/**
 * The command as the machine runs it: through the user's manager as a transient scope with its environment, when there
 * is one. The command travels base64-encoded, so no quoting of its own can change what the shell finally runs.
 */
export function sessionCommand(command: string, session: Session): string {
	const unit = `claw-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const setenv = Object.entries(session.env)
		.map(([key, value]) => `--setenv=${shellWord(`${key}=${value}`)}`)
		.join(" ");
	const encoded = Buffer.from(command, "utf8").toString("base64");
	return `systemd-run --user --scope --quiet --collect --expand-environment=no --unit=${unit}${setenv === "" ? "" : ` ${setenv}`} /bin/bash -c "$(printf %s '${encoded}' | base64 -d)"`;
}

/**
 * Ask a machine whether it has a session to run commands in: its manager's environment, and a wrapper that works there
 * (systemd-run, a scope, and no expansion of the command). Undefined when it has none, and the machine's commands then
 * run the way they always did.
 */
export async function detectSession(connection: Connection, options: { readonly id: string; readonly cwd: string }, context: Context = BACKGROUND_CONTEXT): Promise<Session | undefined> {
	const probe = new RemoteExecutionEnv({ connection, id: options.id, cwd: options.cwd });
	let shown = "";
	const env = await probe.exec(
		"systemctl --user show-environment",
		{ timeout: 20_000, onOutput: (chunk) => void (shown += chunk) },
		context,
	);
	if (!env.ok || env.value.exitCode !== 0) return undefined;
	const session: Session = { env: parseEnvironment(shown) };
	if (Object.keys(session.env).length === 0) return undefined;
	const check = await probe.exec(sessionCommand("true", session), { timeout: 20_000 }, context);
	return check.ok && check.value.exitCode === 0 ? session : undefined;
}

/**
 * An environment whose commands run through the session; file reads and writes are the machine's own and pass through
 * untouched. Without a session, the environment is returned as it was.
 */
export function withSession(env: ExecutionEnv, session: Session | undefined): ExecutionEnv {
	if (session === undefined) return env;
	return new Proxy(env, {
		get(target, key) {
			if (key === "exec") {
				return (command: string | readonly string[], options: ShellExecOptions | undefined, context: Context) =>
					target.exec(typeof command === "string" ? sessionCommand(command, session) : command, options, context);
			}
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
