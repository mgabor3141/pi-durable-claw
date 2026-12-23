// Sender identities (`src/senders.ts`): the file beside the bridge's pairing store, `/name` for a paired client, and
// the hidden `<sender .../>` block a person's message starts with.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { displayName, Senders, senderBlock, sendersCommand, sendersMessagePrefix, sendersPromptExtension, SENDERS_TEXT } from "../src/senders.ts";
import { PROMPT_SECTIONS } from "../src/fixed-prompt.ts";

const dirs: string[] = [];
afterEach(async () => void (await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))));
async function file(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "claw-senders-"));
	dirs.push(dir);
	return join(dir, "senders.json");
}

describe("sender block", () => {
	it("names a person, their stable id and the send time to the second", () => {
		expect(senderBlock({ id: "p_anna", name: "Anna" }, Date.UTC(2026, 10, 10, 13, 23, 45, 123))).toBe(
			'<sender kind="person" id="p_anna" name="Anna" at="2026-11-10T13:23:45Z"/>',
		);
	});

	it("writes local time with a numeric offset (DST-aware), and UTC Z when the offset is zero or the zone is unusable", () => {
		const winter = Date.UTC(2026, 11, 23, 20, 40, 47);
		const summer = Date.UTC(2026, 5, 23, 20, 40, 47);
		expect(senderBlock({ id: "p_gabor", name: "Gábor" }, winter, "Europe/Budapest")).toBe(
			'<sender kind="person" id="p_gabor" name="Gábor" at="2026-12-23T21:40:47+01:00"/>',
		);
		expect(senderBlock({ id: "p_gabor", name: "Gábor" }, summer, "Europe/Budapest")).toBe(
			'<sender kind="person" id="p_gabor" name="Gábor" at="2026-06-23T22:40:47+02:00"/>',
		);
		expect(senderBlock({ id: "p_gabor", name: "Gábor" }, winter, "UTC")).toBe(
			'<sender kind="person" id="p_gabor" name="Gábor" at="2026-12-23T20:40:47Z"/>',
		);
		expect(senderBlock({ id: "p_gabor", name: "Gábor" }, winter, "Not/AZone")).toBe(
			'<sender kind="person" id="p_gabor" name="Gábor" at="2026-12-23T20:40:47Z"/>',
		);
	});

	it("names a non-person sender by its kind", () => {
		expect(senderBlock({ kind: "agent", id: "agent_claude_code", name: "Claude Code" }, Date.UTC(2026, 10, 10, 13, 23, 45))).toBe(
			'<sender kind="agent" id="agent_claude_code" name="Claude Code" at="2026-11-10T13:23:45Z"/>',
		);
	});

	it("escapes attribute values, so a name cannot break the block", () => {
		expect(senderBlock({ id: "p:1", name: 'A & B <"C">' }, Date.UTC(2026, 0, 2, 3, 4, 5))).toBe(
			'<sender kind="person" id="p:1" name="A &amp; B &lt;&quot;C&quot;&gt;" at="2026-01-02T03:04:05Z"/>',
		);
	});
});

describe("displayName", () => {
	it("trims, collapses whitespace, and refuses empty, long or control-character names", () => {
		expect(displayName("  Anna   Lee \n")).toBe("Anna Lee");
		expect(displayName("")).toBeUndefined();
		expect(displayName("   ")).toBeUndefined();
		expect(displayName("x".repeat(65))).toBeUndefined();
		expect(displayName("Anna\u0000")).toBeUndefined();
	});
});

