// The always-on assistant: the codemode-first harness (workspace read/write/bash over pi-env SSH) behind the T3 bridge
// (`attachT3` from @mgabor3141/pi-durable-t3, which serves T3's web app), plus the title hook and shutdown copied from
// the bridge's example agent.
//
//   node src/host.ts --root <dir> [--listen <host>] [--workspace <host:port>] [--pubkey-dir <dir>]   serve
//   node src/host.ts --root <dir> pair                    mint a single-use pairing code and print the link
//   node src/host.ts --root <dir> remote [on|off|status]  remote access over your tailnet (`tailnet.ts`)
//
// The flags are the image's wiring, set by its `claw` launcher: the data dir (`--root`: storage, bridge state, SSH
// keys), the listen address (default 127.0.0.1), the workspace's SSH address (default workspace:22), and where the
// harness's public key is published for the workspace (default: not published). Your settings are environment
// variables, listed in .env.example; compose passes .env whole. Models: <root>/pi/auth.json (and models.json).
import { promptUpdateTitle } from "./prompt-update-title.ts";
import { statSync } from "node:fs";
import { parseArgs } from "node:util";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Registry } from "@earendil-works/pi-durable";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openHarness, RETRY_POLICY, threadToolExtensions, type HarnessLate } from "./harness.ts";
import { listedModels } from "./listed-models.ts";
import { cacheMissExtension } from "./cache-misses.ts";
import { ConversationCacheRetention } from "./cache-retention.ts";
import { launcherUpdates } from "./updates.ts";
import { imageProcessor } from "./images.ts";
import { McpManager } from "./mcp/manager.ts";
import { workspaceSource } from "./mcp/config.ts";
import { McpOAuth } from "./mcp/oauth.ts";
import { OAUTH_CALLBACK_PATH, oauthRoutes } from "./mcp/callback.ts";
import { SecretStore, withSecrets, withThreadSecrets } from "./secrets.ts";
import { connectWorkspace, ensureKeypair, WORKSPACE_HOME, workspaceEnv, workspaceTarget } from "./workspace.ts";
import { workspaceTerminalBackend } from "./terminal.ts";
import { setting, settingList } from "./env.ts";
import { browserFallbackEnabled, probeWebServices, webConfig } from "./web.ts";
import { BrowserBroker, browserEndpoint } from "./browser-broker.ts";
import { deviceName, readRemoteEnabled, readStatusFile, statusFile, Tailnet, tailnetUrl, writeRemoteEnabled, type TailnetStatus } from "./tailnet.ts";
import { attachT3, DESKTOP_APP_ORIGIN, mintPairingCode } from "@mgabor3141/pi-durable-t3";
import { frontendConfig, pairingText } from "./frontend.ts";
import { closeHarnessFirst, installShutdown } from "./shutdown.ts";
import { ntfyCheck, ntfyConfig, ntfySender } from "./ntfy.ts";
import { machineApprovalMs, Machines, type MachinesBridge, machinesCommand } from "./machines.ts";
import { Senders, sendersCommand, sendersMessagePrefix } from "./senders.ts";
import { titleThread } from "./title.ts";
import { workspacePressure } from "./pressure.ts";

/** An optional timeout in hours from an env setting, or undefined when unset. Not a positive number: fails loudly. */
function hoursMsSetting(name: string): number | undefined {
	const value = setting(process.env, name);
	if (value === undefined) return undefined;
	const hours = Number(value);
	if (!Number.isFinite(hours) || hours <= 0) throw new Error(`${name} must be a number of hours above 0, not ${JSON.stringify(value)}`);
	return hours * 3_600_000;
}

// An empty setting is an unset one (an `.env` line left blank).
const PORT = Number(setting(process.env, "CLAW_PORT") ?? 3775);
const PUBLIC_URL_SET = setting(process.env, "CLAW_PUBLIC_URL") !== undefined;
const PUBLIC_URL = (setting(process.env, "CLAW_PUBLIC_URL") ?? `http://127.0.0.1:${PORT}`).replace(/\/+$/, "");
/** Where your browser reaches this host (pairing links, OAuth callbacks): CLAW_PUBLIC_URL when set, else the tailnet
 * address while remote access is on and serves HTTPS, else loopback. */
