// What the rig has the host do, as a person and their agents would: each scenario is messages sent over the wire, with
// the plan the scripted model follows (`model.ts`). They run in one order on one host, lightest first, so a phase's
// numbers are its own and the last one shows what a day leaves behind.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "./client.ts";
import { planLine, type Plan } from "./model.ts";

/** What a scenario is given. */
export type Driver = {
	/** The project's folder, in the workspace. */
	readonly work: string;
	/** A page the agent's browser can open, when the run has a browser. */
	readonly page: string | undefined;
	/** Start a thread with its first message. */
	launch(threadId: string, text: string): Promise<void>;
	/** Send a message to a thread. */
	send(threadId: string, text: string): Promise<void>;
	/** Wait until the thread's sidebar row shows a finished run whose answer starts with `starts`. */
	answered(threadId: string, starts: string, timeoutMs?: number): Promise<void>;
	/** Open a thread as the app does when a person looks at it: its snapshot, then its stream. Answers how to close it. */
	watch(threadId: string): Promise<() => void>;
	/** Fail unless a tool's output in the thread has `text` in it: a scenario checks that its scripts did what it counts on. */
	expect(threadId: string, text: string): Promise<void>;
	/** Another device's connection. */
	connect(): Promise<Client>;
	wait(ms: number): Promise<void>;
};

export type Scenario = {
	readonly name: string;
	readonly what: string;
	/** Only in a run that has one. */
	readonly needs?: "browser";
	run(driver: Driver, size: number): Promise<void>;
};

const message = (say: string, plan: Plan) => `${say}\n${planLine(plan)}`;
/** A codemode call. */
const script = (code: string) => ({ tool: "codemode", args: { code } });
const threads = (name: string, count: number) => Array.from({ length: count }, (_, index) => `${name}-${index + 1}`);

/** A file of text lines, `megabytes` large, in the project's folder. */
function textFile(work: string, name: string, megabytes: number): void {
	const line = "a line of a large file that an agent reads whole into a script\n";
	writeFileSync(join(work, name), line.repeat(Math.ceil((megabytes * 1e6) / line.length)).slice(0, megabytes * 1e6));
}

const idle: Scenario = {
	name: "idle",
	what: "a fresh start, one device connected, nothing asked",
	run: async (driver) => driver.wait(3_000),
};

const chat: Scenario = {
	name: "chat",
	what: "3 threads, 6 turns each, answers of 400 words that stream; each thread is open on a device",
	run: async (driver, size) => {
		await Promise.all(
			threads("chat", 3).map(async (threadId) => {
				for (let turn = 0; turn < 6 * size; turn++) {
					const starts = `Answer ${turn} of ${threadId}.`;
					const text = message(`Question ${turn}: ${"please explain ".repeat(10)}`, { steps: [{ say: starts, words: 400 }] });
					if (turn === 0) await driver.launch(threadId, text);
					else await driver.send(threadId, text);
					if (turn === 0) await driver.watch(threadId);
					await driver.answered(threadId, starts);
				}
			}),
		);
	},
};

const tools: Scenario = {
	name: "tools",
	what: "2 threads, 8 turns each: a script with three small tool calls, a bash call, then an answer",
	run: async (driver, size) => {
		writeFileSync(join(driver.work, "notes.txt"), "some notes\n".repeat(200));
		await Promise.all(
			threads("tools", 2).map(async (threadId) => {
				for (let turn = 0; turn < 8 * size; turn++) {
					const starts = `Done ${turn} of ${threadId}.`;
					const code = `const a = await tools.bash({ command: "echo turn ${turn}; ls" });\nconst b = await tools.read({ path: "notes.txt" });\nconst c = await tools.bash({ command: "wc -l notes.txt" });\nreturn [a.output.length, b.text.length, c.output.trim()];`;
					const text = message(`Task ${turn}.`, { steps: [script(code), { tool: "bash", args: { command: "seq 1 200" } }, { say: starts, words: 80 }] });
					if (turn === 0) await driver.launch(threadId, text);
					else await driver.send(threadId, text);
					if (turn === 0) await driver.watch(threadId);
					await driver.answered(threadId, starts);
				}
				await driver.expect(threadId, "200 notes.txt");
			}),
		);
	},
};