describe("senders.json", () => {
	it("falls back to the owner before any file or /name, and binds a paired client to a new person", async () => {
		const senders = new Senders(await file());
		expect(senders.sender("client-1")).toEqual({ id: "owner", name: "Owner" });
		expect(senders.setName("client-1", "Anna")).toMatchObject({ ok: true, person: { name: "Anna" } });
		const anna = senders.sender("client-1");
		expect(anna).toEqual({ id: "p_anna", name: "Anna" });
		expect(senders.sender("client-2")).toEqual({ id: "owner", name: "Owner" });
	});

	it("makes a person id from the display name: accented words become plain, collisions get a number", async () => {
		const senders = new Senders(await file());
		expect(senders.setName("one", "Gábor")).toMatchObject({ ok: true, person: { id: "p_gabor", name: "Gábor" } });
		expect(senders.setName("two", "Anna Lee")).toMatchObject({ ok: true, person: { id: "p_anna_lee", name: "Anna Lee" } });
		// A different display name with the same word-shaped id does not overwrite the first person.
		const path = await file();
		await writeFile(path, `${JSON.stringify({ version: 1, people: { p_gabor: { name: "Gábor" } }, clients: {} }, null, 2)}\n`);
		const manual = new Senders(path);
		expect(manual.setName("three", "Gabor")).toMatchObject({ ok: true, person: { id: "p_gabor_2", name: "Gabor" } });
	});

	it("joins a second paired client by the same display name, and a rename updates all its clients", async () => {
		const path = await file();
		const senders = new Senders(path);
		senders.setName("phone", "Anna");
		senders.setName("laptop", "Anna");
		expect(senders.sender("phone")).toEqual(senders.sender("laptop"));
		const anna = senders.sender("phone");
		senders.setName("phone", "Anya");
		expect(senders.sender("laptop")).toEqual({ id: anna.id, name: "Anya" });
	});

	it("writes a versioned, owner-only JSON file a hand edit can change", async () => {
		const path = await file();
		const senders = new Senders(path);
		senders.setName("client-1", "Anna");
		const data = JSON.parse(await readFile(path, "utf8")) as { version: number; clients: Record<string, string>; people: Record<string, { name: string }> };
		expect(data.version).toBe(1);
		const id = data.clients["client-1"]!;
		expect(data.people[id]!.name).toBe("Anna");
		await writeFile(path, `${JSON.stringify({ version: 1, people: { [id]: { name: "Anya" } }, clients: { "client-1": id }, defaultPerson: id }, null, 2)}\n`);
		expect(senders.sender("client-1")).toEqual({ id, name: "Anya" });
		expect(senders.sender("client-2")).toEqual({ id, name: "Anya" });
	});

	it("names non-person origins from identities config, by origin key or alias, else derives kind-prefixed ids", async () => {
		const path = await file();
		await writeFile(
			path,
			`${JSON.stringify(
				{
					version: 1,
					people: { owner: { name: "Owner" } },
					clients: {},
					defaultPerson: "owner",
					identities: {
						"automation:nightly-check": { kind: "automation", id: "automation_nightly", name: "Nightly check" },
						"mcp:Claude Code": { kind: "agent", id: "agent_claude_code", name: "Claude Code" },
						"thread:abc": { kind: "agent", id: "agent_research", name: "Research agent" },
					},
				},
				null,
				2,
			)}\n`,
		);
		const senders = new Senders(path);
		expect(senders.identity({ kind: "automation", key: "automation:nightly-check", id: "nightly-check", name: "Nightly check" })).toEqual({ kind: "automation", id: "automation_nightly", name: "Nightly check" });
		expect(senders.identity({ kind: "agent", key: "mcp-client:session-1", aliases: ["mcp:Claude Code"], id: "session-1", name: "Claude Code" })).toEqual({ kind: "agent", id: "agent_claude_code", name: "Claude Code" });
		expect(senders.identity({ kind: "agent", key: "thread:abc", id: "abc", name: "Old title" })).toEqual({ kind: "agent", id: "agent_research", name: "Research agent" });
		// No config entry: a normal word from the runtime name/kind becomes the default id.
		expect(senders.identity({ kind: "task", key: "task:t1", id: "t1", name: "Morning brief" })).toEqual({ kind: "task", id: "task_morning_brief", name: "Morning brief" });
		expect(senders.identity({ kind: "plugin", key: "plugin:github", id: "github", name: "GitHub webhook" })).toEqual({ kind: "plugin", id: "plugin_github_webhook", name: "GitHub webhook" });
	});

	it("fails loudly on malformed files rather than silently renaming people", async () => {
		const path = await file();
		await writeFile(path, "{ not json");
		expect(() => new Senders(path).read()).toThrow(/not valid JSON/);
		await writeFile(path, JSON.stringify({ version: 1, people: {}, clients: {}, defaultPerson: "missing" }));
		expect(() => new Senders(path).read()).toThrow(/defaultPerson/);
	});
});

