# The memory rig

Runs a checkout's host the way the image runs it, puts it through a scripted day of use, and reads its memory from
outside while that happens. A run takes about two minutes. It is for comparing a change with what was there before, on
one machine. It is not a test, and CI does not run it.

```
node dev/memory/rig.ts --label baseline --runs 3
node dev/memory/rig.ts --label trial --runs 3 --env MALLOC_ARENA_MAX=2
node dev/memory/rig.ts compare /tmp/claw-rig/results/baseline.json /tmp/claw-rig/results/trial.json
```

## What runs

- **The host** is `node src/host.ts --root … --listen … --workspace … --pubkey-dir …`, the command the launcher
  runs, in the environment a container of the image gives it: the image's own settings (the `ENV` lines of this
  checkout's `images/harness/Dockerfile`, also when `--claw` names another harness; Corepack's come along, which a
  host never reads), then what `--env` adds, as `.env` does. Nothing in `src/` knows of the rig.
- **The workspace** is this machine over SSH. The rig starts `sshd` as the current user on loopback, with the settings
  of the workspace image; the key it lets in is the one the host publishes at its start. The session's home and
  temporary directory are folders of the run, so pi-env installs its daemon there and scripts put their files there,
  not in your own. The rig checks that before it starts a host: pi-env removes other versions of its daemon where it
  installs one, which in the real home would be a live harness's. The agent's commands do run as you, in the project
  folder the rig makes. The host also reads `/home/agent/AGENTS.md`, the skills and `~/.mcp.json` when they exist, as
  it does in a workspace: run the rig where those are not somebody's live setup.
- **The model** is `model.ts`: an OpenAI-compatible endpoint, entered in the run's `pi/models.json`, so the host reaches
  it as it reaches a gateway. It does what the newest user message tells it to: a line `RIG {"steps":[…]}` lists tool
  calls and the answer. A scenario is therefore the messages a person would send.
- **The devices** are `client.ts`: T3's pairing and its `/ws` frames, compressed as for a browser. A thread somebody
  looks at is read as the web app reads it: the snapshot over HTTP, then the stream.
- **The browser**, with `--chrome /path/to/chrome`, is that Chrome listening for the DevTools protocol on loopback,
  which is all the host asks of Browserless. Without it the host has no browser and the `browser` phase is left out.

