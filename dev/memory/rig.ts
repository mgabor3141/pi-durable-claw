// The memory rig: a checkout's host, started as the image starts it, with a workspace over SSH on this machine and a
// model that follows a script, put through a day's use in two minutes while its memory is read from outside.
//
//   node dev/memory/rig.ts [--label name] [--runs 1] [--only idle,big] [--size 1] [--env NAME=value]...
//                          [--unset NAME]... [--node-option --flag]... [--claw /path/to/checkout]
//                          [--bridge /path/to/dist/bridge.js] [--chrome /path/to/chrome] [--chrome-flag --flag]...
//                          [--observe] [--series] [--keep] [--port 5360] [--out file.json]
//   node dev/memory/rig.ts compare one.json two.json ...
//
// README.md beside this file says what each number means and what the rig does not cover.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type Client, connect, listening, pair, watchShells } from "./client.ts";
import { startModelServer } from "./model.ts";
import { attachInspector, type Heap, type Inspector, readProcess, Sampler } from "./sampler.ts";
import { type Driver, SCENARIOS, type Scenario } from "./scenarios.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRATCH = join(tmpdir(), "claw-rig");
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/** The user the host logs in to its workspace as (`src/workspace.ts`). An sshd that is not root's lets in only its own. */
const WORKSPACE_USER = "agent";
/** What T3's web app asks a thread's stream for. */
const WEB = { acceptBoundedSnapshot: true, acceptDeferredWork: true, acceptCompactTurnItems: true, acceptDedupedBodies: true, acceptCompactIds: true, requestCompletionMarker: true };

/** One phase of one run, in MB. */
type Phase = {
	readonly name: string;
	readonly seconds: number;
	/** The processor time the process used in the phase, before the collection at its end. */
	readonly cpuSeconds: number;
	/** The process: the most it had resident in the phase, and what it had at the phase's end. */
	readonly peakRss: number;
	readonly endRss: number;
	readonly peakThreads: number;
	/** The main heap in use when the process was at its largest (read twice a second), and at the phase's end. */
	readonly heapAtPeak: number | undefined;
	readonly heapAtEnd: number;
	/** After a full collection: what the host holds on its heap, and what the process has resident then. */
	readonly heldHeap: number | undefined;
	readonly heldRss: number | undefined;
};
type Run = { readonly startSeconds: number; readonly phases: readonly Phase[]; readonly memoryLog: Record<string, unknown> | undefined; readonly series?: Sampler["series"] };
type Result = {
	readonly label: string;
	readonly at: string;
	readonly claw: string;
	readonly bridge: string;
	readonly node: string;
	/** The image's settings the host ran with, and the ones of them `--unset` left out. */
	readonly image: Record<string, string>;
	readonly unset: readonly string[];
	readonly env: Record<string, string>;
	readonly nodeOptions: readonly string[];
	readonly size: number;
	/** Each phase's numbers: the middle one of the runs. */
	readonly phases: readonly Phase[];
	readonly runs: readonly Run[];
};
type Options = {
	readonly label: string;
	readonly claw: string;
	readonly bridge: string | undefined;
	/** A Chrome to be the host's browser, as Browserless is for a deployed one. Without it the browser phase is left out. */
	readonly chrome: string | undefined;
	readonly chromeFlags: readonly string[];
	/** The image's settings, without the ones `--unset` names. */
	readonly image: Record<string, string>;
	readonly unset: readonly string[];
	readonly env: Record<string, string>;
	readonly nodeOptions: readonly string[];
	readonly scenarios: readonly Scenario[];
	readonly size: number;
	readonly port: number;
	readonly observe: boolean;
	readonly series: boolean;
	readonly keep: boolean;
};

/**
 * The harness image's own settings: the `ENV` lines of its Dockerfile, which every harness it runs starts with, since
 * the launcher hands its environment on. They are this checkout's: `--claw` names another harness, as `claw update`
 * installs one, not another image.
 */
