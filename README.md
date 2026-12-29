# pi-durable-claw

An always-on personal agent on [pi-durable](https://github.com/earendil-works/pi): coding, research, calendar,
watching for things, running on your server 24/7 and reachable from T3 Code on desktop, web and phone.

Unofficial; not affiliated with Earendil or T3. Working title. Experimental: what runs today is the codemode
assistant (a harness plus a workspace container, with optional HTTP MCP servers and tool search) served to T3 Code;
the rest of the design is not built yet.

## The idea in one rule

**Agent-written code never runs where the keys are.**

- The **harness container** runs the agent loop, holds your keys, and connects to your HTTP MCP servers. The agent
  reaches them only through codemode, never their keys.
- **Execution containers** are where the agent runs bash, Python and its own scripts. They hold no keys, so they need
  no permission system.

That is why the agent works without approval prompts: a full-autonomy agent can use what you gave it, but cannot
steal it. The one thing it asks for first is another machine of yours ("Machines" below), which holds what the
workspace does not.

## Automations

Deterministic automations live in the workspace at `/home/agent/automations/`: each automation is a folder with
`automation.json` and its codemode or bash step files. The bridge runs them as durable pi-durable tasks: schedules,
webhooks and manual runs start them; each deterministic step's JSON result can update durable state, wait for a signal,
or wake a model thread (a new thread or an existing one). Agent tools `automation_list`, `automation_run`,
`automation_show`, `automation_list_runs`, `automation_cancel`, `automation_signal` and `automation_hooks` manage them;
the full manifest, result envelope and webhook rules are in `@mgabor3141/pi-durable-t3`'s `docs/automations.md`. A
model call happens only when a step explicitly returns `wake`; deterministic steps run codemode with bash/file tools
or bash in the workspace, with no model or secrets.

Automation webhook URLs are served by the harness and are reachable from the tailnet (or through `CLAW_PUBLIC_URL`).
The workspace container is not on the tailnet, so a local process inside the workspace cannot call a webhook URL
directly. To trigger an automation from the workspace, use the agent's `automation_run` or `automation_signal` tools,
a schedule, or run the call on a machine that can reach the URL (for example through `machines`).

## Install

Requirements: a Linux server with Docker (Compose v2) and git, and a model provider you can reach from it.

1. **Clone** this repo on the server and `cp .env.example .env`. `.env` is where every setting goes: it lists them
   all, and compose passes it to the harness whole. Change it, then `docker compose up -d` to apply.
2. **Credentials.** Put pi's credentials file at `data/harness/pi/auth.json`, with an API key per provider, for
   example `{"anthropic":{"type":"api_key","key":"sk-..."}}`. If you use pi, you can copy yours from `~/.pi/agent/`,
   but prefer API keys: an OAuth login shared with another machine may be signed out on one of them when its token
   is refreshed. A `models.json` next to it adds custom providers and models; since pi 1.11 it can also declare decision
   and image models (`type: "classifier"` or `"image"`) and override built-in ones (`classifierModelOverrides`,
   `imageModelOverrides`).
3. **Start:** `docker compose up -d`. The harness image holds no harness: at its first start it downloads the newest
   version and installs it, which takes a few minutes (`docker compose logs -f harness` shows it). The app then
   listens on `127.0.0.1:3775`. If it is not up, the log says why; with no usable credentials the harness restarts
   in a loop.
4. **Pair:** `docker compose exec harness claw pair` prints a link. Open it in a browser, or paste it into T3's
   desktop app (Settings → Environments → Add environment). If you reach the server by another address, set
   `CLAW_PUBLIC_URL` so the link matches. Set `CLAW_LABEL` to name the T3 environment (default `claw`). T3 then
   shows a first-run wizard; skip the project import.
5. **Set the default model:** T3 → Settings → General → New threads → Model. T3 defaults new threads to the first
   model in the catalog, which may not be one you can use.

Everything worth keeping lives in `./data`, next to `compose.yaml`: `harness/` (your credentials, conversations,
pairings, settings, the harness's SSH key), `workspace/` (the agent's files, at `/home/agent` in its container)
and `workspace-ssh/` (the workspace's host key). The containers own them as uid 1000. The workspace's sshd is not published, and the Docker
socket is never mounted. There is no hako sshd image yet, so the workspace is a plain Debian image (python3, git, curl,
jq, imagemagick, unzip, openssh-client).

### Remote access (optional)

Claw can join your [Tailscale](https://tailscale.com) tailnet as its own device, as gmux does: nothing to install on
the server, no ports to open. It serves T3 over HTTPS with a real certificate, and SSH into the workspace, so T3's
"Open in VS Code" (also Cursor, Zed and JetBrains), file links and the file preview open the agent's files on your
computer. SSH needs no key: your tailnet login is the key.

1. Have a tailnet with **MagicDNS** and **HTTPS Certificates** on (https://login.tailscale.com/admin/dns), and
   Tailscale on the devices you connect from.
2. `docker compose exec harness claw remote` turns it on and prints a login link; open it and log the device in.
   (Or set `TS_AUTHKEY` in `.env` to log in without the link.)
3. `claw remote` again checks: it names what the tailnet still needs, or prints the addresses, e.g.
   `https://claw.<tailnet>.ts.net` and `ssh agent@claw.<tailnet>.ts.net`. `claw pair` now prints tailnet links.

Only the account that logged the device in gets through, on both HTTPS and SSH; `CLAW_TAILNET_ALLOW` adds logins or
tags (`partner@example.com,tag:laptops`), and T3's pairing still guards T3 as before. The device is named after
`CLAW_LABEL` (or `CLAW_TAILNET_HOSTNAME`). `claw remote off` turns it off; `claw remote status` reports. The first
SSH connection asks you to trust the device's key, which is kept with its state under `data/harness/tailscale`.

How it works: the harness runs `claw-tailnet` (`tailnet/`, Go with embedded Tailscale) while remote access is on,
restarting it if it exits. It forwards 443 to the harness and relays SSH to the workspace's sshd with the harness's
own key, checking the workspace's host key as the harness does; the agent's workspace gets no route into your tailnet.
Its state, the device's identity, lives in `data/harness/tailscale` and is part of your backup.

Without it, reach the app as before: on the server, an SSH tunnel to `127.0.0.1:3775`, or your own `tailscale serve`
with `CLAW_PUBLIC_URL` set to its URL (then "Open in VS Code" stays greyed out: it needs an SSH route to the
workspace).

### The web app (optional)

The harness serves T3's web app, of the T3 release named under "Update" below. Two settings in `.env` change what a
browser gets:

- **`CLAW_WEB_APP=none`** serves no web app. T3's desktop and phone apps connect as before, and so can a web app
  served elsewhere (below); the harness's own address answers a browser with a line saying there is no page. It
  frees no memory and no disk: the files are only read when a browser asks, and they still come with the install.
  T3's page for approving an outside MCP client is the web app's, so such a client cannot sign in to a harness that
  serves none.
- **`CLAW_WEB_APP=/data/web`** serves a build of your own instead, say of a T3 fork: the folder a web build makes,
  the one holding `index.html`, named as the harness sees it (`data/harness/web` on the server is `/data/web`). The
  harness speaks what the T3 release it follows speaks, so a build of another release may not work with it. A folder
  without an `index.html` stops the start.
- **`CLAW_CORS_ORIGINS=https://app.example`** lets a web app served elsewhere call this harness (several: separate
  them with commas). A browser lets a page call another address only when that address agrees, and unset, the
  harness agrees to T3's desktop app alone. With it one web app shows several harnesses: every other claw lists the
  address of the one that serves the web app, and is added to it with the link `claw pair` prints for that web app
  (T3 asks "Add this backend?" first). Each harness then has its own entry under Settings → Environments, and its
  devices under Sharing & access ("Showing access for"). For an https web app the harness needs an https address
  (remote access, or `CLAW_PUBLIC_URL`): a browser blocks an https page's calls to nearly every plain http one, and
  `claw pair` prints no link for it otherwise. Listing a web app lets it ask to be paired, no more; **pair only with
  web apps whose server you trust:** once paired, the page can do in this harness whatever you can, and so can
  whoever serves it. T3's own hosted web app, `https://app.t3.codes`, is always T3's newest release; it has not been
  tried with claw.

### Update

In T3: Settings → Providers shows the harness's version on the `pi` provider, as "claw 680f25f, pi 1.7.0, t3 0.1.13"
(the harness's commit, then the pi and T3 releases it is built on; the list shows the first part, the provider's own
panel all of it), and "Update available" with **Update now** when there is a newer one (the sidebar's update button and "Update all" offer it too), in the web app and the
desktop app. The harness looks for a newer version when it starts, every hour, and when you press Refresh there.
From a shell, `docker compose exec harness claw update` does the same.

Either way the newest version is installed beside the one that runs, then the harness restarts into it: it is down
while its data is copied and the new version starts, and T3 reconnects. Runs in flight resume, as after any restart.
Nothing updates on its own.

- `claw version` says what runs, what ran before it, and where each came from.
- Before a new version starts, the harness's data is copied as it was. A version that exits before it has served
  once is undone on the spot: the data is put back exactly as copied (what the version added, such as the
  database's write-ahead log, is removed) and the version before runs again. The log says so, and so does
  T3 where it offers that version again.
- `claw rollback` restarts into the version before. The data stays as it is; the copy from before the update is in
  the `app` volume (`/app/data-before-update` in the container), for a version that cannot read what a newer one
  wrote. It refuses when the version before cannot read the database as it is now: a newer pi moves `durable.db` to a
  newer schema the first time it opens it (pi 1.8.0 to schema 3), and an older one does not start on that. The version
  that runs then keeps running, and the data is left as it is (reading it may leave SQLite's `durable.db-wal` and
  `durable.db-shm` beside it). Going back needs that copy, and loses what was written since. The check is the launcher's,
  which comes with the image: an image built before it goes back without asking.
- `CLAW_VERSION` in `.env` names the version to run instead: a branch, a tag or a commit of this repository. A
  start with another version installed switches to it, and `claw update` then follows that branch. Unset, the
  harness keeps the version it has until you run `claw update`.

A version is a commit of this repository, downloaded from GitHub and installed with its own lockfile; the harness is
not on npm yet. The installed versions live in the `app` volume, not in `./data`: removing the volume
(`docker compose down --volumes`) only means the next start downloads the newest version again.

The image itself (Node, the launcher, `claw-tailnet`, the workspace) changes rarely:
`git pull && docker compose up -d --build` updates it, and a version that needs a newer Node says so instead of
installing.

### Backup

Stop the stack (`docker compose down`) and archive `./data`, keeping ownership (e.g. `sudo tar -cpzf claw.tgz data`).
Restore all of it together: the conversations (`harness/durable.db`) and the bridge's state (`harness/t3/`) are a pair,
and the workspace's host key is the one the harness trusts. The archive holds the harness's SSH keys (the
workspace's and every machine's) and your `auth.json`, so treat it like your credentials.

## Workspace tools

The `read`, `write`, `edit` and `bash` tools run in the workspace over SSH and start in the conversation's own
working directory: a project's root, a Scratch thread's folder, or `/home/agent`. The prompt carries the global
`AGENTS.md` and global skills from `~/.agents/skills`, then the working directory, the project's `AGENTS.md` and
its `.agents/skills`, and the local time when the conversation started (recorded when it was created, so a prompt
rendered again still names it). The agent owns its tools under
`/home/agent`; the workspace image reads `PATH` from `~/.ssh/environment` and includes `jq`. The model tool list is
`read`, `write`, `edit`, `bash`, `codemode` and the bridge's `request_secret` and `ask_user`, and it never changes. The model calls
the four workspace tools directly for a single step (a `bash` call is T3's command row), and `codemode` for several
steps at once or any other tool; scripts call them as `tools.read(args)`, `tools.write(args)`, `tools.edit(args)` and `tools.bash(args)`. A model that calls a script-only tool directly anyway
(`ssh`, say) gets the script to send instead of pi-durable's "Tool ssh is not available": the same tool with the same
arguments, inside `codemode` (`src/direct-calls.ts`).

`read` called directly gives the text, cut at 2,000 lines or 50 KB (pi-durable's bound on what a call returns to the
model), or the image itself. In a script it gives a text file's whole text (or the lines `offset` and `limit` select), or
an image as `{ type: "image", data, mimeType }`; show it with `image(result)`. There is no size limit on what a script
reads: the limit is on what reaches the model, codemode's output. (pi-durable's `read` already returns an image as its content, but a tool without an output schema gives
scripts only its text, so the picture would arrive as `""`; claw gives `read` that schema.) A file that cannot be read
as an image says why, and the call rejects.
An image is prepared for the model by pi-durable's pi-images image processor (`src/images.ts`): turned upright by its
EXIF orientation, converted when providers do not take its format (BMP becomes PNG), and shrunk to the model's image
limits (by default 2000x2000 pixels and 4.5 MB of base64), with a note giving the scale for mapping coordinates back
to the original. It runs in a worker thread that exits after 30 s without images. The harness checks it can load
pi-images at start, and does not start without it.

The same goes for an image a script shows with `image()` (a full-page `browser_screenshot`, a generated image, an MCP
tool's, a data URL), but only one the model could not take as it is: a type providers do not take inline, more than
4.5 MB of base64, or wider or taller than 2000 pixels by its header. That one is fitted, followed by a note with the
scale, and codemode's saved file stays the original. Every other image reaches the model exactly as the script gave it.

What a result says besides its output reaches the model as pi coding agent writes it: the output, then a plain line
for each thing to know. pi-durable would put them in a `<harness>` block with a severity; the bridge's `plainResults`
(installed last in `src/host.ts`) writes them out:

- `Command exited with code 3`, `Command timed out after 60 seconds`, and `(no output)` for a command that printed
  nothing.
- `[Showing the last 1998 lines. Full output: <file>]` for a command that printed more than the model is shown
  (`[Showing the last 1996 lines; earlier output is not shown.]` for one that was cut off, whose file is not known),
  and `[Showing lines 1-1998 of 5000. Use offset=1999 to continue.]` for a file too long to show: `read` gives a file
  whole, so a script gets all of it, and what the model is shown is cut where pi-durable's bound is.
- A call that was cut off says by what: `Command interrupted by the user; it may have partially run`, `... by another
  agent (<its reason>)` for a thread another agent stopped, `... by a restart of the harness`. A stopped script says
  which calls it had made. A call that did not run says so: `Not run: The user did not allow nas`.
- Nothing else is said of a stop: what you send next reaches the model as you sent it. When you stop the agent while
  it writes, its unfinished answer is not sent again.

Tool argument errors are concise (`src/tool-results.ts`): a validation failure keeps the reason lines and adds the
expected signature (`Invalid arguments for write: ... Expected: write(args: ...)`), without echoing the received
arguments. An open object schema (the coding tools and the machines' wrapper) runs with an unknown top-level argument
and appends `Warning: <tool> has no parameter "…"; ignored. Valid parameters: ...` to the output; open structured
output gets `_warning` too. A closed schema rejects an unknown field as a validation failure. `write` and `edit` confirm
with counts rather than the path: `Successfully wrote 49 lines (2,431 chars) in your workspace.` or `Successfully
replaced 1 block (+2/-1 lines) in your workspace.`; on a machine the workspace phrase is dropped and `details.machine`
records where it ran.

Two results keep pi-durable's form. A call that had not started when you pressed Stop gets its result from the run,
not from a tool, where no extension can change it: `Tool bash was aborted`, in the block. And a text that would be cut
inside a line (a minified file, one line longer than the bound) is cut by pi-durable, which says how many bytes it
dropped. One thing is lost: what a stopped script had printed, since pi-durable formats a script's output only once
the script ends.

In T3 a command's row shows the exit code itself (a red `exit 3` under the output), so the line that says it is left
out there.

`ssh` runs one command on another machine from the workspace, with the workspace's `~/.ssh` keys and config.
`ssh({ host, command, timeout? })` passes the remote command to the remote shell exactly as written, so a script needs
no second layer of quoting. It is `bash` running `ssh -n -o BatchMode=yes -o StrictHostKeyChecking=accept-new --
<host> <command>`, and it returns what `bash` returns. It never prompts: a password fails with exit code 255. A host
seen for the first time is trusted and its key saved in the workspace's `~/.ssh/known_hosts`; a host whose key has
changed since fails with exit code 255. A secret goes into the
remote command as `${NAME}`. A bare `$NAME` of a secret is refused, since the remote shell does not have it; any other
`$VAR` or `${VAR}` belongs to the remote shell. `ssh` stays until machines (below) do all it does; then it goes.

## Machines

The agent can work on other machines through the harness, which holds the keys and the connection, and asks you
before it connects. `machine_add({ name, host, user?, port?, cwd? })` names a machine and returns the harness's own
public key for it, as an `authorized_keys` line (`restrict`: no forwarding of any kind). The agent installs it there
with access it has, or asks you to; the private key never leaves `./data/harness/machines/`. From then on `bash`,
`read`, `write` and `edit` take `machine: "<name>"` and run there as they run in the workspace (pi-env's daemon over
SSH, as the workspace itself is reached: the same results, Stop and timeouts, and a secret in a command as in the
workspace). T3's row for such a command starts with `# on <name>`, so it does not read as one that ran in the
workspace, and a long output's full file is said to be on that machine (`Full output on <name>: <file>`).
`copy_file({ from: { path, machine? }, to: { path, machine? } })` moves a file of any size or kind between
the workspace and a machine, or between machines. `machines_list()` and `machine_remove({ name })` do what they say;
the list's `via` is `tailnet` for a machine on your tailnet, `direct` for one reached by its address.

**Commands run in the user's session.** A command sent over SSH lands in a logind session with no seat: a real shell,
but none of the environment a desktop sets up, and polkit treats the session as inactive, so mounting a removable disk
or anything else seat-gated answers `auth_admin`. A coding agent at that desk would simply have it. So at each
connection the harness asks the machine's systemd manager for its environment (`systemctl --user show-environment`,
which the desktop fills in at login) and runs every command as a transient scope of that manager
(`systemd-run --user --scope`), which inherits it and belongs to the user's own session. Nothing is written down per
machine: no desktop names, no socket paths, no polkit rules. A machine without systemd, or with no user manager
running, is probed and its commands run as before. The wrapper passes `--expand-environment=no` (systemd-run would
otherwise expand `$VAR` in a command meant for the shell) and travels the command base64-encoded, so its own quoting
can never change what runs; `--scope` keeps it the caller's child, with the same stdio, exit code and signals.

**Machines on your tailnet.** A machine whose host is a MagicDNS name (`….ts.net`) or an address in Tailscale's
`100.64.0.0/10` is reached through this host's own tailnet node: `claw remote` turns the node on, and its SOCKS5 proxy
on `127.0.0.1:1080` carries the harness's `ssh` (`~/.ssh/config` is not involved; `machines/ssh_config` is written by
the harness). Only the hosts of machines you added are dialled: `machines/tailnet-hosts` names them, and the proxy
re-reads it as machines come and go, so the agent cannot wander to other peers on the tailnet whatever its ACLs say.
A machine on the tailnet that cannot be reached yet says why (`remote access is off`, or the node has not logged in)
instead of timing out. The workspace's `ssh` tool runs in the workspace container, which has no node of its own; it is
for machines reached directly.

The first use of a machine in a thread waits for your approval: T3's approval card in the run, and "Needs approval" in
the sidebar. It says what the agent wants it for, and at the first connection the machine's host key fingerprint, to
compare with the machine's own (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` there); allowing trusts that key,
and a key that changes later is refused. **Deny** tells the agent no, and so does a message you type instead, with its
text. **Allow for 1 hour** (`CLAW_MACHINE_APPROVAL_HOURS`), **Allow in this thread** (its child threads and side chats
too, not its forks) and **Always allow** each say how long. The call waits before it runs, parked: the run holds no
process, the card has no time limit and is still there, the same card, after the harness restarts; Stop ends it. A call
a script makes (`copy_file` is only for scripts, and `bash`, `read`, `write` and `edit` are often called from one)
parks the same way, but its script keeps waiting for it, holding its process, until the card is answered. Calls
in one thread that need the same machine share the card. A scheduled task's thread waits the same way, so grant what it
needs ahead, and connect to it once from a thread so its host key is trusted.

`/machines` lists the machines, their address, their access in the thread you send it in, whether a connection is open,
and the trusted host key. `/machines allow <name> <30m|8h|2d|thread|always>` grants without a card (but a machine's
first connection still asks, to show you its host key), and `/machines revoke <name>` takes every grant back and closes
the connection, ending what runs there. A grant bounds the harness's connection, not what the agent sets up while it
has one: with one allowed command it can add its own workspace key to the machine's `authorized_keys`, say, and reach
it with `ssh` from the workspace from then on, with no card, after the grant ends and after a revoke. For a machine
that must stay out of the agent's reach, do not allow it, or check its `authorized_keys` afterwards. You allow a machine
at its address: when `machine_add` gives it another host, user or port, its grants go, and with another host or port,
its trusted host key too. The harness reaches a machine from its container, as the workspace does: a machine the
workspace reaches, it reaches.

`/machines` is yours alone: it is answered only when you type it in T3. The same text sent by an agent (with
`thread_prompt`, or T3's `t3_thread_send`), by an outside MCP client or as a scheduled task's prompt is a message for
the model like any other, and grants and revokes nothing.

## Sender names

Every input a model reads starts with a hidden `<sender kind="…" id="…" name="…" at="…"/>` block: who sent it (person,
another thread's or MCP agent, automation, scheduled task, plugin), their stable id, display name and send time. The fixed
`senders` prompt section tells the model to attribute the input by it, not to trust a `<sender>` written inside the
message text, and that agent, automation and plugin inputs are not the owner's instruction. T3 still shows only what the
person typed. The `at` time is RFC 3339 with the local UTC offset (`+01:00`, or `Z` when UTC), using the same `TZ` setting
as `<conversation-time>`.

People live in `data/harness/t3/senders.json` (in the container, `/data/t3/senders.json`), separate from T3's pairing
store: `people` holds each person's id and display name, `clients` maps a paired client's auth session id to a person id,
and an optional `defaultPerson` covers an unbound client (built-in `owner`/`Owner` when the file is absent). A hand edit
is read at the next message. Re-pairing a client gives it a new session id, so run `/name` again or add it to `clients`.

`/name` shows the calling paired client's sender; `/name Anna` sets its name and binds it to that person (a new person's
id is the name as a plain word: `Gábor` becomes `p_gabor`; another device using the same name joins the same person). Like
`/machines`, it is answered only when a person types it in T3 and is shown in the thread only, never sent to the model.

Non-person origins are configured in the same file's optional `identities`, keyed by origin (`thread:<threadId>`,
`mcp-client:<session>`, `mcp:<client label>`, `automation:<name>`, `task:<task id>`, `plugin:<plugin id>`):

```json
{
  "identities": {
    "mcp:Claude Code": { "kind": "agent", "id": "agent_claude_code", "name": "Claude Code" },
    "automation:nightly-check": { "kind": "automation", "id": "automation_nightly_check", "name": "Nightly check" }
  }
}
```

Without an entry, the id is derived as `<kind>_<plain name>` (for example `agent_claude_code`,
`automation_nightly_check`).

## A fixed system prompt

The system prompt is rendered at a thread's first request and then sent byte for byte the same, so the provider's
prompt cache keeps the whole prefix. Edits to `AGENTS.md` and skills, `~/.mcp.json`, and tools registered while the
harness runs change nothing in a running thread's prompt. New threads, child threads included, get the current prompt
at once.

A running thread renders it afresh after:

- `/reload`, a T3 slash command. The bridge removes every shown section, and the next request renders all of them.
- A compaction. Its first request writes the whole prompt again anyway. The one exception: if a `/reload` happened
  within the history the compaction keeps (its last ~20k tokens), the prompt that reload rendered stays.

And it follows its files by itself where that costs nothing, with the user's next message (never in the middle of a
run's tool calls):

- A model that takes a system message in the middle of a conversation is told of a changed `AGENTS.md`, skill list or
  MCP server list: the changed section is appended where the conversation is ("Updated system prompt section …"),
  behind everything the provider has cached, so the cache holds. pi's catalog says which models take one
  (`compat.supportsMidConvoSystemMessages`: the current Anthropic and OpenAI models); for a model of your own in
  `models.json`, set the flag only if the model follows such a message. Only those sections follow: the tool catalog
  and the rest change with a deploy, and wait for a `/reload` or a compaction.
- Any other model's prompt is rendered again, whole, when its prompt cache has expired: the context is paid for again
  anyway. While the cache holds, or where nothing says whether the provider caches or for how long (a local engine;
  see "Prompt cache" below), the prompt is kept and `/reload` is the way.

The thread says so where it happened, as a quiet row among the agent's work: "Agent instructions updated: ~/AGENTS.md
changed", "… skill added (release-notes)", "… MCP server removed (github)". Opened, the row lists the lines that
differ. A prompt rendered again the same shows nothing. A file that cannot be read
(the workspace does not answer) leaves its section as the thread shows it.

The codemode section is a catalog (`src/codemode-catalog.ts`): `read`, `write`, `edit` and `bash`, whose definitions the
request carries as the model's own tools, are named once with what each gives a script, said of the call a script
makes (`tools.read`; a plain `read(...)` is not defined there); every other harness tool has
one line: its description's first sentence, then `→` and what a script's call resolves to (`string`, or the value's
fields, as deep as fits in 160 characters; `same as <tool>` for a shape the tool above it in its group has shown). A
script reads a tool's declaration with `await api(name)` before first using it, as tool search works in Claude Code
and Codex. Declaring every tool in full made the prompt about
7,000 tokens. MCP tools are left out
of it, since a server can bring dozens; scripts find them with `await api("<server>")` or `await api({ query, namespace? })`. A tool registered after the prompt was rendered can
be called at once and is found the same way. `src/fixed-prompt.ts` keeps the prompt, and
`test/fixed-prompt.test.ts` checks both that every section is kept and that a change sends the same bytes.

## Compaction

When a conversation reaches 80% of the model's window, compaction keeps the newest 16% of it verbatim and replaces the
older span with a summary. Those are the DeepSeek harness's ratios (`thresholdRatio` and `retainRatio` in
compaction-basic), resolved per model from the catalog in `harness.ts`; pi's own defaults (keep 20,000 tokens) suited a
200k window and left a 1M model with 2% after every compaction. The bridge sets a cut of its own for each compaction: a
quarter of what the thread used, never under 20,000 tokens and never more than the 16% share above, which still binds
at the threshold. Automatic thresholds, the cut and `/compact` come from
pi-durable; the summary is stored as the durable `pi.compaction` entry and shown as a completed item in T3.

`/compact` typed while the agent works compacts at once, beside the run. Sent as a queued message (T3's queue), it
waits its turn instead: the run before it ends, the context is compacted, and then the messages queued behind it go
on. In the queue it is a message like any other: it can be edited or removed, and "send now" compacts at once. A
queued `/reload` waits the same way, and the message behind it gets the prompt rendered again.

The summary is asked for on the conversation itself. The request is the one the agent would send next (its system
prompt, tools and history, through the same request hooks, with the same options) with one more message that says to
stop and write the summary. A provider's prompt cache matches the start of a request byte for byte, so this request
reads the whole conversation from the cache the agent's own requests wrote: a tenth of the input price on Anthropic,
where a summarizer with its own prompt pays for every token again. Claude Code, opencode and Codex do the same; pi's
own compaction does not. What follows from it:

- The summary is written by the thread's model, at its thinking level, and covers the recent tail too, which is also
  kept as it is.
- The cache is only there while it lives (an hour after the last request in a thread you started, 5 minutes in an
  agent's; see "Prompt cache" below), so a `/compact` on a thread left alone for longer pays the full price once, as
  any next message would.
- While the thread works (`/compact` during a run, or the automatic one that starts 48k tokens before the window is
  full), the summary covers the conversation up to the answer whose tools are still running, which is where the
  request in flight ended. The thread goes on meanwhile, and what it writes stays after the summary.
- The tools stay in the request, since leaving them out would be another prefix. A model that calls one instead of
  writing the summary gets "not run" for an answer and is asked again, three requests at most. None of that is
  written to the conversation.
- The harness logs each summary with its `cacheRead` and `cacheWrite`: nearly all of the input should be `cacheRead`.

**Idle compaction.** With T3's setting "Compact idle threads" (Settings → Providers) on "Before the cache expires", a
thread left alone with more than 200,000 tokens of context is compacted 2 minutes before its prompt cache expires:
58 minutes after its last request for a thread you started, 3 minutes for an agent's. The summary is then still read
from the cache, and the message you send when you come back starts from a small context instead of paying for the
whole one again. T3's default, "When you return", does nothing here (its web app does that for Claude threads only).
A thread that is snoozed, settled, archived, waiting for an answer or for child threads is left alone. A restart
of the harness keeps the compactions that were waiting: threads whose last run ended within the cache's lifetime are
looked at again when it starts, and when the setting is turned on.

A summary from a transcript is what is left when that cannot work or would cost more: the context is already over the
model's window (an overflow), the request fails, the model writes no summary, or the prompt cache has expired (a
`/compact` after a long pause: asked on the conversation, the whole context would be written to the cache again, at
more than the input price, for one request). It is pi's coding-agent summary prompt over the
conversation as text: a previous summary is updated through `<previous-summary>`, a cut inside a user turn gets a
separate turn-prefix summary, and Critical Context asks for the relevant files. The log says why it was used.

## Prompt cache

A provider keeps what a request started with for a while, and a next request that starts the same reads it at a
tenth of the input price (Anthropic's numbers). How long is the client's choice per request: 5 minutes, written at
1.25× the input price, or an hour, written at 2×.

- A thread a person started (in T3, a fork or a side chat of one) is cached for an hour: a pause of ten minutes
  should not cost the whole context again. A scheduled task starts its threads as whoever created it, as T3's does: a
  task you created in T3 gets the hour too.
- A thread an agent started (`thread_prompt`, or a task an agent scheduled) keeps pi's default of 5 minutes: such
  threads rarely pause and resume, so the dearer write would buy nothing. Claude Code makes the same split.

How long a cache lasts, as the harness counts it (`src/prompt-cache.ts`): the model's `promptCache` in pi's catalog,
in seconds for the short and the long retention, else Anthropic's two lifetimes for a provider that reports its cache
writes as Anthropic does. A provider that reports cache reads alone and has no lifetime in the catalog has none to
count, and its cache is taken to hold however long the thread paused. That is a local engine (llama.cpp, vLLM): it
keeps a conversation for hours, until it needs the room for another. So after a pause its prompt is not rendered again
(`/reload` or a compaction does that), and a compaction asks for its summary on the conversation. Each of these would
otherwise read again, from the start, a context the engine still holds. If your engine does drop a conversation by
the clock, give the model's entry in `models.json` a `promptCache`:
`{ "short": 14400 }` is four hours.

The harness logs `a prompt cache miss` (a warning) for a request that should have read the cache and did not: the
request before it wrote the cache, to the same model, within its lifetime, and nothing rewrote the start of the
request since (a compaction does, on purpose, and so does a prompt change for a model that cannot be sent one in
place; an update sent in place is checked like any request). The line has what the request before sent (`expected`), what
this one read (`cacheRead`) and wrote, and the seconds between them. A miss means the whole context was paid for
again: something changed the request's start (a tool's description, text inserted before the end, the thinking
level), or the provider dropped the entry. `docker compose logs harness | grep "a prompt cache miss"`.

A tool change a model cannot take in place rewrites the start too, and is logged: `a prompt start was rewritten,
invalidating the prompt cache`, with the entry and how many tools were added or removed. A miss on a provider with no
lifetime to count is logged however long ago the request before it was, with `lifetimeS: null` and `lifetimeKnown:
false`: its cache is evicted by usage, not by the clock, so no pause explains a low read.

pi-durable has one retention setting for the whole Harness, so `src/cache-retention.ts` chooses per conversation: a
request hook remembers each conversation's provider session with the retention its thread gets (the bridge's
`threadOf` says who started it), and a wrapper around the model calls sends a request of that session with it. This
is a stand-in for a per-conversation option upstream. Where the provider reports it, the hour shows as
`cacheWrite1h` in a response's usage; providers without the choice ignore it.

## Failed requests

A model request that fails for a passing reason (out of usage, a rate limit, an overloaded provider, the network) is
sent again: after 2 seconds, then twice as long each time up to 5 minutes, 64 times. That is 4 hours 48 minutes in
all, and it is `RETRY_POLICY` in `src/harness.ts`. The wait is durable: it survives a restart, and Stop ends it.

A provider that says when to come back (`retry-after`) is taken at its word first, for up to a minute: pi waits
inside the request and sends it again, three times at most, before the request counts as failed for the retries
above (`PROVIDER_RETRY`). A longer wait is refused at once: an exhausted plan asks for hours or days, and a wait
inside a request shows only that the thread is working and is not ended by Stop.

That longer wait is not retried through either. The provider has said when the limit resets, so the run ends at once
and the bridge acts on that time:

- A reset within 5 hours is waited for. T3 shows "Usage limit reached · Resumes 9:40 PM" above the composer, and 30
  seconds after the reset the run goes on by itself, as after `/continue`: nothing is written for the model to read.
  "Cancel auto-resume" calls it off, and so does a stop that reaches the thread (an agent's `thread_cancel`, or your
  Stop on the thread that started it): it then says "Resets …". T3's own Stop button does nothing on a thread that
  waits. Resume or `/continue` goes on at once.
- A later reset ends the run: "Resets …", with "Resume at reset" to wait for it after all. With T3's setting
  "Auto-resume limited threads" on, any reset is waited for, however far.
- A message sent while a thread waits starts nothing. It is queued as behind a working run and delivered when the
  run goes on; "Send now" on it starts it at once and ends the wait.
- A note (`thread_prompt` with mode "notify") or a `/reload` while a thread waits starts nothing either and does not
  end the wait: the run goes on at the reset with it in its context. (With a message queued behind the wait, a note
  starts that message's turn at once.)
- A thread that waits still counts as working for whoever waits for it: a parent is not told its child failed.
- The wait survives a restart; a reset that passed while the harness was down is acted on when it starts.

Only a failure that says how long to wait is handled so (Anthropic's does). Any other is retried as above, and T3
shows those failures as one row that counts ("Retrying provider (3/64)"), then "Provider recovered", or the error
once the run has given up, with Resume in the composer. pi-durable still records each failed request in the
conversation; the model is never sent them, so they cost no context and do not move the prompt cache.

## Prompt text

All model-facing prompts and tool copy this harness authors — system prompts, user-prompt templates, XML wrappers,
tool descriptions and short tool output notes — lives in `src/prompts.ts`. Tool descriptions inherited from pi-durable's coding and
codemode tools are not duplicated there. MCP tool descriptions come from the server and are shown only in a
script's on-demand `await api(name)`.

## Attachments

Every image and file sent in a T3 thread is kept in the workspace at `/home/agent/attachments/`, and the prompt lists
the paths (`Attachments:` and one `- <path>` line each), so the agent can work with them using its normal tools. An image
also reaches the model inline when the selected model accepts images. The T3 thread shows the attachment, not the path
line, and reads it from the workspace; one the agent deletes shows as missing. Nothing removes them otherwise. Uploads
are capped at 50 MiB.

## Inline HTML

The agent can show a finished page (a chart, a diagram, a mockup) inline in its T3 thread, above its reply: T3's
`html_render`, from codemode. It takes the page inline (`html`) or as the absolute `path` of an `.html` file in the
workspace. T3's rules apply: the page uses T3's theme variables, has no viewport-height units, and local images given
as absolute paths are inlined. The page is kept in `/home/agent/attachments/` and shown in T3's
sandboxed frame. With the browser configured, `html_preview` renders a page first and returns a screenshot, its height
and its console, and published pages are measured for phones and wide windows. The codemode catalog lists
`html_render`; when to use it is in its description.

## Web tools

The harness offers `web_search`, `web_fetch`, `summarize` and the `browser_*` tools to codemode scripts. They are local
services, not cloud APIs, that you run; like every outside service, each tool is offered only when its URL is set in
`.env`, and the harness logs which are off at start:

- `web_search` calls a SearXNG JSON endpoint (`SEARXNG_URL`, e.g. `http://searxng:8080`).
- `web_fetch` calls a page-reader service (`READER_URL`, e.g. `http://reader:8000`) and returns the complete page as main-content Markdown. There is no tool-level character limit; the codemode output limit decides what reaches the model.
  The result is a string: a header line `=== <url> ===` (`=== <asked> -> <final> ===` when the page ended on another
  URL), then the page.
- `summarize` makes one model call over supplied text or a workspace file; it is not a subagent and cannot run tools.
- `browser_open`, `browser_act`, `browser_snapshot`, `browser_screenshot` and `browser_close` drive T3's preview
  browser, a Browserless Chromium the harness reaches over CDP (`BROWSERLESS_URL`, for example
  `ws://browserless:3000/chromium`; `BROWSERLESS_TOKEN` is optional). Without `BROWSERLESS_URL` there is no browser:
  the tools are not offered, and the harness logs that at start. `BROWSER_LOCAL_HOSTS` is an optional comma-separated
  allowlist for the browser only; a deployment can set `workspace` so the agent can open its own local dev server.
  `web_fetch` never uses that allowlist.
- With `BROWSERLESS_URL` set, a `web_fetch` the reader cannot answer is read once more in a temporary tab of that
  browser (on by default; `WEB_FETCH_BROWSER_FALLBACK=0` turns the fallback off): a fresh context, never the profile,
  closed when the read ends, two at a time and one per site, 30 seconds each. Every request the tab makes passes the same URL check as `web_fetch`, and so does the
  page it ends on. The answer is the page's visible text. A site that blocks it (403/429, or a Cloudflare, DataDome,
  PerimeterX, Akamai or Imperva page) is left alone for a day, then two, four, up to fourteen; timeouts and 5xx for
  ten minutes and up. The state is `t3/browser-ledger.json`, and every attempt is a line of `t3/browser-fetch.jsonl`.

Point them at services the harness can reach; this repo does not run them. The
reader accepts `POST /read` with `{"url":"..."}` and returns `markdown` and the final `url`.
`web_fetch` accepts only `http` and `https` and refuses embedded credentials and private/internal addresses. The
browser tools apply the same URL check to `browser_open` and `browser_act`'s `goto`. The check reads the URL's text and
resolves nothing: it refuses private addresses written as numbers, the deployment's own names, and any host name
without a dot (a container's name); for the browser alone, `BROWSER_LOCAL_HOSTS` names the exceptions. It does not see
a name that answers with a private address (a public one, or a container's written with its network, `name.network`),
a redirect or a link a page follows in the agent's browser, or what `browser_act`'s `evaluate` does. It is no network
boundary: where the reader or Browserless can reach what the agent should not, keep that out at the network. Backend
calls are bounded in size and time. If a service is absent or the request fails, the tool returns the backend error
instead of inventing a result: it names the service's URL and the cause under it (a DNS failure, a refused
connection, a timeout, or the HTTP status), not bare `fetch failed`. At startup the host also checks each configured
service (`SEARXNG_URL`, `READER_URL`, `BROWSERLESS_URL`) once, without blocking startup, and logs a warning with the
setting to check when it does not answer.

The browser is for interaction, not reading. `web_fetch` is the cheap, stateless path and should be the default;
use the browser when a page needs clicks, typing, JavaScript, a screenshot, or a short interactive test. A
screenshot result is an image block; call `image(shot)` in the same codemode script to attach it. `browser_act`,
`browser_snapshot`, `browser_screenshot` and `browser_close` take an optional `sessionId`, which defaults to the thread's
newest open page; waits are passed to the page without a short clamp, bounded by the tool call's own timeout.

Beyond CSS selectors, the agent can point as computer use does, attach files and keep downloads (`src/browser.ts`,
`src/browser-files.ts`); nothing needs to be set up for it:

- **Points of the view.** `browser_screenshot` with `view: true` shows only the view, one image pixel per CSS pixel, and
  gives its size. `browser_act`'s `click_at` (left, right or middle, once or twice), `move_to`, `drag` and `wheel` take
  a point of that screenshot, and `type` sends text to whatever has focus (a newline is Enter). The Browser panel sets
  the view's size, and the user can resize it: a point is refused when the view is no longer the size of the agent's
  last screenshot of it, and when it is outside the image. A view larger than every model takes an image whole (more
  than 1,568 pixels a side or about 1.2 million pixels, Anthropic's smaller tier) is drawn smaller by the browser, and
  the result gives the scale; a point is then a pixel of the smaller image, which the harness maps back to the view, so
  the model gives the point it sees. The panel's default 1280x800 is drawn as it is.
- **Attaching files.** `browser_act`'s `attach` gives workspace files to a file input (hidden or not, or its label) or
  to the file chooser a click opens. The files are read through the workspace's environment and handed to the page as
  bytes, never as paths: the browser is in another container, and the harness's disk is never read for them. At most
  20 MB a file and 25 MB in one action: each is held whole in the harness on its way, four to five times over, and
  giving it to the page takes time (20 MB took 11.5 s on a browser beside the harness), so an attach waits 15 s and a
  second more for each MB. A link is attached as the file it names.
- **Downloads.** What a page downloads during a `browser_act` call is saved in the workspace, in `downloadsDir`
  (default `~/Downloads`), and the result lists each file's path, size, type and address. The bytes come over the
  browser's DevTools connection a megabyte at a time and are written through the workspace's environment; no folder is
  shared between containers. A response that is a file (an attachment, or a type a browser does not show: archives,
  Office files, octet-stream) is taken as it arrives, from a link, a `goto`, a form or another site's frame; the page
  waits for it, as it does not in a browser. Every other download is the browser's own (a CSV or a PDF, a link with a
  `download` attribute, a `blob:` or `data:` address the page made): it is taken again, an http(s) one fetched once
  more by the browser with the page's cookies, so its server is asked twice. A name is the server's choice: only its
  last part is kept, and a name already there, or being saved by another call, gets " (2)". At most 100 MB a file, 20
  files and 200 MB a call, within the call's minute: a download that has not arrived by then (a server that stops
  sending included) is reported late and nothing of it is kept. A form's answer that the browser took as its own
  download is reported, not saved. Only during a call: what the user downloads in the Browser panel during a call is
  saved too, and between calls nothing is paused and a file the user downloads stays in the browser's container, as
  before. Not tried here: a headful Chrome, which shows a PDF instead of downloading it.

Each `browser_open` opens another T3 preview tab, up to four per thread: the thread's other pages stay open, and one
open too many is refused with the list of what is open. A page is closed only by `browser_close`, by the user, by the
bridge's sweep or with the browser. A call that fails or runs out of time leaves its page as it is, and a call on a
page that is gone says why it went and where it was. Calls on one page run in the order they were made; pages do not
wait for each other. A read (`browser_open`, `browser_act`, `browser_snapshot`) waits up to four seconds for the page
to settle (no navigation under way, no young script or data request unanswered, the same text for half a second) and
returns `notes` beside the text: still loading or changing, almost no text, an error status, a bot check, a consent
dialog (`src/browser-page.ts`). The bridge sweeps tabs with no viewer after four hours when an agent opened them (or `BROWSER_AGENT_TAB_IDLE_HOURS`), or twenty-four hours when the user did (or `BROWSER_USER_TAB_IDLE_HOURS`); a viewed tab is kept. Browserless's session timer is effectively off, and the browser closes after three days with no tabs and no fetch. Local HTML is served from the workspace (for example `python3 -m http.server`) and opened by URL like any other page.

When `BROWSERLESS_URL` is set, the bridge also offers T3's in-app Browser panel: it advertises
`serverBrowser`, implements `preview.*` and `subscribePreviewEvents`, and serves `/api/preview-stream/ws`
from the same Browserless Chromium. T3's panel opens a tab, receives JPEG frames and forwards pointer and
keyboard input, so the same browser is visible and controllable from the web or mobile client. A URL passed to
`browser_open` is opened as a T3 preview tab, visible in the Browser panel: the agent and the user operate the same pages. If the preview browser does not answer, `browser_open` fails with its
error; there is no other browser to fall back to. This is a live view, not a page reader.

The harness holds the only connection to Browserless (`src/browser-broker.ts`); the preview and the fetch fallback
share it, so Browserless can run with `CONCURRENT=1` and `QUEUED=0`: a second client is refused at once instead of
queueing. Preview tabs share the browser's own context, so their cookies, localStorage and cache are Browserless's
profile: mount a profile directory in the Browserless container (a `userDataDir` in the launch parameters of
`BROWSERLESS_URL`) to keep them across its restarts. The connection is made at the first use; after a failure,
callers are answered at once until its backoff is over. A crashed preview tab, or an agent page that would not open,
restarts the browser only if it then fails a quick check, so one slow site does not close every tab. A sweep closes
pages and contexts nobody registered (popups, a crashed caller's) after five minutes. The panel itself offers no
upload, download or file chooser to the user (the agent's `browser_act` does, above); closing the panel closes its
tab. The URL is reached from Browserless, not from the device, so no host forwarder or proxy is needed.

## MCP servers

The agent owns its MCP configuration: `/home/agent/.mcp.json` in the workspace, in Claude Code's `.mcp.json`
format, so a snippet from a server's documentation works as is. The agent adds, edits and removes servers itself. The
harness checks the file before each model request and after each round of tools, and applies the change: a new server
connects, a changed one reconnects, a removed one is closed. A broken file or entry leaves the running servers alone.
Project `.mcp.json` files are not read.

```json
{
  "mcpServers": {
    "docs": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
      "timeout": 60000,
      "description": "Search and read the product documentation"
    }
  }
}
```

`type` is required: `"http"` (or its alias `"streamable-http"`). `timeout` is per request, in milliseconds.
stdio, `sse` and `ws` entries are refused with a message saying so, as is `alwaysLoad: true`: every MCP tool is called
from codemode.
`${NAME}` (or `${NAME:-default}`) in `url` or `headers` names one of the harness's [secrets](#secrets), never an
environment variable. A server that names a missing secret is reported as needing it, and connects once the secret is
saved. Changing a secret reconnects the servers that use it.

Scripts call every MCP tool. `exposure: "hidden"` (per server, or per tool with `toolExposure`, exact names or `*`
patterns) makes a tool unreachable; `"codemode"` is the default.

The system prompt names the configured servers with their `description`, as `~/.mcp.json` had them when the prompt was
rendered (see [A fixed system prompt](#a-fixed-system-prompt)); a server that cannot be used now is marked there as
`not available now: needs a sign-in` or `not connected` when the prompt is rendered afresh (a reload, a compaction,
or a refresh for a model that takes mid-conversation system messages). Scripts find the tools with
`await api("<server>")` and `await api({ query, namespace })`. A successful connect installs the server's tools,
callable at once. A server that fails to connect, or drops later, is logged and reconnected in the background (after
5 s, 15 s, 1 min, then every 5 min); its tools appear once it is back.

Over HTTP a server that went away is not noticed until it is asked: it counts as connected from its `initialize` on.
A server that restarted no longer knows the session it gave (it answers 404, and had not run the call). The call
that finds out connects again, which lists the tools the server has now, and is made once more, as the MCP spec asks
of a client. A script sees only its result.

`mcp({ action: "status" })` answers what is live: the configuration read afresh, its problems, and each server's
connection, error and tool count, once a connection in progress has settled. A server that needs a sign-in is
`failed` with the sign-in error, never `connected`: one that lets the connection through but refuses the tool
listing for want of a token is failed the same way, with no tools registered, as distinct from a connected server
that offers no tools (`connected`, `tools: 0`). Each connected server is asked for a sign of life (a `ping`,
waited for 5 s). One that restarted is connected again, so its tools are the current ones
with no call made. One that does not answer is listed as `unreachable` with the error, and is left as it is for the
call that reaches it. The agent calls it after editing `~/.mcp.json`.

### Interactive approvals and elicitations

An MCP server can ask the person before or during a tool call with `elicitation/create` (form mode). The harness
announces `elicitation: { form: {} }`, and when a server asks for app access with a consent form the approval card can
answer (an empty consent form, a choice offering `once`/`session`/`always`, a persistence boolean, or similar), T3 shows
its **App access approval** card in the thread of the calling tool call, in the run that made it: the app name comes from
the server's `_meta` (or the server's name), and the buttons offer Cancel, Decline, Always allow this session and/or
Always allow when the form offers them, and Approve. The person's answer is returned to the server as the MCP
`elicitation/create` response, including `_meta.persist` (`session` or `always`) for persistence choices; an
`acceptForSession` answer is remembered for that thread while the harness runs and the server's configuration stays
the same, so later calls in the thread do not ask again. To keep the card across a restart, the tool call parks on it
(holding no process) and runs again after the answer.

URL elicitations and forms an approval card cannot answer (such as one requiring free text) are cancelled and logged,
as T3 Code does.

### OAuth

A server with no `Authorization` header signs in by OAuth when it answers 401, as in Claude Code. `mcp`'s status shows
it as needing a sign-in. The agent calls `mcp({ action: "login", server })` and gives the user the link.
After the user approves, the browser returns to `<CLAW_PUBLIC_URL>/host/oauth/callback`, a page that shows where the
sign-in goes (the server's address, the authorization server, and the entry's `url` and `oauth` block as written); its
Finish button signs in, and the server connects. Nothing is sent with the code before that. If the user's browser
cannot reach that URL, the page fails to load, but the address bar still holds the code: pasted back to the agent,
`mcp({ action: "complete", redirectUrl })` finishes the sign-in without that page. A sign-in made in the agent's
browser panel can be finished without you too: the agent reads that tab's address, the code included, and can press
Finish itself. Open the link in your own browser. A callback works once, and a server has one link at a time: a later
login, or a restart of the harness, ends an earlier link. When the stored sign-in can still be renewed, login renews
it and answers `signedIn` with no link.

The flow is pi-mcp's (`createMcpAuthProvider`, `startMcpSignIn`, `completeMcpSignIn`). Discovery follows the MCP
authorization spec (RFC 9728, then RFC 8414). The client registers dynamically, unless you configure one. Tokens
refresh on their own, shortly before they expire and after a 401. A server that asks for more scope
(`insufficient_scope`) needs a sign-in again, and its link asks for that scope. Tokens are kept with the secrets in
`secrets.json` and appear in tool output only as
`[<server> OAuth credential]`. `mcp({ action: "logout", server })` forgets a sign-in.

A sign-in belongs to the entry it was made for: its `url`, and the `authServerMetadataUrl` of its `oauth` block if it
has one (that document says where a sign-in is renewed). The agent can edit `~/.mcp.json`, so either can change under
a server's name at any time. The stored sign-in is then not sent to the new address and not renewed through the new
document, a sign-in in progress is not finished there, and a server that wants one asks for a sign-in of its own.
With the entry as it was, the old sign-in is used again, unless a sign-in was started under the changed entry
meanwhile: that replaces it. This protects a sign-in you have made. It does not vouch for an entry: a sign-in is made
for the entry as it was when its link was made, which the agent may have written to send the sign-in to an address of
its own. The page the browser returns to shows that entry before you finish; you do not see that page for a sign-in
finished with a pasted URL or made in the agent's browser panel.

A sign-in ends when the server no longer accepts its token and nothing renews it: it expired and the server gave no
refresh token, or you revoked it there. The call that finds out fails with what to do (`it needs a sign-in: call
tools.mcp({ action: "login", … })`), and the status says the same from then on. Calls the server had accepted before are
still answered.

Where the sign-in had no refresh token, the one that follows starts from nothing, with discovery and registration
done again. Nothing has told the harness whether the server still knows the client it registered (a refused refresh
would have), and a server that does not know it says so only to you, on its sign-in page. T3's sign-in has no
refresh token, nor has another claw harness's (its `/mcp`:
[Threads that drive each other](#threads-that-drive-each-other)).

Claude Code's `oauth` block is read:

```json
"linear": {
  "type": "http",
  "url": "https://mcp.linear.app/mcp",
  "oauth": { "clientId": "…", "clientSecret": "${LINEAR_CLIENT_SECRET}", "scopes": "read", "authServerMetadataUrl": "https://…" }
}
```

`clientSecret` is our addition (Claude Code prompts for it); write it as a secret. `callbackPort` is accepted and not
used: the redirect URI is always the host's. `authorizationParams` is ours too: extra query parameters appended to the
sign-in link (`{ "access_type": "offline", "prompt": "consent" }`), for authorization servers with parameters of their
own. On a Google authorization endpoint (`accounts.google.com`) those two are added by default, so the sign-in returns
a refresh token; a configured value overrides them. The flow's own parameters (`state`, PKCE, `redirect_uri`,
`client_id`, `scope`, `resource`, `response_type`) cannot be replaced. Register `<CLAW_PUBLIC_URL>/host/oauth/callback` with a server that needs
a pre-registered client. Many authorization servers accept plain `http` only on loopback, so with a non-loopback
`CLAW_PUBLIC_URL`, use `https` (remote access, or Tailscale Serve) or the paste fallback. With remote access on and
`CLAW_PUBLIC_URL` unset, the callback is the tailnet address once remote access serves HTTPS, read at each sign-in:
no restart is needed. A link made before keeps the address it was made with, so start that sign-in again.

## Secrets

The harness keeps named secrets in `data/harness/secrets.json` (owner-only, outside `durable.db`). The agent asks for
one with `request_secret`: T3 shows a private card in the thread (with a link to the page the value comes from, when
the agent gives one), the value you enter is saved under the name the agent chose (`GITHUB_TOKEN`), and it never
enters the chat. The card waits as a question's does (Questions, below): with no time limit, and through a restart.
A key pasted into the T3 composer (0.1.17) is detected before sending: choosing to secure it writes the value to an
owner-only file in the workspace (`/home/agent/.claw/secrets/files/<id>`) and puts that path in the message instead of
the key, so the agent reads it inside commands and never prints it. Scripts can also `list`, `set` (a value the agent
already has) and `delete` secrets with the `secrets` tool.

The agent uses a secret by writing `${NAME}` where the value goes: tool arguments, MCP config, browser form fields.
Only the names of saved secrets are replaced; any other `${...}` in a tool's arguments (a shell or compose default in
a file being written) is left as written. A shell command uses `$NAME`: the secrets it names are exported to it. The
value is substituted only inside the running tool, so the recorded call keeps the placeholder, and any value that
appears in a tool's output comes back as `${NAME}`. This keeps secrets out of the model's context and the transcript;
it is not a wall between the agent and its secrets (a transformed value is not recognised, and the agent may read a
secret on purpose). Each use is logged by name.

One place takes text that a model reads later, and there a secret's name stays a name: a scheduled task's prompt.
Resolved there, the value would be written into every thread the task starts.

## Threads that drive each other

Every agent works in a thread, and scripts drive other threads with six tools. A call acts as the thread the
conversation belongs to, so a message it sends shows in the other thread as coming from it.

- `thread_prompt` starts a child thread (`new`, optionally `fork` to give it the caller's history) or follows up on any
  thread (`mode`: auto, followUp, steer, or notify to add to its context without starting work). By default it waits
  and returns the activity's report: every message that entered the work, its tool-call count and the final answer,
  with a verdict (completed, interrupted, failed, or active when the wait ran out). With `wait: false` it returns at
  once, and the report is posted into the caller's thread when the work settles, starting its next turn if it is
  idle. A wait that runs out turns into the same delivery.
- `thread_wait` waits for several threads and returns their reports with the worst verdict.
- `thread_read` reads a thread's exchanges, the caller's own included, back past any compaction.
- `thread_search` searches every thread's messages; `thread_list` lists threads (`parent: "self"` for children).
- `thread_cancel` stops a thread and, by default, its children; nobody gets reports of the stopped work.

A child nests under its parent in T3: the parent's run shows it as a subagent card, and the child is a full thread
you can open and write to. Children nest at most 3 deep, and at most 10 children of one thread work at once.

What a child asks with `ask_user` is its parent's to answer, as in T3: you are not told of a child's question, and
the child is blocked until its card is answered. A parent that waits for the child gets the question as its wait's
answer (the wait ends at once, with an `active` report that names the request); a parent that does not wait gets a
message about it, in its running turn or as its next. It answers with T3's `t3_pending_request` when the answer
follows from the task or from what you asked for, and otherwise asks you in its own thread first, where you are told
as for any question. You can also answer the card in the child's thread yourself. A parent is told once per question:
one whose wait answered with the question gets the message too if its turn ends with the question still open. This
holds whoever wrote to the child, you included: when you write to a child and it asks, its parent is told too, and
the message is taken back if you answer before the parent has read it.

Scripts also have T3's scheduled-task tools: `schedule_task` (a prompt on an interval or at a time of day, posted
into the calling thread by default, or into a new thread per run with `bindToCurrentThread: false`; with a
`scheduledTaskId` it changes or pauses a task), `list_scheduled_tasks` and `delete_scheduled_task`. The tasks are the
ones T3's Settings → Scheduled tasks shows.

**Webhooks.** A task can run on a request instead of a clock (`schedule: { type: "webhook" }`, or "Webhook" in T3's
task form). It gets a URL, `<CLAW_PUBLIC_URL>/api/hooks/<task>/<token>`, and each request to it runs the task once,
with the request in the prompt: `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, `{{request}}`.
What comes from the request is marked as untrusted in the prompt, since anyone who has the URL can send it. A task
can check a signature (HMAC-SHA256 over the body, as GitHub and Stripe sign; an agent passes the signing secret as
`${NAME}` from the harness's secrets), filter requests (`headers.x-github-event` equals `push`), drop a sender's
retries, and fold a burst of requests into one run. T3's task page lists the last deliveries with what each did, and
rotates the URL.

The sender has to reach the harness. `CLAW_PUBLIC_URL` on the internet works as it is. A tailnet address is reachable
only from your tailnet, so GitHub cannot call it unless you put Tailscale Funnel or another public route in front
and set `CLAW_PUBLIC_URL` to it. T3 Connect's relay, which holds requests while a machine is offline, is not here: a
request sent while the harness is down is lost unless its sender retries.

T3's own thread tools are served to outside MCP clients at `<CLAW_PUBLIC_URL>/mcp`. A client signs in over OAuth as it would to T3:
it opens T3's approval page, where you choose its access and approve with a pairing code (`claw pair`) or in one click
from a signed-in browser. It then appears under Settings → Sharing & access, where it can be revoked. Every thread
here runs at full access, so a client approved below that can only read.

What such a client can count on is T3's:

- **The sign-in** is one token for 30 days, with no refresh token: after that the client signs in again, and you
  approve it again. It is stored, so a restart of the harness does not end it.
- **The sign-in page** is at the address the client reaches the harness by, so a client is given the address your
  browser reaches too (`CLAW_PUBLIC_URL`), not a container's name. A link that reaches another harness is refused
  there as naming an unknown app: a client is known by an id this harness signed.
- **A session** (MCP 2025-06-18) lives in the harness's memory, so a restart ends it: its id is answered 404, and the
  client begins a new one with `initialize`, as the MCP spec says. Another claw harness does (see
  [MCP servers](#mcp-servers)). A client that speaks MCP 2026-07-28 has no session to lose.

## The models an agent is listed

A script can list models (`models.getAvailableOfType("chat")`) and name one for a thread it starts
(`thread_prompt`'s `new.model`). The list is T3's model picker's: a model you hide there (Settings → Providers) is left
out, so the agent picks among the models you work with. Only the list changes. A hidden model that is named outright
still works, in a script and for a thread, and image and classifier models are all listed, since the picker has none.
The list is read when a script asks, not written into the prompt, so hiding a model does not touch the prompt cache.

## What fills the context

`/context` in a thread answers with a short table: how full the model's context is, and what fills it (the system
prompt by section, tool definitions, a compaction's summary, your messages, recalled memories, images, and the
agent's replies, thinking, tool calls and tool results by tool). The total is the last request's real usage; the
parts are estimated from their length and scaled to it. The harness answers it itself: nothing is sent to the model,
nothing is written to the conversation, and a restart of the harness forgets the answer.

## Undo and redo

- `/undo` takes back your last message and everything the agent did for it; `/undo 3` the last three.
- `/undo step` takes back only the agent's last step (one response with its tool calls and their results) and keeps
  your message; `/undo step 2` the last two. It stops at your message: going further is `/undo`.
- `/redo` brings back what the last undo took, one undo at a time, until something new is written to the thread.
  After that, `/redo fork` opens what the undo took as a new thread and leaves this one as it is.

Nothing of the conversation is deleted: an undo moves the thread to a copy that ends earlier, and a redo moves it
back. What changes is what the model is sent. Files in the workspace, anything done outside the conversation and
threads the agent started stay as they are. Stop a running turn first. After `/undo step` the thread waits for you:
send a message to steer it, or `/continue`.

### The thread's tree

Because nothing is deleted, a thread that was undone and written on again has several lines. `/tree` shows them all
as a tree of turns, in the thread: the line you are on as a column, the ones undos left indented under the turn they
part after. Each row has two buttons:

- **Go here** moves the thread to the end of that turn, on whichever line it is. `/redo` goes back, until something
  new is written, and the line you left stays in the tree.
- **Fork** opens that turn and what led to it as a new thread, and leaves this one as it is.

Threads forked from this one (and the one it was forked from) are in the same tree: their turns hang where they
parted, and the turn each of them is at carries its title. Going to a turn of another thread moves this thread there
and leaves that one alone.

The tree does not depend on the threads' records being right: every copy ever forked from this thread's conversation
is in it, so a message stays findable however its line was left, a deleted thread's included (its turns are there,
with no thread named on them).

A long thread shows the turns around where you are, with buttons for more. The page is shown here only: not sent to
the model, gone when the harness restarts, and its buttons work for 30 minutes after their last use (run `/tree`
again for a fresh one).

## Continue without a message

`/continue` lets the agent go on from where the conversation stands: after a Stop, after a run that failed (out of
usage, say, once the retries are spent) or after `/undo step`. Nothing is written for the model to read, where "go on"
sent as a message would stay in the context for good. The model chosen in the picker applies, so a run that failed on
one model can be continued on another. Messages queued behind a stopped run stay queued and follow it. Refused while a
turn runs and when the conversation ends with the agent's answer: there is nothing left to answer then.

T3's Resume button (in the composer after a run was stopped or ran out of usage) does the same. T3 sends "Continue
where you left off." with it; here that text is not written, not sent to the model and not shown.

## Questions

When the work is blocked on a decision only you can make, the agent asks with `ask_user`: T3 shows a card above the
composer with one to four questions, each with options (you can also type your own answer) or open, and the sidebar
says "Needs your input". The agent waits for the answer, however long it takes, and goes on with it: the call is
parked meanwhile (the run holds no process, and the card is still there, the same card, after the harness restarts).
Dismiss the card and the agent is told there was no answer: it goes on with its best judgement. Stop ends the wait
with the run. A thread nobody watches (a scheduled task's) waits the same way, so an agent is told to ask only what
it cannot find out. A thread another agent started asks that agent
([Threads that drive each other](#threads-that-drive-each-other)).

## Dictation

When `DICTATION_URL` is set, T3 can use claw as its dictation environment (Settings → Voice → Transcribe with). The
microphone recording is sent to claw's `/api/voice/transcribe`, decoded from T3's 16 kHz PCM, and forwarded as a WAV
multipart upload to the configured OpenAI-compatible transcription endpoint—for example the whisper service's
`/v1/audio/transcriptions`. `DICTATION_API_KEY`, when set, is sent as a Bearer token; `DICTATION_MODEL` is the
multipart model field (default `whisper-1`). The endpoint's JSON `text` comes back to T3's composer. Without
`DICTATION_URL` claw does not advertise itself as a dictation destination, and the log says so. When the endpoint also
serves the OpenAI-realtime transcription socket `/v1/realtime` (derived from the configured `/v1/audio/transcriptions`
URL), live dictation forwards PCM chunks in real time and shows `{ committed, tentative }` partial text; otherwise or
on failure it falls back to batch transcription on stop. Translation, local speech-model downloads and transcript
cleanup (`/api/voice/post-process`) are not implemented.

## Notifications

When a thread needs you (an approval, a question, a secret), fails or finishes while you are not looking at T3, the
harness tells your phone through [ntfy](https://ntfy.sh), a notification server you run. Set `NTFY_URL` in `.env` to
a topic's address (`https://ntfy.example.com/claw`), and `NTFY_TOKEN` when the topic needs an access token; subscribe
to the topic in ntfy's app. Without `NTFY_URL` nobody is told, and the log says so. The title is the thread's, the
text says what happened ("Agent finished: claw"; "Usage limit reached: claw" when a provider's limit ended the run),
and a tap opens the thread in T3's phone app.

You are told once per question and once per run, and only when no T3 app showed you:

- With no T3 app in front and nothing touched in the last two minutes, at once (a finished run after 5 seconds).
- Otherwise the notification waits 90 seconds, and is not sent when you turn out to be there. In a T3 window that is
  in front, that is when you open a thread or keep using the window: what you touch counts once T3 has reported it
  some 50 seconds after the event, or at once when you had not touched the window for a while. In T3's phone app it
  is the thread on the app's screen: the app shows no alert of its own, so anything else that happens is sent. And
  when you write in a thread, you have seen where it stood.
- Not at all for a question you answered, nor for a run that the thread's next question or next finished run takes
  the place of. A run that a scheduled task starts in the thread and ends `SILENT` (below) takes no place: what
  finished before it is still told.

Quiet, as in T3: threads an agent started (an approval or a secret one of them needs is told for the thread you
started; a question it asks goes to the agent that started it), side chats, archived threads, a finished run in a
thread you snoozed, threads hidden by a tag, and runs you stopped.

T3's apps can notify by themselves too, each alone and each off until you turn it on (Settings → General →
Notifications, per device). Turn "In-app notifications" on, so that a T3 window in front shows a toast for a thread
other than the one you have open, and leave "Thread notifications" off or on "Sound only": then everything else
reaches you through ntfy, and nothing reaches you twice.

A scheduled task need not tell you every time it ran. The agent that answers one is told that a reply whose last line
is the single word `SILENT` ends the run without notifying you: nothing is sent, T3 shows no toast and plays no sound,
and the thread does not turn unread. So "check the queue every hour, and tell me only when something is new" is all a
task's prompt needs to say. A question or a failure still reaches you.

What it cannot know: someone who watches a thread in a window without touching anything for 90 seconds looks like
someone who left, and is told. A notification that was sent stays on the phone until you dismiss it: ntfy's iPhone app
cannot take one back. A self-hosted ntfy reaches an iPhone at once only with `upstream-base-url` set in ntfy's own
configuration (its documentation, "iOS instant notifications"); otherwise it can take hours. Nothing is stored: a
notification that waits when the harness is shut down is sent then, if ntfy takes it within the second and a half a
shutdown has, and one that waits when the harness is killed is lost. The log names each one (`user notified`, `user
notification held`, `user notification not needed`, `a user notification was not sent`).

## Machine load

T3 warns in its sidebar when the machine its agents work on runs out of room: "claw is low on memory". Here that
machine is the workspace container, and the harness reads its limits every 5 seconds while a T3 app is open: the
memory left under the container's memory limit and the processes left under its process limit, from its cgroup
(`/sys/fs/cgroup/memory.max`, `memory.current`, `memory.stat`, `pids.max`, `pids.current`). Page cache counts as
free, as the kernel drops it before memory runs out; shared memory (`tmpfs`) does not. A container that has used up
its processes starts nothing, a shell included, so that counts as memory too: T3 has no warning of its own for it, and
its memory warning's advice fits ("Stopping the largest agent helps the rest."). The warning comes below 5% of the
processes left, and goes above 6.25%: T3's rule for disk space. For memory it comes below 10% left and goes above
12.5% (T3 shows only that level; the one below it starts at 15%). Those memory lines are claw's choice: T3 grades
memory by how long work stalls waiting for it, which this container does not report. A container without a limit is
never warned of. CPU, disk waits and disk space are not read, and no thread is named as the largest. A workspace
whose cgroup cannot be read is logged once (`host pressure: cannot read`).

## When it feels slow

The harness logs two things for it. `a slow call` names a call from T3 that took over half a second (`method`, `ms`).
`memory: recalled for a message` says how long the search for a message took (`ms`) and how many memories it gave
(`memories`); only a message that opens a context is searched for. The message is taken at once and the thread shows
as working, and the model's first request waits for the search (10 seconds at most), so that time is added to how long
the answer takes to start. A search that failed is `memory: could not be searched for a message`.
`docker compose logs harness | grep -e "a slow call" -e "for a message"` shows them.

What T3 is sent is compressed (HTTP gzip, and the socket's frames), as T3's own server does.

## Codemode limits

Each codemode script runs in its own QuickJS VM, in a worker thread of the harness process. A script may allocate at
most 256 MiB (`CLAW_CODEMODE_MEMORY_MB`); past that it fails with `out of memory` and the turn goes on, instead of
taking the harness down. A script has no time limit unless it sets one: a first line `// @options: {"timeout_ms": 60000}`
ends it after that long (pi-durable's codemode; it does not use the sandbox's 5-minute default).

### Known limitations

- No account integrations are configured by default. HTTP MCP servers can be added as above (with OAuth); stdio
  servers and MCP resources are not supported. Web search, page view and the browser are the built-in connectors.
- T3 projects do not map to containers: use "No project" threads. The project picker, file panel and search go
  through the workspace execution environment, so a project must live under the workspace's `/home/agent` (the
  harness's data directory is not visible there).
- Nested calls inside a codemode script are invisible in T3: you see the script and its result.
- The workspace can reach the app. Everything there needs a pairing credential except the web app's static files,
  the environment descriptor and pairing itself.
- A harness restart resumes a turn, but a command that was running in the workspace is cut off, not rerun; the
  agent sees it as interrupted.
- Experimental: pi-durable and the T3 bridge are pre-release and pinned to specific commits.
- `web_fetch` uses a local reader that extracts main content; JavaScript-heavy and anti-bot pages may still fail or return partial text. It returns the complete page; the codemode output limit decides how much the model sees.
- The browser keeps logins only in the profile directory you give Browserless (above); without one they end with the
  browser. Live view and human takeover are available through T3's Browser panel
  when `BROWSERLESS_URL` is set; a CAPTCHA, 2FA prompt or payment step that needs you stays blocked.
- The preview panel serves one page per tab and has no profile store. Uploads, downloads and file choosers are the
  agent's (`browser_act`), not the panel's: a file you download in the panel stays in the browser's container.

## Shape

```
T3 Code (desktop · web · mobile) ── harness container ── execution containers (workspace, devcontainers)
                                    pi-durable, bridge,      bash, files, scripts; no keys
                                    keys, MCP servers,
                                    codemode, threads, schedules
```

See [docs/design.md](docs/design.md) for the decisions and why.

## Development

To run the stack on a checkout instead of a downloaded version:
`docker compose -f compose.yaml -f dev/compose.source.yaml up -d --build`. The launcher installs the checkout at
every start of the harness, so `... restart harness` picks up a change. The launcher is `launcher/launcher.ts`: one
file with no dependencies, since it runs before anything is installed. It asks three things of every version, which
is all that ties an image to the versions it can run: `main` in `package.json`, `engines.node`, and a lockfile.

`pnpm install`, `pnpm typecheck`, `pnpm test` (needs Docker; `CLAW_TEST_MODEL=provider/modelId` adds a real-model
test). The T3 bridge, [pi-durable-t3](https://github.com/mgabor3141/pi-durable-t3), is not on npm yet: it installs
from git at a pinned commit and builds on install (it fetches T3's contracts and web app), which `package.json`
allowlists. Its pi packages are peers, so the pi versions are ours: keep every `@earendil-works` package on one
version (`test/one-copy.test.ts` checks it). To try a bridge change, point the dependency at a local checkout
(`link:../pi-durable-t3`, built with `pnpm build` there).

`dev/memory/` is a rig for the host's memory. It runs this checkout's host with a workspace over SSH on the same
machine and a model that follows a script, and reports what the process uses through a day's use in two minutes, so a
change can be compared with what was there before ([its README](dev/memory/README.md)). It needs neither Docker nor a
model key.

`claw-tailnet` (remote access) is Go, in `tailnet/`: `go test ./...` there (Go 1.27). The harness image builds and tests it;
for a local `pnpm test` it is not needed (a stand-in program covers the harness's side).

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs on `main`, `next` and pull requests: the typecheck
and the tests, then `dev/image-smoke.sh`, which builds both images, starts the stack on the checkout with a
placeholder credential, pairs, and adds a project to see its folder appear in the workspace. On a push it then pins
the pushed commit, so the launcher downloads it from GitHub and switches to it. The smoke needs a checkout with no
`data/` or `.env`, so it does not run on a server in use.

## License

MIT