const publicUrl = (root: string): string => (PUBLIC_URL_SET ? PUBLIC_URL : (tailnetUrl(root) ?? PUBLIC_URL));
const LABEL = setting(process.env, "CLAW_LABEL") ?? "claw";
/** A client's call that takes this long is logged by name (`a slow call`). */
const SLOW_CALL_MS = 500;
/** The agent's MCP configuration, in the workspace (Claude Code's user-scope file). */
const MCP_CONFIG_PATH = join(WORKSPACE_HOME, ".mcp.json");

const log = {
	info: (message: string, fields?: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), level: "info", message, ...fields })),
	warn: (message: string, fields?: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), level: "warn", message, ...fields })),
};

const USAGE = `usage: node src/host.ts --root <dir> [--listen <host>] [--workspace <host:port>] [--pubkey-dir <dir>]
       node src/host.ts --root <dir> pair
       node src/host.ts --root <dir> remote [on|off|status]`;

/** The command line: the image's wiring as flags (unknown ones refused), then the command and its argument. */
function parseCommandLine(argv: readonly string[]) {
	const { values, positionals } = parseArgs({
		args: [...argv],
		options: { root: { type: "string" }, listen: { type: "string" }, workspace: { type: "string" }, "pubkey-dir": { type: "string" } },
		allowPositionals: true,
		strict: true,
	});
	const workspace = values.workspace ?? "workspace:22";
	const match = /^(.+):(\d+)$/u.exec(workspace);
	if (match === null) throw new Error(`--workspace must be host:port, not ${workspace}`);
	return {
		root: values.root,
		listen: values.listen ?? "127.0.0.1",
		workspace: { host: match[1]!, port: Number(match[2]) },
		pubkeyDir: values["pubkey-dir"],
		command: positionals[0],
		argument: positionals[1],
	};
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	while (argv[0] === "--") argv.shift();
	let line: ReturnType<typeof parseCommandLine>;
	try {
		line = parseCommandLine(argv);
	} catch (error) {
		console.error(`${(error as Error).message}\n${USAGE}`);
		process.exit(2);
	}
	const { root } = line;
	if (root === undefined || (line.command !== undefined && line.command !== "pair" && line.command !== "remote")) {
		console.error(USAGE);
		process.exit(2);
	}
	const stateDir = join(root, "t3");
	const scratchDir = join(WORKSPACE_HOME, "scratch");
	const listen = { host: line.listen, port: PORT };
	if (line.command === "remote") {
		process.exit(await remoteCommand(root, line.argument ?? "on"));
	}
	// Which web app is served and which web apps served elsewhere may call (`frontend.ts`). Read first: a value that
	// cannot work stops the start here, before anything is opened, and `pair` prints its links by it.
	const frontend = frontendConfig(process.env);

	// `pair`: mint a code against the state dir's auth store and exit; the running host reads the store per attempt.
	// With remote access on and serving HTTPS, the link is the tailnet's, unless CLAW_PUBLIC_URL names another.
	if (line.command === "pair") {
		const { code } = mintPairingCode(stateDir);
		console.log(pairingText({ code, base: publicUrl(root), label: LABEL, frontend }));
		return;
	}

	// Models: pi's own files under <root>/pi (auth.json with keys, optionally models.json), read and refreshed in place.
	// No credentials at all is fatal: the host has nothing to answer with.
	const piDir = join(root, "pi");
	const models = await ModelRuntime.create({ authPath: join(piDir, "auth.json"), modelsPath: join(piDir, "models.json"), modelsStorePath: join(piDir, "models-store.json") });
	if ((await models.getAvailable()).length === 0) {
		console.error(`no models are available: put an auth.json with a provider key in ${piDir} (see the README).`);
		process.exit(1);
	}

	// The workspace: our keypair (made on first start, public half published for the workspace), then connected once;
	// its host key is accepted on first use and kept under the root.
	const sshDir = join(root, "ssh");
	ensureKeypair(sshDir, line.pubkeyDir);
	const workspaceConfig = { ...line.workspace, sshDir };
	let workspace;
	try {
		workspace = await connectWorkspace(workspaceConfig);
	} catch (error) {
		console.error(`cannot reach the workspace over SSH (${workspaceConfig.host}:${workspaceConfig.port}): ${(error as Error).message}`);
		process.exit(1);
	}

	// The harness's secrets, beside its data and outside `durable.db` (`secrets.ts`).
	const secrets = new SecretStore(join(root, "secrets.json"));
	// Filled in once the bridge is attached (below); the harness's own tools read it at each call.
	const late: HarnessLate = {};
	// The agent's own MCP configuration, `~/.mcp.json` in the workspace: it adds and edits servers itself; an edit is
	// picked up before its next request, and a broken entry is reported in its prompt, not fatal.
	// OAuth sign-ins come back to this host: the user's browser reaches it already (`mcp/oauth.ts`).
	const oauth = new McpOAuth({ redirectUrl: () => `${publicUrl(root)}${OAUTH_CALLBACK_PATH}`, store: secrets, secrets });
	const mcp = new McpManager({
		source: workspaceSource(workspaceEnv(workspace.connection), MCP_CONFIG_PATH, BACKGROUND_CONTEXT),
		logger: log,
		secrets,
		oauth,
		wrapTool: (tool) => withSecrets(tool, secrets, log),
		// MCP servers' approval elicitations show T3's App access approval card in the calling thread.
		approvals: () => late.bridge,
	});
	// Nothing waits on the reconnects: a rejection must not become an unhandled one, which ends the process.
	secrets.subscribe(() => void mcp.secretsChanged().catch((error: unknown) => log.warn("MCP reconnect after a secrets change failed", { error: String(error) })));
	await mcp.load();

	let toolRegistry: Registry | undefined;
	// The agent's browser is T3's preview browser (Browserless over CDP). Without one there is no browser at all: the
	// tools are not offered, and the log says why.
	const browserlessUrl = setting(process.env, "BROWSERLESS_URL");
	const browserlessToken = setting(process.env, "BROWSERLESS_TOKEN");
	const previewAgentTabIdleMs = hoursMsSetting("BROWSER_AGENT_TAB_IDLE_HOURS");
	const previewUserTabIdleMs = hoursMsSetting("BROWSER_USER_TAB_IDLE_HOURS");
	if (browserlessUrl === undefined) log.info("browser tools off: BROWSERLESS_URL is not set");
	// The one connection to it (`browser-broker.ts`): T3's preview borrows it, and web_fetch's browser fallback opens its
	// tabs in it. Nothing connects until something needs the browser.
	const broker = browserlessUrl === undefined
		? undefined
		: new BrowserBroker({
				endpoint: browserEndpoint(browserlessUrl, browserlessToken),
				ledgerPath: join(stateDir, "browser-ledger.json"),
				eventsPath: join(stateDir, "browser-fetch.jsonl"),
				...(setting(process.env, "BROWSER_CONFIG_TAG") === undefined ? {} : { configTag: setting(process.env, "BROWSER_CONFIG_TAG") }),
				log,
			});
	await broker?.start();
	// Web search and page fetch are services you run, as with Browserless: each tool only with its URL.
	const web = webConfig(process.env);
	if (web.searxngUrl === undefined) log.info("web_search off: SEARXNG_URL is not set");
	if (web.readerUrl === undefined) log.info("web_fetch off: READER_URL is not set");
	// web_fetch's browser fallback: a fresh-context tab when the reader fails. On when Browserless is configured,
	// unless WEB_FETCH_BROWSER_FALLBACK=0 turns it off.
	const browserFallback = browserFallbackEnabled(process.env, broker !== undefined) ? broker : undefined;
	if (web.readerUrl !== undefined && browserFallback === undefined) {
		log.info(
			broker === undefined
				? "web_fetch has no browser fallback: it needs BROWSERLESS_URL"
				: "web_fetch has no browser fallback: WEB_FETCH_BROWSER_FALLBACK=0 turns it off",
		);
	}
	// One non-blocking check of the configured services: an unreachable one is logged with why and the setting to
	// check, before the first tool call finds out. Nothing waits for it.
	void probeWebServices(
		{
			...(web.searxngUrl === undefined ? {} : { searxngUrl: web.searxngUrl }),
			...(web.readerUrl === undefined ? {} : { readerUrl: web.readerUrl }),
			...(browserlessUrl === undefined ? {} : { browserlessUrl }),
			...(browserlessToken === undefined ? {} : { browserlessToken }),
		},
		log,
	).catch((error: unknown) => log.warn("web service check failed", { error: String(error) }));
	// Notifications on your phone are ntfy, which you run yourself too (`ntfy.ts`): the bridge decides when a user who
	// is not looking at T3 is told, and this sends it. Without NTFY_URL nobody is told.
	const ntfy = ntfyConfig(process.env);
	if (ntfy === undefined) log.info("notifications off: NTFY_URL is not set");
	else await ntfyCheck(ntfy, log);
	// Dictation: T3's microphone can send recordings here, forwarded to an OpenAI-compatible transcription endpoint.
	const dictationUrl = setting(process.env, "DICTATION_URL");
	const dictation = dictationUrl === undefined
		? undefined
		: {
				endpoint: dictationUrl,
				...(setting(process.env, "DICTATION_API_KEY") === undefined ? {} : { apiKey: setting(process.env, "DICTATION_API_KEY") }),
				...(setting(process.env, "DICTATION_MODEL") === undefined ? {} : { model: setting(process.env, "DICTATION_MODEL") }),
			};
	if (dictation === undefined) log.info("dictation off: DICTATION_URL is not set");
	// Other machines the agent adds and the user approves; their keys and host keys stay here (`machines.ts`).
	// A machine's gate woken at startup, before the bridge is attached, waits for it (`machines.ts`).
	const bridgeAttached = Promise.withResolvers<MachinesBridge>();
	const machines = new Machines({
		dir: join(root, "machines"),
		approvalMs: machineApprovalMs(process.env),
		bridge: bridgeAttached.promise,
		// A machine whose host is a tailnet name is reached through this host's own node, whose SOCKS5 proxy dials the
		// hosts beside it. `claw remote` turns the node on; this is the state a call reads before it tries.
		tailnet: { proxy: "127.0.0.1:1080", state: () => (readRemoteEnabled(root) ? (readStatusFile(root)?.state ?? "starting") : "off") },
		log,
	});
	// Who sends messages: a paired client's person name, kept beside T3's pairing store; `/name` sets it.
	const senders = new Senders(join(stateDir, "senders.json"));
	const updates = launcherUpdates(process.env, log);
	const NONE_HIDDEN: ReadonlySet<string> = new Set();
	// The threads a person started keep their prompt cache for an hour, so a pause does not cost the whole context
	// again; an agent's and a scheduled task's threads keep pi's five minutes (`cache-retention.ts`).
	const cacheRetention = new ConversationCacheRetention((conversationId) => (late.bridge?.threadOf(conversationId)?.createdBy === "user" ? "long" : undefined));
	const harness = await openHarness({
		storagePath: join(root, "durable.db"),
		images: await imageProcessor(),
		browser: browserlessUrl !== undefined,
		web: { ...web, ...(browserFallback === undefined ? {} : { browserFallback }) },
		workspace,
		// A script's `models.*` lists what T3's model picker lists; the bridge below keeps the whole catalog.
		models: cacheRetention.models(listedModels(models, () => late.bridge?.hiddenModels() ?? NONE_HIDDEN)),
		late,
		machines,
		secrets: { store: secrets, log },
		// A summary's request starts with the conversation's own, so nearly all of its input should be `cacheRead`.
		compaction: {
			summarized: ({ conversationId, model, requests, usage }) =>
				log.info("a compaction's summary was written on the conversation", { conversationId, model, requests, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, cacheWrite1h: usage.cacheWrite1h ?? 0, input: usage.input, output: usage.output }),
			gaveUp: (conversationId, why) => log.warn("a compaction's summary was written from a transcript instead, uncached", { conversationId, why }),
		},
		extraExtensions: [
			mcp.extension(),
			cacheRetention.extension(),
			// A request that should have read the prompt cache and did not: it paid for the whole context again.
			cacheMissExtension(
				(miss) => log.warn("a prompt cache miss", { ...miss }),
				(rewrite) => log.warn("a prompt start was rewritten, invalidating the prompt cache", { ...rewrite }),
			),
		],
		onRegistry: (registry) => {
			mcp.attach(registry);
			toolRegistry = registry;
		},
	});
	// Connect MCP servers before the T3 bridge accepts input, so the first prompt sees their tools.
	await mcp.start();

	// Remote access over your tailnet, when `claw remote` turned it on: HTTPS to this host, SSH into the workspace.
	const target = workspaceTarget(workspaceConfig);
	const tailnet = new Tailnet({
		root,
		hostname: setting(process.env, "CLAW_TAILNET_HOSTNAME") ?? deviceName(LABEL),
		allow: settingList(process.env, "CLAW_TAILNET_ALLOW"),
		port: PORT,
		// The harness may listen on one interface (`--listen`, as this image does) rather than loopback.
		upstream: `http://${listen.host === "0.0.0.0" || listen.host === "::" ? "127.0.0.1" : listen.host}:${PORT}`,
		workspace: { host: workspaceConfig.host, port: workspaceConfig.port, user: target.user!, sshDir, hostKeyAlias: target.hostKeyAlias! },
		// Machines on the tailnet: the harness's `ssh` reaches them through this node's SOCKS5 proxy, and only the hosts
		// the user added are dialled (the file `machines.ts` writes).
		outbound: { address: "127.0.0.1:1080", allowFile: join(root, "machines", "tailnet-hosts") },
		log,
	});

	const env = workspaceEnv(workspace.connection, "/");
	let t3;
	try {
		t3 = await attachT3(harness, {
			models,
			stateDir,
			scratchDir,
			// Every image and file a user sends lives here, where the agent works, named to it by path.
			attachmentsDir: join(WORKSPACE_HOME, "attachments"),
			// T3 0.1.17: a key pasted into the composer is written to an owner-only file here, and its path named in the
			// message instead of the key; the path has T3's `secrets/files/<32 hex>` shape.
			pastedSecretFilesDir: join(WORKSPACE_HOME, ".claw", "secrets", "files"),
			// T3's dictation: recordings are forwarded to the configured OpenAI-compatible transcription endpoint.
			...(dictation === undefined ? {} : { dictation }),
			// Automation manifests and codemode/bash steps live here, in the workspace; each automation is a folder.
			workflowsDir: join(WORKSPACE_HOME, "automations"),
			// T3 works in the workspace container, with `/` as its root: every absolute path in the protocol is an
			// environment path, and there is no harness-filesystem fallback.
			env,
			// Integrated terminal shells run in that same workspace container, through pi-env's PTY daemon.
			terminal: workspaceTerminalBackend(workspace.connection, env),
			listen,
			label: LABEL,
			// CLAW_WEB_APP: a build of your own, or none; unset, the bridge serves the T3 web app it comes with.
			...(frontend.webApp === undefined ? {} : { webApp: frontend.webApp }),
			// T3's desktop app, and the web apps served elsewhere that CLAW_CORS_ORIGINS lets call.
			corsOrigins: [DESKTOP_APP_ORIGIN, ...frontend.origins],
			routes: oauthRoutes(mcp, oauth, log),
			commands: [machinesCommand(machines), sendersCommand(senders)],
			// A person's message starts with a hidden sender block: who sent it and when.
			messagePrefix: sendersMessagePrefix(senders),
			titleThread: titleThread(harness, models),
			// A webhook task's URL: where a sender reaches this harness (CLAW_PUBLIC_URL, else the tailnet address).
			webhookOrigin: () => publicUrl(root),
			// T3 shows the requests that failed in a row as one row that counts: "Retrying provider (3/64)".
			maxRetries: RETRY_POLICY.maxRetries,
			// What a change of the prompt is called in the thread: "Agent instructions updated: ~/AGENTS.md changed".
			promptUpdateTitle,
			// Under the image's launcher, T3 shows this harness's version on the pi provider and offers its update.
			...(updates === undefined ? {} : { updates }),
			// T3 learns the tailnet URL and the SSH host its editors open paths on ("Open in VS Code").
			remoteAccess: tailnet,
			// What a client waited long for: a call that took over half a second, by name.
			rpcLog: {
				onSuccess: (call) => void (call.kind === "request" && call.durationMs >= SLOW_CALL_MS && log.warn("a slow call", { method: call.method, ms: Math.round(call.durationMs) })),
				onFailure: (call) => void (call.kind === "request" && call.durationMs >= SLOW_CALL_MS && log.warn("a slow call", { method: call.method, ms: Math.round(call.durationMs), error: call.error })),
			},
			// The preview runs on the broker's connection, in the browser's profile context.
			...(broker === undefined
				? {}
				: {
						preview: {
							source: broker.previewSource(),
							...(previewAgentTabIdleMs === undefined ? {} : { agentTabIdleMs: previewAgentTabIdleMs }),
							...(previewUserTabIdleMs === undefined ? {} : { userTabIdleMs: previewUserTabIdleMs }),
						},
					}),
			...(ntfy === undefined ? {} : { notifyUser: ntfySender(ntfy) }),
			// A child's report and the notice of its question reach the parent as a message, past the thread tools'
			// scrubbing: a saved secret's value in them is its name too, as in what the thread tools return.
			postedText: (text) => secrets.scrubMarkedCuts(text),
			// T3's machine load warnings, of the workspace: its memory and processes against its container's limits.
			hostPressure: workspacePressure(env, BACKGROUND_CONTEXT),
			log,
		});
	} catch (error) {
		console.error(`failed to listen on http://${listen.host}:${listen.port}: ${(error as NodeJS.ErrnoException).code ?? "unknown"} (${(error as Error).message ?? ""})`);
		await mcp.close();
		await harness.close(BACKGROUND_CONTEXT);
		process.exit(1);
	}

	// The thread tools for scripts (`thread_prompt`, `thread_wait`, `thread_read`, `thread_search`, `thread_list`,
	// `thread_cancel`): a conversation that is a thread's head acts as that thread. Installed once the bridge exists,
	// before anything resumes. The `thread_*` tools are codemode's `thread` namespace (`threadToolExtensions`).
	// `schedule_task` takes a webhook's signing secret as `${NAME}`, so the value is not written into the conversation;
	// `thread_search`, `thread_read` and `thread_log` give a saved secret's value back as `${NAME}` (and take one so), and
	// every other tool does in what it returns. The start of a value at a cut is given back so too where the bridge marks
	// the cut: "…", a queued message's `truncated`, a `lastMessage` of 200 characters (`withThreadSecrets`).
	const threadTools = t3.threadTools({ callers: ["tools"] });
	for (const extension of threadToolExtensions({ ...threadTools, tools: withThreadSecrets(threadTools.tools ?? [], secrets, log) })) toolRegistry?.install(extension);
	// T3's inline HTML for scripts: `html_render` shows a page in the caller's thread, kept in /home/agent/attachments;
	// `html_preview` (with the preview browser) renders one first.
	toolRegistry?.install(t3.htmlTools({ callers: ["tools"] }));
	// T3's secret card: `request_secret` asks the user in the thread and saves the answer to the harness's secrets.
	toolRegistry?.install(t3.secretRequests({ save: (name, value) => secrets.save(name, value) }));
	// T3's question card: `ask_user` asks the user in the thread and waits for the answer.
	toolRegistry?.install(t3.askUser());
	// A `/compact` or `/reload` sent as a queued message waits its turn: the run that ends answers it before the
	// queue goes on.
	toolRegistry?.install(t3.queuedCommands());
	// A provider request whose first output has not arrived after ten seconds shows a quiet "Prompt processing…" row,
	// and forgets it when output arrives.
	toolRegistry?.install(t3.promptProcessing());
	// Durable deterministic automations: codemode/bash steps whose JSON results decide whether to wake a model thread.
	toolRegistry?.install(t3.automations());

	// Each thread's priority (T3's "Priority" option) in its requests and compaction summaries, for a model whose
	// provider sets `compat.vllmPriority` in models.json: the inference gateway takes a lower one sooner.
	toolRegistry?.install(t3.requestPriority());

	// What a tool result says besides its output (an exit code, a timeout, who stopped it) reaches the model as plain
	// lines after the output, as pi coding agent writes them, instead of pi-durable's `<harness>` block. Last: after
	// every extension that changes a result (a broken image's text, the answer to a direct call of a script's tool).
	if (toolRegistry !== undefined) toolRegistry.install(t3.plainResults(toolRegistry));

	// What the harness's own parts read from the bridge, at each use: T3's text-generation model (`summarize`, when it
	// names one of ours; titles get it per request), the models hidden from its picker (a script's model
	// lists), whose a thread is (cache retention, machines) and the approval card (machines). Agent `browser_open` pages
	// are T3's preview tabs, the ones the user sees; there is no other browser.
	late.bridge = t3;
	bridgeAttached.resolve(t3);
	const previewBrowser = t3.previewBrowser;
	if (previewBrowser !== undefined) late.previewBrowser = (conversationId, url) => previewBrowser.open(conversationId, url);

	tailnet.start();
	if (!readRemoteEnabled(root)) log.info("remote access off: `docker compose exec harness claw remote` turns it on");
	if (frontend.webApp === false) log.info("no web app is served: CLAW_WEB_APP is none");
	else if (frontend.webApp !== undefined) log.info("the web app served is CLAW_WEB_APP's", { dir: frontend.webApp });
	if (frontend.origins.length > 0) log.info("web apps served elsewhere may call: CLAW_CORS_ORIGINS", { origins: frontend.origins });

	let stopping = false;
	const shutdown = async () => {
		stopping = true;
		// First: the notifications that wait for the user to come back are sent now, while the rest closes. Nothing is
		// kept of them, and the bridge, which sends them as it closes too, is closed late.
		void t3.flushNotifications();
		// Then the harness, before what its calls use: a call in flight is cut off as by a restart, not failed.
		await closeHarnessFirst(
			() => harness.close(BACKGROUND_CONTEXT),
			async () => {
				machines.close();
				await tailnet.close();
				await mcp.close();
				await t3.close();
				// After the preview has let go of its tabs: Chromium closes as a user's would, and writes its profile.
				await broker?.close();
			},
		);
		// pi 1.11: stop the model runtime's catalog refreshes and auth resolution, and wait for credential writes in progress.
		await models.dispose();
	};

	// Crash resume: the caller resumes AFTER the attach resolved (the bridge's contract). An interrupted codemode call
	// replays its journal: completed nested calls do not run twice.
	harness.resume();
	// A facet that stops serving on its own cannot answer a paired client again: fatal, per the example's policy. A
	// shutdown closes it deliberately, and must then finish closing the harness rather than exit here.
	void t3.closed.then(() => {
		if (!stopping) process.exit(1);
	});

	log.info("pi-durable-claw host ready", {
		address: `http://${listen.host}:${listen.port}`,
		root,
		stateDir,
		workspace: `${workspaceConfig.host}:${workspaceConfig.port} (${workspace.remote.platform}/${workspace.remote.arch})`,
		models: (await models.getAvailable()).map((m) => `${m.provider}/${m.id}`),
	});
	console.log("\n  Pair a device: docker compose exec harness claw pair\n");

	installShutdown(shutdown);
}