function imageSettings(): Record<string, string> {
	const file = join(HERE, "../../images/harness/Dockerfile");
	const lines = readFileSync(file, "utf8").split("\n");
	const settings: Record<string, string> = {};
	// The last stage is the image; the ones before it only build what it copies.
	for (const line of lines.slice(lines.findLastIndex((each) => each.startsWith("FROM ")) + 1)) {
		if (!line.startsWith("ENV ")) continue;
		for (const pair of line.slice(4).trim().split(/\s+/)) {
			const found = /^([A-Za-z_][A-Za-z0-9_]*)=([^\s"'\\$]*)$/.exec(pair);
			if (found === null) throw new Error(`${file} has an ENV line the rig cannot read (it takes NAME=value pairs without quotes or variables): ${line}`);
			settings[found[1]!] = found[2]!;
		}
	}
	return settings;
}

async function runOnce(options: Options, run: number): Promise<Run> {
	const [hostPort, inspectPort, modelPort, sshPort, chromePort] = [options.port, options.port + 1, options.port + 2, options.port + 3, options.port + 4];
	const base = `http://127.0.0.1:${hostPort}`;
	// Everything a run writes is under one folder outside the checkout: the host's root, the SSH session's home and
	// temporary directory (so pi-env's daemon and what scripts put out go there, not into this user's real ones), the
	// project, and the keys.
	const state = join(SCRATCH, `${options.label}-${process.pid}-${run}`);
	rmSync(state, { recursive: true, force: true });
	for (const dir of ["data/pi", "home", "tmp", "work", "pubkey", "sshd"]) mkdirSync(join(state, dir), { recursive: true });
	writeFileSync(
		join(state, "data/pi/models.json"),
		JSON.stringify({ providers: { rig: { name: "Rig", baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: "rig", api: "openai-completions", models: [{ id: "scripted", name: "Scripted", input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 }] } } }),
	);
	for (const key of ["host_key", "check_key"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(state, "sshd", key)]);
	// The workspace image's sshd, run as this user on loopback. The keys it lets in are the one the harness publishes
	// at its start, as in the image, and the rig's own for the check below.
	writeFileSync(
		join(state, "sshd/sshd_config"),
		[
			`Port ${sshPort}`,
			"ListenAddress 127.0.0.1",
			`HostKey ${join(state, "sshd/host_key")}`,
			`PidFile ${join(state, "sshd/sshd.pid")}`,
			`AuthorizedKeysFile ${join(state, "pubkey/id_ed25519.pub")} ${join(state, "sshd/check_key.pub")}`,
			"PasswordAuthentication no",
			"KbdInteractiveAuthentication no",
			"PubkeyAuthentication yes",
			"UsePAM no",
			"StrictModes no",
			"PrintMotd no",
			`SetEnv HOME=${join(state, "home")} TMPDIR=${join(state, "tmp")}`,
			"",
		].join("\n"),
	);

	const children: ChildProcess[] = [];
	const clients: Client[] = [];
	let model: Awaited<ReturnType<typeof startModelServer>> | undefined;
	let sampler: Sampler | undefined;
	let inspector: Inspector | undefined;
	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		sampler?.stop();
		inspector?.close();
		for (const client of clients) client.close();
		for (const child of children.reverse()) {
			if (child.exitCode !== null || child.signalCode !== null) continue;
			child.kill("SIGTERM");
			await Promise.race([new Promise((done) => child.once("exit", done)), sleep(5_000)]);
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
		await model?.close();
		if (!options.keep) rmSync(state, { recursive: true, force: true });
	};
	const interrupted = (signal: NodeJS.Signals) => void stop().then(() => process.exit(signal === "SIGINT" ? 130 : 143));
	// In a container with a process limit, a run that nears it is ended: once the limit is reached nothing can be
	// started there, a shell to look at it with included.
	const crowded = setInterval(() => {
		const [current, max] = ["pids.current", "pids.max"].map((file) => (existsSync(`/sys/fs/cgroup/${file}`) ? Number(readFileSync(`/sys/fs/cgroup/${file}`, "utf8")) : Number.NaN));
		if (Number.isFinite(current) && Number.isFinite(max) && current! > max! - 40) {
			console.error(`${options.label}: stopped, ${current} of the container's ${max} processes and threads are in use`);
			void stop().then(() => process.exit(1));
		}
	}, 250);
	process.once("SIGINT", interrupted);
	process.once("SIGTERM", interrupted);

	try {
		model = await startModelServer(modelPort);
		const sshd = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", join(state, "sshd/sshd_config")], { stdio: ["ignore", "ignore", "pipe"] });
		sshd.stderr.pipe(createWriteStream(join(state, "sshd/sshd.log")));
		children.push(sshd);
		// Before a host connects: a session must find itself in the run's folders. pi-env installs its daemon under the
		// session's home and removes other versions there, which in the real home would be a live harness's.
		const session = await (async () => {
			const deadline = Date.now() + 10_000;
			for (;;) {
				try {
					return execFileSync("ssh", ["-F", "/dev/null", "-p", String(sshPort), "-i", join(state, "sshd/check_key"), "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", `${WORKSPACE_USER}@127.0.0.1`, 'printf "%s %s" "$HOME" "$TMPDIR"'], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
				} catch (error) {
					if (Date.now() > deadline) throw new Error(`no SSH session as ${WORKSPACE_USER} on port ${sshPort}: ${String((error as { stderr?: string }).stderr ?? error).trim()}`);
					await sleep(200);
				}
			}
		})();
		if (session !== `${join(state, "home")} ${join(state, "tmp")}`) throw new Error(`sshd did not put the session in the run's folders (it says "${session}"); not starting a host there`);

		// The browser: a Chrome that listens for the DevTools protocol on loopback, which is all the host asks of
		// Browserless. It runs with this process's environment (a Chrome that needs `LD_LIBRARY_PATH` gets it).
		let browser: Record<string, string> = {};
		if (options.chrome !== undefined) {
			const chrome = spawn(options.chrome, ["--headless", `--remote-debugging-port=${chromePort}`, "--no-sandbox", "--disable-gpu", `--user-data-dir=${join(state, "chrome")}`, ...options.chromeFlags, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
			chrome.stderr.pipe(createWriteStream(join(state, "chrome.log")));
			children.push(chrome);
			const deadline = Date.now() + 20_000;
			for (;;) {
				const answers = await fetch(`http://127.0.0.1:${chromePort}/json/version`).then((response) => response.ok, () => false);
				if (answers) break;
				if (Date.now() > deadline || chrome.exitCode !== null) throw new Error(`Chrome did not start: ${existsSync(join(state, "chrome.log")) ? readFileSync(join(state, "chrome.log"), "utf8").slice(-600) : ""}`);
				await sleep(200);
			}
			// The page it is sent to is on loopback, which the browser tools refuse unless the host is named.
			browser = { BROWSERLESS_URL: `http://127.0.0.1:${chromePort}`, BROWSER_LOCAL_HOSTS: "127.0.0.1" };
		}

		// The host as the launcher starts it (`node <main> --root ... --listen ... --pubkey-dir ...`), in the environment
		// a container of the image gives it: the image's settings, then what the run asks for, as `.env` adds to them.
		const hostEnv = { PATH: process.env["PATH"] ?? "", HOME: homedir(), TMPDIR: tmpdir(), TZ: "UTC", CLAW_PORT: String(hostPort), ...options.image, ...browser, ...(options.bridge === undefined ? {} : { CLAW_RIG_BRIDGE: options.bridge }), ...options.env };
		// Another bridge than the installed one is loaded by the host and by its commands alike.
		const bridgeHook = options.bridge === undefined ? [] : ["--import", join(HERE, "use-bridge.mjs")];
		const hostArgs = [`--inspect=127.0.0.1:${inspectPort}`, ...options.nodeOptions, ...bridgeHook, join(options.claw, "src/host.ts"), "--root", join(state, "data"), "--listen", "127.0.0.1", "--workspace", `127.0.0.1:${sshPort}`, "--pubkey-dir", join(state, "pubkey")];
		const host = spawn(process.execPath, hostArgs, { env: hostEnv, stdio: ["ignore", "pipe", "pipe"] });
		children.push(host);
		const log = createWriteStream(join(state, "host.log"));
		let memoryLog: Record<string, unknown> | undefined;
		for (const stream of [host.stdout, host.stderr]) {
			createInterface({ input: stream }).on("line", (line) => {
				log.write(`${line}\n`);
				if (line.includes('"message":"memory"')) memoryLog = JSON.parse(line) as Record<string, unknown>;
			});
		}
		const startedAt = performance.now();
		while (!(await listening(base))) {
			if (host.exitCode !== null) throw new Error(`the host exited with ${host.exitCode}:\n${existsSync(join(state, "host.log")) ? readFileSync(join(state, "host.log"), "utf8").slice(-2_000) : ""}`);
			if (performance.now() - startedAt > 60_000) throw new Error("the host did not answer within a minute");
			await sleep(100);
		}
		const startSeconds = (performance.now() - startedAt) / 1000;
		const watched = (sampler = new Sampler(host.pid!));
		const inspected = (inspector = await attachInspector(inspectPort));

		// A device, paired with a code the host mints as `claw pair` does.
		const paired = execFileSync(process.execPath, [...bridgeHook, join(options.claw, "src/host.ts"), "--root", join(state, "data"), "pair"], { encoding: "utf8", env: hostEnv });
		const token = await pair(base, /Pairing code \(single use\): (\S+)/.exec(paired)![1]!);
		const open = async () => {
			const client = await connect(base, token);
			clients.push(client);
			return client;
		};
		const client = await open();
		if (!client.extensions.includes("permessage-deflate")) throw new Error(`the socket is not compressed as a browser's is (extensions: "${client.extensions}")`);
		const shells = watchShells(client);
		const providers = await client.call<{ providers: { instanceId: string; models: { slug: string }[] }[] }>("server.refreshProviders", {});
		const provider = providers.providers.find((each) => each.models.length > 0)!;
		const modelSelection = { instanceId: provider.instanceId, model: provider.models[0]!.slug, options: [] };
		await client.call("projects.mutate", { type: "project.create", commandId: "rig-project", projectId: "rig", title: "Rig", workspaceRoot: join(state, "work"), createWorkspaceRootIfMissing: true });
		let commands = 0;
		const headers = { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" };
		const driver: Driver = {
			work: join(state, "work"),
			page: options.chrome === undefined ? undefined : model.page,
			launch: async (threadId, text) => {
				await client.call("orchestration.launchThread", { commandId: `launch-${threadId}`, threadId, projectId: "rig", title: threadId, modelSelection, runtimeMode: "full-access", interactionMode: "default", workspaceStrategy: { type: "root" }, initialMessage: { messageId: `first-${threadId}`, role: "user", text, attachments: [] } });
			},
			send: async (threadId, text) => {
				const id = ++commands;
				await client.call("orchestration.dispatchCommand", { type: "message.dispatch", commandId: `cmd-${id}`, messageId: `msg-${id}`, threadId, text, attachments: [], modelSelection, createdBy: "user", creationSource: "web", dispatchMode: { type: "start_immediately" } });
			},
			answered: async (threadId, starts, timeoutMs) => {
				await shells.shows(threadId, (shell) => shell.status === "completed" && shell.latestVisibleMessage?.role === "assistant" && shell.latestVisibleMessage.text.startsWith(starts), `the answer "${starts}"`, timeoutMs);
			},
			watch: async (threadId) => {
				const snapshot = await fetch(`${base}/api/orchestration/threads/${threadId}/bounded?deferWork=1&compactTurnItems=1&dedupeBodies=1&compactIds=1`, { headers });
				if (snapshot.status !== 200) throw new Error(`no snapshot of ${threadId} (${snapshot.status}): ${(await snapshot.text()).slice(0, 300)}`);
				const { snapshotSequence } = (await snapshot.json()) as { snapshotSequence: number };
				const device = await open();
				device.open("orchestration.subscribeThread", { threadId, afterSequence: snapshotSequence, ...WEB }, () => {});
				return () => device.close();
			},
			expect: async (threadId, text) => {
				// A transcript leaves a tool's output out until it is asked for, as the app asks when a row is opened.
				const transcript = await fetch(`${base}/api/orchestration/threads/${threadId}`, { headers });
				const { projection } = (await transcript.json()) as { projection: { turnItems: { id: string; type: string }[] } };
				const outputs: string[] = [];
				for (const item of projection.turnItems.filter((each) => each.type !== "user_message" && each.type !== "assistant_message")) {
					outputs.push(JSON.stringify(await client.call("orchestration.getTurnItem", { threadId, itemId: item.id })));
				}
				if (outputs.some((output) => output.includes(text))) return;
				const kept = join(SCRATCH, `${options.label}-${threadId}.outputs.json`);
				writeFileSync(kept, `[${outputs.map((output) => output.slice(0, 4_000)).join(",\n")}]`);
				throw new Error(`no tool output in ${threadId} has ${JSON.stringify(text)} in it; the first 4,000 characters of each are kept in ${kept}`);
			},
			connect: open,
			wait: sleep,
		};

		// The heap twice a second, to know what it was when the process was at its largest.
		let peak: { rss: number; heap: Heap } | undefined;
		let polling = true;
		const poll = (async () => {
			while (polling) {
				const reading = readProcess(host.pid!);
				const heap = await Promise.race([inspected.heap(), sleep(2_000).then(() => undefined)]);
				if (reading !== undefined && heap !== undefined && (peak === undefined || reading.rss > peak.rss)) peak = { rss: reading.rss, heap };
				await sleep(500);
			}
		})();

		const phases: Phase[] = [];
		for (const scenario of options.scenarios) {
			watched.begin(scenario.name);
			peak = undefined;
			await scenario.run(driver, options.size);
			await sleep(1_500);
			const readings = watched.phase();
			const heapAtPeak = (peak as { rss: number; heap: Heap } | undefined)?.heap.used;
			const heapAtEnd = (await inspected.heap()).used;
			let heldHeap: number | undefined;
			let heldRss: number | undefined;
			if (!options.observe) {
				await inspected.collect();
				await sleep(300);
				heldHeap = (await inspected.heap()).used;
				heldRss = readProcess(host.pid!)?.rss;
			}
			phases.push({ name: scenario.name, seconds: readings.seconds, cpuSeconds: readings.cpuSeconds, peakRss: readings.peak.rss, endRss: readings.end.rss, peakThreads: readings.peak.threads, heapAtPeak, heapAtEnd, heldHeap, heldRss });
		}
		polling = false;
		await poll;
		// A device that leaves makes the host write its memory line, as a deployed one does.
		client.close();
		await sleep(500);
		return { startSeconds, phases, memoryLog, ...(options.series ? { series: watched.series } : {}) };
	} finally {
		clearInterval(crowded);
		process.off("SIGINT", interrupted);
		process.off("SIGTERM", interrupted);
		await stop();
	}
}

const middle = (values: readonly (number | undefined)[]): number | undefined => {
	const sorted = values.filter((value): value is number => value !== undefined).sort((a, b) => a - b);
	return sorted.length === 0 ? undefined : sorted[Math.floor((sorted.length - 1) / 2)];
};
const mb = (value: number | undefined) => (value === undefined ? "-" : String(Math.round(value))).padStart(5);

function table(result: Result): string {
	const what = new Map(SCENARIOS.map((scenario) => [scenario.name, scenario.what]));
	const settings = [...result.unset.map((name) => `without ${name}`), ...Object.entries(result.env).map(([name, value]) => `${name}=${value}`), ...result.nodeOptions].join(" ");
	const rows = [
		`${result.label}: claw ${result.claw}, bridge ${result.bridge}, node ${result.node}${settings === "" ? "" : `, ${settings}`}${result.runs.length > 1 ? `, the middle of ${result.runs.length} runs` : ""}`,
		"             process        heap           after a collection                      processor",
		"phase        peak   end     at peak  end    heap  process    threads  seconds    seconds",
	];
	for (const phase of result.phases) rows.push(`${phase.name.padEnd(10)} ${mb(phase.peakRss)} ${mb(phase.endRss)}      ${mb(phase.heapAtPeak)} ${mb(phase.heapAtEnd)}   ${mb(phase.heldHeap)}    ${mb(phase.heldRss)}      ${String(phase.peakThreads).padStart(5)}    ${String(Math.round(phase.seconds)).padStart(5)}    ${phase.cpuSeconds.toFixed(1).padStart(7)}`);
	rows.push("MB. process: all the host has resident. heap: its main JavaScript heap in use, at peak as read twice a second.");
	rows.push("processor seconds: the processor time the process used, all its threads together; a phase's length is the scenario's.");
	if (result.phases.some((phase) => phase.heldHeap !== undefined)) rows.push("Each phase ends with a forced collection, so the next starts from a collected heap (--observe leaves that out).");
	rows.push("");
	for (const phase of result.phases) rows.push(`${phase.name.padEnd(10)} ${what.get(phase.name) ?? ""}`);
	return rows.join("\n");
}

function compare(files: readonly string[]): void {
	const results = files.map((file) => JSON.parse(readFileSync(file, "utf8")) as Result);
	// MB, and the processor time in seconds to one decimal.
	const metrics: readonly [string, (phase: Phase) => number | undefined, number][] = [
		["process, peak", (phase) => phase.peakRss, 0],
		["process, after a collection", (phase) => phase.heldRss, 0],
		["heap, after a collection", (phase) => phase.heldHeap, 0],
		["processor seconds", (phase) => phase.cpuSeconds, 1],
	];
	console.log(`${"phase".padEnd(10)} ${"MB (seconds where named)".padEnd(28)} ${results.map((result) => result.label.padStart(20)).join(" ")}`);
	for (const phase of results[0]!.phases) {
		for (const [name, read, decimals] of metrics) {
			const first = read(phase);
			const cells = results.map((result, index) => {
				const other = result.phases.find((each) => each.name === phase.name);
				const value = other === undefined ? undefined : read(other);
				if (value === undefined) return "-".padStart(20);
				if (index === 0 || first === undefined) return value.toFixed(decimals).padStart(20);
				// Rounded first, so a difference too small to show is +0 and not -0.
				const more = Number((value - first).toFixed(decimals));
				return `${value.toFixed(decimals)} (${more >= 0 ? "+" : ""}${more.toFixed(decimals)})`.padStart(20);
			});
			console.log(`${phase.name.padEnd(10)} ${name.padEnd(28)} ${cells.join(" ")}`);
		}
	}
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	if (argv[0] === "compare") return compare(argv.slice(1));
	const { values } = parseArgs({
		args: argv,
		options: {
			label: { type: "string", default: "run" },
			runs: { type: "string", default: "1" },
			only: { type: "string" },
			size: { type: "string", default: "1" },
			env: { type: "string", multiple: true, default: [] },
			unset: { type: "string", multiple: true, default: [] },
			"node-option": { type: "string", multiple: true, default: [] },
			claw: { type: "string" },
			bridge: { type: "string" },
			chrome: { type: "string" },
			"chrome-flag": { type: "string", multiple: true, default: [] },
			observe: { type: "boolean", default: false },
			series: { type: "boolean", default: false },
			keep: { type: "boolean", default: false },
			port: { type: "string", default: "5360" },
			out: { type: "string" },
		},
		strict: true,
	});
	const only = values.only?.split(",");
	const unknown = only?.filter((name) => !SCENARIOS.some((scenario) => scenario.name === name)) ?? [];
	if (unknown.length > 0) throw new Error(`no such phase: ${unknown.join(", ")} (there are ${SCENARIOS.map((scenario) => scenario.name).join(", ")})`);
	if (userInfo().username !== WORKSPACE_USER) throw new Error(`the rig runs as the user ${WORKSPACE_USER}, the one the host logs in to its workspace as; this is ${userInfo().username}`);
	// The label names the run's folder, which sshd's settings file names in turn.
	if (!/^[A-Za-z0-9._-]+$/.test(values.label)) throw new Error(`--label takes letters, digits, dots, dashes and underscores, not ${JSON.stringify(values.label)}`);
	const image = imageSettings();
	const notSet = values.unset.filter((name) => !(name in image));
	if (notSet.length > 0) throw new Error(`--unset takes a setting of the image, which has ${Object.keys(image).join(", ")}, not ${notSet.join(", ")}`);
	const options: Options = {
		label: values.label,
		claw: resolve(values.claw ?? join(HERE, "..", "..")),
		bridge: values.bridge === undefined ? undefined : resolve(values.bridge),
		chrome: values.chrome,
		chromeFlags: values["chrome-flag"],
		image: Object.fromEntries(Object.entries(image).filter(([name]) => !values.unset.includes(name))),
		unset: values.unset,
		env: Object.fromEntries(
			values.env.map((setting) => {
				const at = setting.indexOf("=");
				if (at < 1) throw new Error(`--env takes NAME=value, not ${JSON.stringify(setting)}`);
				return [setting.slice(0, at), setting.slice(at + 1)];
			}),
		),
		nodeOptions: values["node-option"],
		scenarios: SCENARIOS.filter((scenario) => (only === undefined || only.includes(scenario.name)) && (scenario.needs !== "browser" || values.chrome !== undefined)),
		size: Number(values.size),
		port: Number(values.port),
		observe: values.observe,
		series: values.series,
		keep: values.keep,
	};
	const runs: Run[] = [];
	for (let run = 1; run <= Number(values.runs); run++) {
		runs.push(await runOnce(options, run));
		console.log(`${options.label}: run ${run} of ${values.runs} done; the host answered ${runs.at(-1)!.startSeconds.toFixed(1)} s after it was started`);
	}
	const phases = runs[0]!.phases.map((phase, index): Phase => {
		const each = runs.map((run) => run.phases[index]!);
		return {
			name: phase.name,
			seconds: middle(each.map((one) => one.seconds))!,
			cpuSeconds: middle(each.map((one) => one.cpuSeconds))!,
			peakRss: middle(each.map((one) => one.peakRss))!,
			endRss: middle(each.map((one) => one.endRss))!,
			peakThreads: middle(each.map((one) => one.peakThreads))!,
			heapAtPeak: middle(each.map((one) => one.heapAtPeak)),
			heapAtEnd: middle(each.map((one) => one.heapAtEnd))!,
			heldHeap: middle(each.map((one) => one.heldHeap)),
			heldRss: middle(each.map((one) => one.heldRss)),
		};
	});
	const version = (dir: string) => `${execFileSync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim()}${execFileSync("git", ["-C", dir, "status", "--porcelain", "--", "src"], { encoding: "utf8" }).trim() === "" ? "" : " with changes"}`;
	const installed = JSON.parse(readFileSync(join(options.claw, "node_modules/@mgabor3141/pi-durable-t3/package.json"), "utf8")) as { version: string };
	const result: Result = {
		label: options.label,
		at: new Date().toISOString(),
		claw: version(options.claw),
		bridge: options.bridge === undefined ? installed.version : `${version(dirname(dirname(options.bridge)))} (${options.bridge})`,
		node: process.version,
		image: options.image,
		unset: options.unset,
		env: options.env,
		nodeOptions: options.nodeOptions,
		size: options.size,
		phases,
		runs,
	};
	const out = values.out ?? join(SCRATCH, "results", `${options.label}.json`);
	mkdirSync(dirname(out), { recursive: true });
	writeFileSync(out, `${JSON.stringify(result, null, "\t")}\n`);
	console.log(`\n${table(result)}\n\nwritten to ${out}`);
}

// What went wrong, in a sentence: a setting that is not one, a scenario whose script did not do its part, a host
// that did not start.
await main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
