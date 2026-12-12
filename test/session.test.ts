// A machine's commands run in the user's own systemd session (`src/session.ts`): its environment comes from the
// manager, the command travels encoded so no quoting can change it, and an environment without a session is left alone.
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { describe, expect, it } from "vitest";
import { parseEnvironment, sessionCommand, withSession } from "../src/session.ts";

describe("the session a machine's commands run in", () => {
	it("reads the manager's environment, leaving out the caller's own variables", () => {
		const env = parseEnvironment(
			["PATH=/usr/bin", "DISPLAY=:1", "WAYLAND_DISPLAY=wayland-1", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus", "SSH_CONNECTION=1 2 3 4", "not a line", "X=1=2", ""].join("\n"),
		);
		expect(env).toEqual({ DISPLAY: ":1", WAYLAND_DISPLAY: "wayland-1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", X: "1=2" });
	});

	it("runs a command as a transient scope of the manager, with its variables and without expansion", () => {
		const line = sessionCommand(`echo "hi there"; exit 3`, { env: { DISPLAY: ":1", GREETING: "hello world", QUOTE: "it's" } });
		expect(line).toMatch(/^systemd-run --user --scope --quiet --collect --expand-environment=no --unit=claw-[0-9a-f]{12}/);
		expect(line).toContain("--setenv=DISPLAY=:1");
		expect(line).toContain("--setenv='GREETING=hello world'");
		expect(line).toContain("--setenv='QUOTE=it'\\''s'");
		const encoded = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d/.exec(line)?.[1];
		expect(encoded).toBeDefined();
		expect(Buffer.from(encoded!, "base64").toString("utf8"), "the command, byte for byte").toBe(`echo "hi there"; exit 3`);
	});

	it("leaves an environment without a session alone", () => {
		const env = { id: "x", cwd: "/" } as unknown as ExecutionEnv;
		expect(withSession(env, undefined)).toBe(env);
	});

	it("runs a session's commands through the wrapper, and file calls through the environment", async () => {
		const ran: string[] = [];
		const env = {
			id: "x",
			cwd: "/",
			exec: async (command: string) => {
				ran.push(command);
				return { ok: true as const, value: { exitCode: 0 } };
			},
			readTextFile: async () => ({ ok: true as const, value: "kept" }),
		} as unknown as ExecutionEnv;
		const wrapped = withSession(env, { env: { DISPLAY: ":1" } });
		await wrapped.exec("echo hi", {}, {} as Context);
		expect(ran).toHaveLength(1);
		expect(ran[0]).toContain("systemd-run --user --scope");
		expect(await (wrapped as unknown as { readTextFile: (p: string, c: Context) => Promise<{ value: string }> }).readTextFile("/x", {} as Context)).toMatchObject({ value: "kept" });
	});
});