Every file of a run is under `claw-rig/` in the temporary directory (`$TMPDIR`, else `/tmp`) and is removed when the
run ends (`--keep` leaves it, with the host's log). Results are written to `claw-rig/results/<label>.json` there, and
the run says where.

## The phases

They run in this order on one host, lightest first: a phase's numbers are then its own, and the last phase shows what
a day leaves behind.

| Phase | What happens |
|---|---|
| `idle` | A fresh start, one device connected, nothing asked. |
| `chat` | 3 threads, 6 turns each, answers of 400 words that stream; each thread is open on a device. |
| `tools` | 2 threads, 8 turns each: a script with three small tool calls, a `bash` call, then an answer. |
| `children` | One thread whose script starts 6 child threads and waits for them; each child runs a command for 5 s. |
| `long` | One thread of 120 turns, each a command and an answer; then a second device opens it. |
| `browser` | 2 threads, each with a script that opens a page, takes 3 full-page screenshots of about 3 MB, holds them for 3 s and shows one to the model. Only with `--chrome`. |
| `big` | 4 threads at once, each with a script that reads a 20 MB file whole and holds it while a command runs for 6 s. |
| `rest` | 40 s with nothing asked. A thread nobody looks at is let go after 30 s, and so is the image worker. |

`--only idle,big` runs some of them; `--size 2` doubles the counts. A scenario checks that its scripts did what it
counts on (the 20 MB really were read), so a setting that breaks one fails the run instead of looking like a saving.

## The numbers

For the host process alone, and in MB where it is memory.

- **process, peak and end**: what the process has resident (`VmRSS`), read ten times a second. This is what the
  machine pays. The peak of `big` is the spike; `rest` is what a quiet host sits at after use.
- **heap, at peak and end**: the main JavaScript heap in use (`heapUsed`), the number the host's own `memory` log line
  reports. It includes what has not been collected yet. The heap is read twice a second, and "at peak" is the reading
  at which the process was largest, so the difference to the process's peak is roughly what lives outside the main
  heap: script VMs, the image worker, buffers, and what the allocator has not given back. A reading waits for the
  host's main thread, so a moment when that was busy is missed.
- **after a collection**: the heap and the process after two forced full collections. The heap figure is what the host
  really holds, and it is steady to about 1 MB between runs.
- **threads**: the most threads the process had. Each running script is one.
- **processor seconds**: the processor time the process used in the phase, all its threads together, up to the
  collection at the phase's end. A phase lasts as long as its scenario waits and the model takes, so its length does
  not show what a change costs in work; this does.

How far to trust a difference, from repeated runs of one checkout: the heap after a collection repeats within 1 MB;
the peak of `big` within about 6%; the process after a collection within about 7% before `big` and up to about 20%
from `big` on, because what goes back to the system then depends on timing; the processor seconds of a phase within
about 10%, with a phase half as much again in a run now and then. Use `--runs 3` (the table then shows the middle run
of each number) and do not read a 20 MB change in a process number, or a tenth of a second, as real by itself.

Each phase ends with the forced collections, so the next one starts from a collected heap and its peak can read lower
than a deployed host's would. `--observe` skips them, for a run that should behave as a deployed host does. `--series`
adds every reading to the result, for a chart.

## Trying a change

- **In claw**: run the rig from the checkout with the change, or name it: `--claw ../other-checkout`.
- **In the bridge**: build it in its checkout (`npx tsdown -c build/tsdown.config.mjs`) and pass
  `--bridge ../pi-durable-t3/dist/bridge.js`. The host then loads that file in place of the installed bridge
  (`use-bridge.mjs`); what it imports is still resolved from claw's install, so there is one copy of each package.
- **A setting**: `--env NAME=value` (the host's environment, as a line in `.env`), `--unset NAME` (the host without
  one of the image's own settings) and `--node-option --flag` (Node's command line), each as often as needed.

## What it needs, and what it does not cover

It needs Linux (`/proc`), `sshd` at `/usr/sbin/sshd`, `ssh` and `ssh-keygen`, five free ports from `--port` (5360) up,
and to be run as the user `agent`: the host logs in to its workspace as that user, and an `sshd` that is not root's
lets in only its own.

Chrome starts dozens of processes and threads. In a container with a process limit the rig ends a run that comes
within 40 of it, because at the limit nothing can be started there any more, a shell included. These flags keep
Chrome small enough for a limit of 256: `--chrome-flag=--no-zygote --chrome-flag=--in-process-gpu
--chrome-flag=--renderer-process-limit=1 --chrome-flag=--disable-features=IsolateOrigins,site-per-process`.

Not covered:

- MCP servers, the web tools, notifications and remote access are off, as on a host that has none of them configured.
  The harness keeps its own memory notes without a service.
- Compaction and the prompt cache. The scripted model has a window of 200,000 tokens, which no phase fills, and it
  reports no cached tokens, so the host always takes the path of a provider without a cache.
- Attachments a person sends, and T3's preview panel.
- What a host drops only later: an idle conversation leaves memory after ten minutes, and a run is shorter than that.
- `claw-tailnet` and the launcher, which run beside a deployed host and are small.

One thing is there that a deployed host does not have: the inspector (`--inspect`), asked for the heap twice a
second. Its cost is the same in every run.

## How it compares with a deployed host

Checked on 3 Dec 2026 against a day of one deployed host's `memory` lines (claw `1f26887`, with a browser and remote
access, in an image from before it set the allocator's limit). There a fresh start had 136 to 175 MB of heap in use
and 255 to 280 MB resident, a working host 480 to 660 MB, and its spikes reached 0.9 to 1.4 GB with 250 to 440 MB of
that on the main heap. The rig at `ca65f87`, without that setting too (`--unset MALLOC_MMAP_THRESHOLD_`), gives 115 to
140 MB and 240 to 311 MB for a fresh start, 350 to 600 MB while working, and a spike of 1.1 GB with 190 MB on the main
heap.