try {
	await main();
} catch (error) {
	console.error(`pi-durable-claw host failed: ${(error as Error).stack ?? error}`);
	process.exit(1);
}

/** `claw remote [on|off|status]`: turn remote access on or off, and say where it stands: the login link, the tailnet
 * settings it still needs, or its address. The running host does the work; this waits for its report. */
async function remoteCommand(root: string, action: string): Promise<number> {
	if (action === "off") {
		writeRemoteEnabled(root, false);
		console.log("Remote access is off. The device stays in your tailnet's machine list until you remove it there.");
		return 0;
	}
	if (action !== "on" && action !== "status") {
		console.error("usage: claw remote [on|off|status]");
		return 2;
	}
	const wasOn = readRemoteEnabled(root);
	if (action === "status" && !wasOn) {
		console.log("Remote access is off. `claw remote` turns it on.");
		return 0;
	}
	const since = Date.now();
	if (!wasOn) {
		writeRemoteEnabled(root, true);
		console.log("Remote access is on. Waiting for the harness to start it...");
	}
	// A status written before it was turned on is an old run's.
	const fresh = (): TailnetStatus | undefined => {
		const status = readStatusFile(root);
		if (status === undefined) return undefined;
		if (!wasOn && statSync(statusFile(root)).mtimeMs < since) return undefined;
		return status;
	};
	for (let waited = 0; waited < 90_000; waited += 1_000) {
		const status = fresh();
		if (status?.state === "needs-login" && status.authUrl) {
			console.log(`\n  Log this device in to your tailnet (once):\n  ${status.authUrl}\n\n  Then run \`claw remote\` again to check.\n`);
			return 0;
		}
		if (status?.state === "needs-approval") {
			console.log("\n  Logged in; the device waits for approval in your tailnet's admin console (Machines).\n");
			return 0;
		}
		if (status?.state === "running") {
			const problems = status.problems ?? [];
			console.log(`\n  On your tailnet as ${status.dnsName}${status.owner ? `, owned by ${status.owner}` : ""}.`);
			if (problems.length > 0) {
				console.log(`\n  Still needed:\n${problems.map((problem) => `  - ${problem}`).join("\n")}\n\n  Then run \`claw remote\` again.\n`);
				return 1;
			}
			console.log(`\n  T3:  https://${status.dnsName}  (claw pair prints a link to it)\n  SSH: ssh agent@${status.dnsName}  (no key: your tailnet login is the key; T3's "Open in VS Code" uses it)\n`);
			return 0;
		}
		if (waited === 15_000 && status === undefined) console.log("  The harness has not reported yet. Is it running? (docker compose ps; docker compose logs harness)");
		await new Promise((resolve) => setTimeout(resolve, 1_000));
	}
	console.log("  No answer yet; `docker compose logs harness` shows what claw-tailnet says.");
	return 1;
}
