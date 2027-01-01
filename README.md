# Cnoc

Cnoc (say "kuh-NUCK") is Slurm's idea, sized for a handful of machines: queue agent harness sessions as batch jobs and run each one on a host that has the project, the harness and the free resources for it.

It is for work that cannot run in a throwaway environment: projects with tens of gigabytes of local data, and harnesses logged in with a subscription on a particular box. A job means "launch this harness, on a host that has this checkout, with this prompt".

Cnoc does not plan work, review it or decide when it is done. A job is a prompt; the agent reports its own result.

**Status:** early. The core loop is built and tested end to end, including a real Claude Code session. See [docs/PLAN.md](docs/PLAN.md) for what is and is not built, and [docs/SPEC.md](docs/SPEC.md) for the design.

## Install a client

On each host that will run jobs. Needs [Bun](https://bun.sh), tmux and git.

```
curl -fsSL https://raw.githubusercontent.com/finbheara/cnoc/main/install.sh | bash -s -- \
  --server http://controller.example:7878 \
  --project myapp=~/github/myapp
```

Then approve the host once, from wherever you administer the server: `cnoc hosts approve NAME`.

The installer clones Cnoc to `~/.local/share/cnoc/app`, puts a `cnoc` command in `~/.local/bin`, writes `~/.config/cnoc/client.json` and starts the client as a user service: systemd on Linux, launchd on macOS.

- Repeat `--project NAME=PATH` for each checkout. `--resource gpu=1` offers a resource (default `slots=1`), and `--name` overrides the hostname.
- Running it again updates the code and restarts the client. Running sessions are not interrupted, and the existing config is kept unless you pass `--force`.
- You should not need to run it again to update. A client follows the server: see [Updates](#updates).
- The service does not read your shell profile. It gets the `PATH` the installer saw; on Linux, put any other variables in `~/.config/cnoc/client.env`.
- `--uninstall` removes the service and the code, and keeps the config and host key.

There is no installer for the server yet; see [Quick start](#quick-start).

## How it fits together

```
 submitters, dashboards ── HTTP ──►┌──────────────────────────┐
                                   │          server          │  one process, one SQLite file
 job repo (git) ── cnoc ingest ──►│  queue · ledger · policy │
                                   └────────────▲─────────────┘
                                                │ WebSocket, opened by the client
                              jobs, cancels     ▼   ▲  status, resources, results
                                   ┌────────────┴─────────────┐
                                   │    client (one per host) │
                                   └──────┬───────────▲───────┘
                              tmux session │           │ cnoc done / fail / progress
                                   ┌──────▼───────────┴───────┐
                                   │       agent harness      │
                                   └──────────────────────────┘
```

- **One server.** If it is down, nothing new starts. Clients finish what they are running and report when it is back.
- **Clients only dial out.** No inbound ports on the hosts.
- **Sessions live in tmux,** not in the client. A client restart or upgrade does not interrupt them, and you can attach to watch.

## A job

```
---
id: myapp/1234
resources: { slots: 1, claude-max: 1 }
depends: [myapp/1201]
time: 4h
---
FROM myapp
HARNESS claude --model opus
PROMPT "/goal run a lane to implement #1234"
```

The front matter is what the server schedules on. The body is what the client runs.

| Front matter | Meaning |
|---|---|
| `id` | Required, chosen by the submitter, never reused. Dependencies refer to it. |
| `resources` | Named counters the job holds while it runs. Default `{ slots: 1 }`. |
| `requires` | Extra host features, such as `linux` or `zfs`. `host/NAME` asks for one particular host. |
| `depends` | Job ids that must be `done` first. |
| `priority` | Higher is dispatched first. Default 0. A running job is never interrupted. |
| `time` | Wall-clock limit for the whole job, such as `90m` or `4h`. |
| `begin` | Do not start before this: a time with a zone (`2027-01-31T03:00:00Z`) or a delay from submission (`+2h`). |
| `labels` | Free-form; Cnoc ignores them. |

| Instruction | Meaning |
|---|---|
| `FROM project` | The project. Each host maps the name to its own checkout. |
| `HARNESS name [args]` | The harness for the prompts that follow. |
| `PROMPT "text"` | One session. Several prompts make a multi-stage job. `PROMPT <<END … END` for long text. |
| `ENV NAME=value` | Environment for every session of the job. Not for secrets. |

`RUN`, `WORKTREE` and `WORKDIR` are reserved and rejected for now. `cnoc check FILE...` validates Jobfiles with no server, for use in a repository check.

## When and where

The same things can be set when submitting, without editing the file:

```
cnoc submit nightly.job --at 03:00              # not before 03:00 local time
cnoc submit report.job --after 2h --on workbox  # in two hours, on that host only
cnoc submit hotfix.job --priority 10            # ahead of everything not yet dispatched
cnoc priority myapp/1234 10                     # move a job that is already waiting
```

Priority only reorders the queue. Nothing running is stopped to make room, so a high-priority job still waits for a free slot.

## Templates

A template is a Jobfile the server keeps, so the same job can be started again and again. `ARG` lines declare what changes between runs; `${NAME}` is filled in wherever it appears, front matter included.

```
---
id: disk-cleanup
time: 30m
---
ARG PROJECT
ARG TMP_HOURS=6
FROM ${PROJECT}
HARNESS shell
PROMPT "find /tmp -maxdepth 1 -user $USER -mmin +$((${TMP_HOURS} * 60)) -print"
```

```
cnoc template add disk-cleanup.job                               # prints its number and name
cnoc template list
cnoc template run disk-cleanup --set PROJECT=myapp --on workbox  # submits disk-cleanup/1
cnoc template run 1 --set PROJECT=myapp --at 03:00               # by number; submits disk-cleanup/2
cnoc template rm disk-cleanup.job                                # by number, name or file
```

- Each run is an ordinary job named `<template id>/<n>`. It keeps the content it was started with, whatever happens to the template later.
- An `ARG` without a default must be given with `--set`. Only declared names are filled in, so `$USER` and `${HOME}` in a prompt reach the shell untouched.
- Adding a template whose id already exists replaces its content and keeps its number.
- `cnoc t` is short for `cnoc template`. [examples/disk-cleanup.job](examples/disk-cleanup.job) is a complete one.

### Keyed runs

A run can have a key, so offering the same work twice starts it once. `--key` names the job `<template id>/<key>`; the key may contain `/`. A template can also declare its own key in front matter, filled from its arguments, so every run of it is keyed even when started by hand. `--key` overrides it.

```
---
id: lane
key: ${PROJECT}/${ISSUE}
---
ARG PROJECT
ARG ISSUE
...
```

```
cnoc template run lane --set PROJECT=myapp --set ISSUE=1234   # submits lane/myapp/1234
cnoc template run lane --set PROJECT=myapp --set ISSUE=1234   # exists     lane/myapp/1234  running  (already run with this key)
cnoc template run lane --key hotfix --set PROJECT=myapp --set ISSUE=1   # submits lane/hotfix
```

- A second run with the same key does nothing and says so, whatever state the job is in and whatever has changed in the arguments or the template since. A failed run is started again with `cnoc requeue`, not by running the template again.
- A key may not be all digits, since those are the numbers of unkeyed runs; `issue-4` and `myapp/4` are fine. A template may declare `key: ${ISSUE}`, but a run with `ISSUE=4` is then refused: write `key: issue-${ISSUE}`. A job by that id that the template did not start is refused, not taken for the run.
- A run without a key is numbered as before.

## Reporting a result

Every session gets a `cnoc` command on its `PATH`:

```
cnoc progress "tests are green"
cnoc done "opened PR #88"
cnoc fail "the schema migration needs a decision"
cnoc handoff MERGED -m "PR #88 merged"            # done, and says how the work was left
cnoc handoff BLOCKED -m "review asked for a redesign"   # failed; the message is required
```

The built-in adapters append these instructions to the prompt, worded so that a prompt naming its own closing command (`… then run cnoc handoff MERGED`) is followed instead. A session that ends without reporting is `failed` with reason `no-result`.

If the client is restarting (it does that to update itself), `done`, `fail` and `handoff` say so once on stderr and keep trying for up to 90 seconds, so finished work is not lost. `progress` is tried once, as before.

`handoff` takes `MERGED` or `BLOCKED` in any case. The status is stored as its own `handoff` field on the stage's result and in the `attempt.ended` and `job.terminal` events, so a subscriber can tell an agent that handed the work back blocked from a session that crashed without reading the text. It is unrelated to the `blocked` job state, which means waiting on a dependency.

### Token usage

When `done`, `fail` or `handoff` runs inside a Claude Code session, it reads that session's transcript (found by `CLAUDE_CODE_SESSION_ID` under `$CLAUDE_CONFIG_DIR` or `~/.claude`, subagents included) and sends the token counts with the result: input, output, cache writes and cache reads, in total and per model. No prices. `cnoc show ID` prints them, and the job API and the `attempt.ended` event carry them as `usage`. Reading is bounded to a few seconds; if the transcript cannot be found the result goes through without usage, and if it can only be read in part the usage says so in `partial`.

An agent may stop, crash or run out of time without reporting. `cnoc usage` records the usage so far without ending the stage, and the latest one is kept on the stage's result if it ends with no report (shown as `no report` by `cnoc show`). Run it from a `Stop` hook, usually in the project's `.claude/settings.json` on each host:

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "command -v cnoc >/dev/null && cnoc usage; true" }] }]
  }
}
```

`cnoc usage` reads the hook's input from stdin, prints nothing and always exits 0, so it is harmless in sessions that are not Cnoc jobs. The guard keeps the hook quiet where `cnoc` is not on `PATH`, which matters if you put it in `~/.claude/settings.json`, where it runs in every session. `cnoc usage --print` shows what it would record.

## Harness adapters

`HARNESS claude` expands to a file in the same syntax, [harness/claude.harness](harness/claude.harness):

```
REQUIRE claude
TMUX claude --dangerously-skip-permissions ${ARGS} ${TASK}
EXPECT "Claude Code v" TIMEOUT 45
STOP TYPE "/exit" Enter
```

| Instruction | Meaning |
|---|---|
| `REQUIRE bin` | The host only offers this harness if `bin` is on its `PATH`. |
| `TMUX command` | Starts the session. `${PROMPT}`, `${TASK}` (prompt plus reporting instructions), `${ARGS}`, `${JOB}`, `${ATTEMPT}`, `${STAGE}` are filled in. |
| `EXPECT "regex" [TIMEOUT n]` | Waits for the screen to match. On timeout the job fails and the reason quotes what the screen showed. |
| `TYPE "text" Key...` | Types text and key names (`Enter`, `Escape`, `C-c`). |
| `SLEEP n` | Waits. |
| `STOP ...` | A `TYPE` or `SLEEP` to run when the session is asked to end, before it is killed. |

Adding a harness is adding a file. Put your own in a directory and point `harness_dir` at it in the client config. Built in: `claude`, `codex` (not yet exercised end to end) and `shell`, which runs the prompt as a shell command.

## Quick start

Requires [Bun](https://bun.sh) and tmux. Tested on macOS and Linux (including WSL2), Bun 1.4.4 and 1.4.5, tmux 3.4 and 3.7; older versions are untried.

**Server**, on a machine the hosts can reach:

```
git clone https://github.com/finbheara/cnoc && cd cnoc && bun install
bun src/cli.ts server --host 0.0.0.0
```

Put TLS in front of it, or keep it on a private network; the server speaks plain HTTP and a signature does not hide the body. Set `trustDir` in the server config to a checkout of the config repository (or to its `trust/keys` directory) so admin and submitter keys load. Keys may be `ml-dsa-65`, `ml-dsa-87`, Ed25519, ECDSA P-384 or ECDSA P-521. New keys are `ml-dsa-65`. Ed25519 still verifies, and is deprecated for new signatures after 2027-12-31: re-key admins and hosts before 2028. P-384 and P-521 stay acceptable through 2028; new signatures with them are disallowed from 2033. `SIGHUP` re-reads the trust directory. Keeping the server running is up to you for now.

### Updates

Update the server and the clients follow. On the server: `git pull`, then restart it. Its version is the commit it runs, and a client on any other commit takes no work, fetches that exact commit from its own clone's `origin`, checks it out, installs dependencies and exits for its service manager to start the new code. Running sessions live in tmux and carry on; the restarted client picks them up.

- The server must run a commit that is pushed to the repository the clients cloned. A server with uncommitted changes reports `COMMIT-dirty`, which no client can reach.
- A client that cannot update (commit not pushed, network down, local changes in its clone) logs one line saying why and tries again after 1, 2, 4… minutes, at most every 30 minutes. A new server version is tried at once.
- `cnoc hosts` shows the server's version and each host's, and for a host that has not caught up, what it last said about its update. `cnoc version` prints both versions.
- Every new version is taken at once, however many deploys an hour. Only going back to a version a host already ran within the hour is limited, to 5 an hour, so a server whose version changes back and forth cannot make hosts thrash; the host says how long it is holding.
- A server or client whose version is the fallback (git could not say which commit it runs) or ends in `-dirty` logs a `WARNING` line at start. Either one strands the other hosts.
- `--ref` only chooses what the installer checks out first. From the first connection on, the client runs whatever commit the server runs.
- **Hosts installed before this.** Their old code updates with `git pull` of the branch they were installed from. On `main` that reaches the new code without help. A host installed with `--ref` on another branch, or whose pull fails, restarts every few seconds without catching up: run the installer on it once.
- Not a git checkout? Set `"update"` in the client config to a shell command; it runs with `CNOC_TARGET_VERSION` set. `CNOC_VERSION` overrides the version of either side.

**Each host:** run the [installer](#install-a-client). The client generates a key on first start and waits to be approved. The config it writes looks like [examples/client.json](examples/client.json).

**Anywhere you administer from**, the `cnoc` command signs each request with its key. `cnoc keygen --role admin --id NAME` writes an `ml-dsa-65` private key (mode 0600) and prints the public key to commit as `trust/keys/admin/NAME.pub` in the config repository. `--alg` may also be `ml-dsa-87`, `ed25519`, `ecdsa-p384` or `ecdsa-p521`; `ed25519` prints a deprecation warning. An Ed25519 key already in use keeps working. `~/.config/cnoc/cli.json` is `{ "url", "key", "key_id" }`. `CNOC_URL`, `CNOC_KEY` and `CNOC_KEY_ID` override the file.

To move a running server from tokens to keys without a gap, add `key` and `key_id` to each `cli.json` and leave `token` there. The command sends both: a server not yet upgraded takes the token, and an upgraded one takes the signature and ignores the token. Once the server is upgraded, delete `token`. The server itself never accepts a token.

Without the installer, `cnoc` is `bun /path/to/cnoc/src/cli.ts`.

`cnoc verify JOB` checks each finished attempt's signature with the host public key the server stored. `cnoc verify JOB --pubkey KEY` checks it against a key you have instead: `KEY` is a path to a PEM or base64 SPKI file, or that key text. Without `--pubkey` the server's copy of the key is used.

```
cnoc keygen --role admin --id NAME
export CNOC_URL=http://controller.example:7878 CNOC_KEY=~/.config/cnoc/NAME.key CNOC_KEY_ID=NAME
cnoc hosts
cnoc hosts approve workbox
```

**Submit and watch:**

```
cnoc submit examples/implement-and-review.job
cnoc queue
cnoc show myapp/1234
cnoc events --follow
cnoc attach 7          # on the host: read-only view of attempt 7's session
```

## Resources

A resource is a name and a count. A host offers some (`"resources": { "slots": 3, "gpu": 1 }`), a job asks for some, and the server never hands a host more than it offers. A host that does not list a name has none of it, which makes counted names work as licences.

A **pool** is a counter shared by the whole fleet, set in the server config (`"pools": { "claude-max": 3 }`). A job that asks for a pool's name draws from the pool wherever it runs. Use it for a subscription shared across hosts.

Placement is pluggable: order the queue, filter hosts, score the survivors. The default is priority then age, the least-loaded eligible host, and a hold-back so a large job that has waited ten minutes is not starved by small ones. See [examples/policy.ts](examples/policy.ts).

## Job states

`blocked` → `queued` → `assigned` → `running` → `done` | `failed` | `cancelled`

`blocked` means a dependency is not `done` yet. Nothing is ever pre-empted: once a job is running it finishes, fails, hits its time limit or is cancelled.

## The changelog

Every state change is one numbered event. Read it three ways:

- `GET /v1/events?after=SEQ&wait=30` — a page, or a long-poll.
- `GET /v1/events/stream?after=SEQ` — server-sent events, resumable.
- `POST /v1/subscriptions { "url", "types" }` — a webhook, delivered in order, at least once, signed with `X-Cnoc-Signature`.

`GET /v1/state` returns a full snapshot with the `as_of` sequence to tail from. A planner is a subscriber to `job.terminal` that submits more jobs.

## Jobs from git

`cnoc ingest DIR --interval 60` pulls a checkout and submits every `*.job` under `DIR/jobs` as one batch. Submitting the same file again does nothing, and a changed file is refused, so merged job files are immutable. Whoever can merge to that repository can run prompts on your hosts; protect the branch accordingly.

## Jobs from a backlog

Cnoc does not know what a backlog is. `cnoc feed` runs a command you give it, and that command prints the backlog as one template run per line:

```
{"template":"lane","key":"myapp-1234","set":{"PROJECT":"myapp","ISSUE":"1234"}}
```

A typical path from an issue to a job:

1. Someone puts a label such as `ready-for-agent` on an issue.
2. A source script lists the labelled issues, oldest first. [examples/feed-github-issues.sh](examples/feed-github-issues.sh) does it with `gh issue list`. It fails, rather than printing nothing, if the label does not exist, and fails rather than cutting the list short if more issues match than its limit.
3. `cnoc feed` submits each line as a keyed run of the template: the job is named `<template>/<key>`, here `lane/myapp-1234`.
4. The next pass offers the same issue again. Its key exists, so nothing happens. Only issues not seen before become jobs.

```
cnoc feed --every 5m -- examples/feed-github-issues.sh example-org/myapp ready-for-agent lane
cnoc feed --dry-run -- examples/feed-github-issues.sh example-org/myapp ready-for-agent lane
```

- `template` is required. `key` may be left out when the template declares its own key; a line with neither is rejected, so a pass can never create a fresh job each time. `set`, `priority`, `on` and `begin` are as for `cnoc template run`, and a field set to `null` counts as left out.
- A key may not be all digits, because `<template>/<n>` is the name of an unkeyed, numbered run. That is why the example keys an issue as `myapp-1234`, not `1234`.
- Without `--every` it makes one pass and exits, non-zero if the command failed or any line was rejected, which suits cron or a systemd timer. With `--every` it repeats, one pass at a time, and logs failures and carries on.
- `--max N` (default 10) caps the new jobs a pass may create, so a source that suddenly lists a thousand items starts ten. Lines past the cap are not sent; while the source keeps listing them they are offered again on the next pass, and the first new ones in its order are created. A source that lists oldest first, as the example does, therefore works through the whole backlog; one that lists newest first can keep old items waiting while new ones arrive.
- The command runs without a shell (use `sh -c '...'` if you need one), in its own process group. It has two minutes, 10,000 lines and 16 MiB of output. If it fails, times out or prints more, nothing from that pass is submitted, even lines it printed. On a timeout the process group gets SIGTERM, then SIGKILL; a descendant that started a session of its own is outside the group and is not stopped, but the feeder stops waiting for it. Anything still running in the group after the command exits is stopped too. A bad line is reported with its line number and the other lines still go.
- The command does not get `CNOC_KEY`, `CNOC_KEY_ID` or `CNOC_SOCK`; it has no access to the server. The feeder logs the command and its arguments when it starts, so do not pass secrets as arguments; give them to the command through its own environment or config.
- It prints a line per job it creates and one summary per pass, and nothing for items that already exist.
- Each request has 30 seconds. One that is cut off is logged with its template and key as possibly created. SIGTERM or SIGINT stops the command or the request in flight and ends the feeder after that pass; a second one exits at once.
- Exit status 78 means carrying on cannot help: the server does not do keyed runs (it says so in `/v1/health`, which the feeder asks on every pass before submitting anything), or it refuses the credentials. Tell the service manager not to restart on it.
- The feeder keeps no state. Removing the label stops an issue being offered but does not cancel its job. A job that failed stays failed: listing it again does nothing, and it runs again only when someone runs `cnoc requeue`.

As a systemd user service:

```
[Service]
ExecStart=%h/.local/bin/cnoc feed --every 5m -- %h/feeds/myapp-issues.sh
Restart=on-failure
RestartPreventExitStatus=78
```

## Development

```
bun install          # also points git at the hooks in .git-hooks/
bun am-i-done        # the one definition of done
```

`bun am-i-done` installs, then runs every check: the Bun version, typecheck, lint, the project rules, the example Jobfiles, shellcheck, then the whole test suite. It needs tmux and shellcheck on `PATH`. The gate is the [am-i-done](https://github.com/theshadow27/am-i-done) package, configured in `done.toml`; this repository's own stages are in `scripts/stages/` and its rules in `scripts/rules/`.

- `--pre-commit` runs the static checks and `--pre-push` adds the tests; the git hooks call these.
- CI runs `bun am-i-done` (the `ci` mode, since `CI` is set) on Linux and macOS for every pull request, and both must pass to merge.
- `--only NAME` and `--from NAME` narrow a run while you iterate; `--list` shows the plan.
- `bun doing-it-wrong --list` shows the project rules. Each one prints how to fix what it finds; [scripts/rules/README.md](scripts/rules/README.md) explains how to write or suppress one.
- Inside an agent session the output goes to `.am-i-done/run-*.log`, and only that path is printed on failure.
