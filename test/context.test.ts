import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { describe, expect, it, vi } from "vitest";
import { HARNESS_PREAMBLE } from "../src/prompts.ts";
import { preambleExtension } from "../src/preamble.ts";
import { workspaceContextExtension } from "../src/context.ts";
import { fifo, localWorkspace } from "./fixtures/local-workspace.ts";

const section = (extension: ReturnType<typeof workspaceContextExtension>, key: string) =>
	extension.sections?.find((candidate) => candidate.key === key);

async function skill(root: string, dir: string, name: string, description: string): Promise<void> {
	const path = join(root, ".agents", "skills", dir);
	await mkdir(path, { recursive: true });
	await writeFile(join(path, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
}

describe("system prompt", () => {
	it("renders the preamble first and untagged", async () => {
		const section = preambleExtension().sections?.find((candidate) => candidate.key === "preamble");
		expect(section?.tag).toBe(false);
		expect(await section!.render({} as never, BACKGROUND_CONTEXT)).toBe(HARNESS_PREAMBLE);
	});

	it("injects global and local AGENTS.md, then the working directory", async () => {
		const root = await mkdtemp(join(tmpdir(), "pdc-context-"));
		const home = join(root, "home");
		const project = join(root, "project");
		await mkdir(home);
		await mkdir(project);
		await writeFile(join(home, "AGENTS.md"), "# Global rule\n\nBe terse.");
		await writeFile(join(project, "AGENTS.md"), "# Project rule\n\nUse tests.");
		try {
			const env = new NodeExecutionEnv({ cwd: project });
			const extension = workspaceContextExtension({ home });
			expect(extension.sections?.map((candidate) => candidate.key)).toEqual([
				"global-agents",
				"global-skills",
				"cwd",
				"local-agents",
				"local-skills",
				"conversation-time",
			]);

			const global = await section(extension, "global-agents")!.render({ env } as never, BACKGROUND_CONTEXT);
			expect(global).toContain(`<global-agents path="${join(home, "AGENTS.md")}">`);
			expect(global).toContain("# Global rule");

			const local = await section(extension, "local-agents")!.render({ env } as never, BACKGROUND_CONTEXT);
			expect(local).toContain(`<local-agents path="${join(project, "AGENTS.md")}">`);
			expect(local).toContain("Local instructions take precedence");
			expect(local).toContain("# Project rule");

			const cwd = await section(extension, "cwd")!.render({ env } as never, BACKGROUND_CONTEXT);
			expect(cwd).toBe(`<cwd>\n${project}\n</cwd>`);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("lists global and local skills and lets local names shadow global ones", async () => {
		const root = await mkdtemp(join(tmpdir(), "pdc-skills-"));
		const home = join(root, "home");
		const project = join(root, "project");
		await mkdir(home);
		await mkdir(project);
		await skill(home, "global-only", "global-only", "A global skill");
		await skill(home, "shadowed", "shadowed", "The global copy");
		await skill(project, "local-only", "local-only", "A local skill");
		await skill(project, "shadowed", "shadowed", "The local copy");
		try {
			const env = new NodeExecutionEnv({ cwd: project });
			const extension = workspaceContextExtension({ home });

			const global = await section(extension, "global-skills")!.render({ env } as never, BACKGROUND_CONTEXT);
			expect(global).toContain("<name>global-only</name>");
			expect(global).not.toContain("<name>shadowed</name>");

			const local = await section(extension, "local-skills")!.render({ env } as never, BACKGROUND_CONTEXT);
			expect(local).toContain("<name>local-only</name>");
			expect(local).toContain("<name>shadowed</name>");
			expect(local).toContain("The local copy");
			expect(local).toContain(`<location>${join(project, ".agents", "skills", "shadowed", "SKILL.md")}</location>`);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("an AGENTS.md or a SKILL.md that is a FIFO is unreadable, and holds up no prompt", async () => {
		const root = await mkdtemp(join(tmpdir(), "pdc-context-fifo-"));
		const home = join(root, "home");
		await mkdir(join(home, ".agents", "skills", "stuck"), { recursive: true });
		await skill(home, "fine", "fine", "A skill that is a file");
		const pipes = [fifo(join(home, "AGENTS.md")), fifo(join(home, ".agents", "skills", "stuck", "SKILL.md"))];
		const workspace = localWorkspace(home);
		const within = (rendering: unknown) =>
			Promise.race([Promise.resolve(rendering).then((value) => ({ value }), (error: Error) => ({ error: error.message })), new Promise((resolve) => setTimeout(() => resolve("still reading"), 2_000))]);
		try {
			const extension = workspaceContextExtension({ home });
			// Unreadable: the section a thread shows is kept (`fixed-prompt.ts`), as when the workspace does not answer.
			expect(await within(section(extension, "global-agents")!.render({ env: workspace.env } as never, BACKGROUND_CONTEXT))).toEqual({
				error: expect.stringMatching(/^\/.*\/home\/AGENTS\.md could not be read: /),
			});
			const skills = await within(section(extension, "global-skills")!.render({ env: workspace.env } as never, BACKGROUND_CONTEXT));
			expect(skills).toEqual({ value: expect.stringContaining("<name>fine</name>") });
			expect(JSON.stringify(skills)).not.toContain("stuck");
		} finally {
			for (const pipe of pipes) pipe.release();
			workspace.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("an AGENTS.md or a SKILL.md the workspace is slow to give is waited for as long as pi-env waits, 30 s", async () => {
		vi.useFakeTimers();
		try {
			// A workspace that answers each open after 20 s: slow, not silent (pi-env drops a connection silent for 30 s).
			const text = new Map([
				["/home/agent/AGENTS.md", "Be brief."],
				["/home/agent/.agents/skills/slow/SKILL.md", "---\nname: slow\ndescription: A skill on a slow workspace\n---\n"],
			]);
			const env = {
				cwd: "/home/agent",
				exists: async () => ({ ok: true, value: true }),
				listDir: async () => ({ ok: true, value: [{ name: "slow", path: "/home/agent/.agents/skills/slow", kind: "directory" }] }),
				openBinaryReader: (path: string) =>
					new Promise((resolve) => {
						const bytes = Buffer.from(text.get(path) ?? "");
						const reader = { info: async () => ({ ok: true, value: { kind: "file", size: bytes.length } }), read: async () => ({ ok: true, value: bytes }), close: async () => {} };
						setTimeout(() => resolve(text.has(path) ? { ok: true, value: reader } : { ok: false, error: { code: "not_found", message: "ENOENT" } }), 20_000);
					}),
			};
			const extension = workspaceContextExtension({ home: "/home/agent" });
			const agents = Promise.resolve(section(extension, "global-agents")!.render({ env } as never, BACKGROUND_CONTEXT)).then((value: unknown) => value, (error: Error) => error.message);
			const skills = Promise.resolve(section(extension, "global-skills")!.render({ env } as never, BACKGROUND_CONTEXT)).then((value: unknown) => value, (error: Error) => error.message);
			await vi.advanceTimersByTimeAsync(20_000);
			expect(String(await agents)).toContain("Be brief.");
			expect(String(await skills)).toContain("<name>slow</name>");
		} finally {
			vi.useRealTimers();
		}
	});

	it("renders when the conversation started, from its recorded start (test/fixed-prompt.test.ts keeps it over a reload)", async () => {
		const extension = workspaceContextExtension({ now: () => new Date("2026-11-04T12:42:00Z") });
		const time = section(extension, "conversation-time");
		const reading = (at: number | undefined) => ({ shown: {}, conversationId: 1, read: { snapshot: async () => (at === undefined ? undefined : { at }) } }) as never;
		const recorded = await time!.render(reading(Date.parse("2026-10-01T08:00:00Z")), BACKGROUND_CONTEXT);
		expect(recorded).toContain("<conversation-time>");
		expect(recorded).toContain("Local time when this conversation started:");
		expect(recorded).toContain("2026-10-01");
		// A conversation from before starts were recorded: the clock.
		expect(await time!.render(reading(undefined), BACKGROUND_CONTEXT)).toContain("2026-11-04");
	});
});