describe("messagePrefix", () => {
	it("prefixes a person's typed message with their sender block at the time sent", async () => {
		const senders = new Senders(await file());
		senders.setName("client-1", "Anna");
		const prefix = sendersMessagePrefix(senders);
		const at = Date.UTC(2026, 10, 10, 13, 23, 45);
		expect(prefix({ provenance: { createdBy: "user", creationSource: "web" }, client: { sessionId: "client-1" }, automatic: false, at })).toBe(senderBlock({ kind: "person", ...senders.sender("client-1") }, at));
		expect(prefix({ provenance: { createdBy: "agent", creationSource: "mcp" }, client: { sessionId: "client-1" }, automatic: false, at })).toBeUndefined();
		expect(prefix({ provenance: { createdBy: "user", creationSource: "web", senderThreadId: "parent" }, client: { sessionId: "client-1" }, automatic: false, at })).toBeUndefined();
		expect(prefix({ provenance: { createdBy: "user", creationSource: "web" }, automatic: false, at })).toBeUndefined();
	});

	it("prefixes an agent, automation or task with the sender block its non-person origin resolves to", async () => {
		const senders = new Senders(await file());
		const prefix = sendersMessagePrefix(senders);
		const at = Date.UTC(2026, 10, 10, 13, 23, 45);
		expect(prefix({ provenance: { createdBy: "agent", creationSource: "server" }, origin: { kind: "agent", key: "thread:child", id: "child", name: "Child thread" }, automatic: true, at })).toBe(
			senderBlock({ kind: "agent", id: "agent_child_thread", name: "Child thread" }, at),
		);
		expect(prefix({ provenance: { createdBy: "agent", creationSource: "server" }, origin: { kind: "automation", key: "automation:nightly-check", id: "nightly-check", name: "Nightly check" }, automatic: true, at })).toBe(
			senderBlock({ kind: "automation", id: "automation_nightly_check", name: "Nightly check" }, at),
		);
	});
});

describe("/name", () => {
	it("shows the current sender and sets the calling client's name", async () => {
		const senders = new Senders(await file());
		const command = sendersCommand(senders);
		expect(await command.run({ threadId: "t", argument: "", client: undefined })).toBe("This command needs a paired client.");
		expect(await command.run({ threadId: "t", argument: "", client: { sessionId: "client-1" } })).toContain("Owner");
		expect(await command.run({ threadId: "t", argument: "Anna", client: { sessionId: "client-1" } })).toContain("**Anna**");
		expect(await command.run({ threadId: "t", argument: "", client: { sessionId: "client-1" } })).toContain("**Anna**");
		expect(await command.run({ threadId: "t", argument: "", client: { sessionId: "client-1" } })).toContain(senders.sender("client-1").id);
		expect(await command.run({ threadId: "t", argument: " ", client: { sessionId: "client-1" } })).toMatch(/1 to 64 characters/);
	});
});

describe("senders prompt", () => {
	it("is a fixed section in the harness prompt and explains the block", () => {
		expect(PROMPT_SECTIONS).toContain("senders");
		expect(sendersPromptExtension().sections?.some((section) => section.key === "senders")).toBe(true);
		expect(SENDERS_TEXT).toContain("<sender");
		expect(SENDERS_TEXT).toContain("written inside the");
		expect(SENDERS_TEXT).toContain("automation");
		expect(SENDERS_TEXT).toContain("peer's request");
	});
});