const children: Scenario = {
	name: "children",
	what: "one thread whose script starts 6 child threads and waits for them; each child runs a command for 5 s",
	run: async (driver, size) => {
		const child = message("Child work.", { steps: [{ tool: "bash", args: { command: "sleep 5; echo child" } }, { say: "Child done.", words: 30 }] });
		const code = [
			"const ids = [];",
			`for (let index = 0; index < ${6 * size}; index++) {`,
			`\tconst started = await tools.thread_prompt({ new: { title: "child " + index }, message: ${JSON.stringify(child)}, wait: false });`,
			'\tids.push((typeof started === "string" ? JSON.parse(started) : started).threadId);',
			"}",
			"const waited = await tools.thread_wait({ threadIds: ids, timeoutMs: 120000 });",
			'return (typeof waited === "string" ? JSON.parse(waited) : waited).verdict;',
		].join("\n");
		await driver.launch("parent", message("Hand this out.", { steps: [script(code), { say: "Children are done.", words: 30 }] }));
		await driver.watch("parent");
		await driver.answered("parent", "Children are done.", 180_000);
		await driver.expect("parent", "completed");
	},
};

const long: Scenario = {
	name: "long",
	what: "one thread of 120 turns, each a command and an answer; then a second device opens it",
	run: async (driver, size) => {
		for (let turn = 0; turn < 120 * size; turn++) {
			const starts = `Step ${turn} done.`;
			const text = message(`Step ${turn}.`, { steps: [{ tool: "bash", args: { command: "seq 1 300" } }, { say: starts, words: 60 }] });
			if (turn === 0) await driver.launch("long", text);
			else await driver.send("long", text);
			await driver.answered("long", starts);
		}
		const close = await driver.watch("long");
		await driver.wait(2_000);
		close();
	},
};

const browser: Scenario = {
	name: "browser",
	what: "2 threads, each with a script that opens a page, takes 3 full-page screenshots, holds them for 3 s and shows one",
	needs: "browser",
	run: async (driver, size) => {
		const code = [
			`const page = await tools.browser_open({ url: ${JSON.stringify(driver.page)} });`,
			"const shots = [];",
			"for (let index = 0; index < 3; index++) shots.push(await tools.browser_screenshot({ session_id: page.sessionId }));",
			'await tools.bash({ command: "sleep 3" });',
			"image(shots[0]);",
			"await tools.browser_close({ session_id: page.sessionId });",
			'return "shots:" + shots.length + " of " + shots[0].bytes + " bytes";',
		].join("\n");
		await Promise.all(
			threads("browser", 2 * size).map(async (threadId) => {
				const starts = `Looked at it in ${threadId}.`;
				await driver.launch(threadId, message("Look at the page.", { steps: [script(code), { say: starts, words: 30 }] }));
				await driver.watch(threadId);
				await driver.answered(threadId, starts, 120_000);
				await driver.expect(threadId, "shots:3");
			}),
		);
	},
};

const big: Scenario = {
	name: "big",
	what: "4 threads at once, each with a script that reads a 20 MB file whole and holds it while a command runs for 6 s",
	run: async (driver, size) => {
		textFile(driver.work, "big.txt", 20);
		const code = `const file = await tools.read({ path: "big.txt" });\nconst held = file.text;\nawait tools.bash({ command: "sleep 6" });\nreturn held.length;`;
		await Promise.all(
			threads("big", 4 * size).map(async (threadId) => {
				const starts = `Read by ${threadId}.`;
				await driver.launch(threadId, message("Read the big file.", { steps: [script(code), { say: starts, words: 20 }] }));
				await driver.answered(threadId, starts, 180_000);
				await driver.expect(threadId, "20000000");
			}),
		);
	},
};

const rest: Scenario = {
	name: "rest",
	what: "40 s with nothing asked; a thread nobody looks at is let go after 30 s",
	run: async (driver) => driver.wait(40_000),
};

export const SCENARIOS: readonly Scenario[] = [idle, chat, tools, children, long, browser, big, rest];
