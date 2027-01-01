# Cnoc specification, draft 2

This replaces the first requirements draft (working name "Swarm"). It describes the design as built in this repository, and marks what is specified but not built. [PLAN.md](PLAN.md) tracks the gap.

## 1. Scope

Cnoc runs agent harness sessions as batch jobs across a small fleet of persistent hosts.

**In scope**

- Jobs with dependency edges between job ids.
- A realtime view of what is queued and what is running.
- Generic counted resources per host and per fleet, so the right jobs land on the right hosts.
- A numbered changelog of every state change, readable by polling, stream or webhook.
- Starting any harness that runs in a terminal, through an adapter file.

**Out of scope**

- A backlog, or any assumption about GitHub or an issue tracker. A job is self-contained. `cnoc feed` (§14) reads a backlog only through a command the operator supplies.
- Planning. Each project plans its own work. A planning run is just another job, and a planner can subscribe to the changelog.
- A definition of done, review, CI or merge policy. The agent reports its own result.
- Pre-emption. A job that has started is never evicted by the scheduler.
- Running while offline. If the server cannot be reached, nothing new starts.

**Why persistent hosts.** The projects this is for carry tens of gigabytes of local data, and their harnesses are logged in with a subscription on a particular machine. Neither survives an ephemeral environment. The unit of placement is "this harness, on a box that has this checkout".

## 2. Parts

| Part | Role |
|---|---|
| **server** | One process holding the queue, the resource ledger, the placement policy and the changelog in one SQLite file. |
| **client** | One per host. Dials out to the server, reports what the host offers, runs what it is handed. |
| **harness** | The agent CLI, running in a tmux session the client created. |
| **adapter** | A file that says how to start, wait for and stop one kind of harness. |
| **Jobfile** | The text of a job: front matter for the scheduler, instructions for the client. |

```
 harness  ◄── spawns ───  client  ─── connects (WebSocket) ──►  server  ◄── pulls ──  job repo
 harness  ─── reports ──► client  ◄── jobs, cancels ─────────   server
                          client  ─── status, results ──────►   server
```

- There is one server. If it is down, nothing new starts. This is accepted.
- A client only ever dials out. Hosts need no inbound ports.
- A session belongs to tmux, not to the client process, so it outlives a client restart or upgrade.

## 3. Jobfile

A Jobfile is YAML front matter followed by one instruction per line, in the Dockerfile tradition. The grammar is deliberately small so a repository check can validate it and restrict it.

### 3.1 Front matter

| Key | Required | Meaning |
|---|---|---|
| `id` | yes | Chosen by the submitter. Unique for the life of the server. Matches `[A-Za-z0-9._-]+(/[A-Za-z0-9._#-]+)*`. |
| `priority` | no | Integer, higher is dispatched first. Default 0. It orders the queue and never interrupts a running job. |
| `resources` | no | Map of name to count. Default `{ slots: 1 }`. |
| `requires` | no | Host features needed beyond the implied ones. `host/<name>` names one host. |
| `depends` | no | Job ids that must be `done` first. |
| `time` | no | Wall-clock limit for the whole job (`90s`, `30m`, `4h`, `1d2h`). |
| `begin` | no | The job may not start before this. A time with a zone (`2027-01-31T03:00:00Z`), or `+duration` counted from submission. A time without a zone is an error. |
| `labels` | no | Free-form map. Ignored by Cnoc. |
| `key` | no | Templates only (3.5): names each run `<id>/<key>`, so a run with the same key is started once. An error in a plain Jobfile. |

An unknown key is an error.

### 3.2 Instructions

| Instruction | Meaning |
|---|---|
| `FROM project` | Required, once. The host resolves the name to a local checkout. |
| `HARNESS name [args]` | Sets the harness for the prompts that follow. |
| `PROMPT text` | One session, called a stage. Quoted string, bare text, or a heredoc. |
| `ENV NAME=value` | Environment for every stage. |

- Stages run in order. A stage that reports `failed`, or ends without reporting, ends the job.
- `#` starts a comment line. A trailing `\` continues a line.
- `RUN`, `WORKTREE` and `WORKDIR` are reserved and rejected.

A job implies the features `project/<FROM>` and `harness/<name>` for each stage. A host is eligible only if it reports all of them. The server adds `host/<name>` to every host's features itself and drops any `host/` feature a client reports, so a host cannot answer for another.

### 3.3 Identity and immutability

- The submitter picks the id, so a dependency can name a job before it is submitted.
- Submitting an id that exists with the same text is a no-op. Submitting it with different text is refused.
- A batch is atomic. Jobs in one batch may depend on each other; unknown dependencies and cycles reject the whole batch.

### 3.4 Overrides

A submitter may set three scheduling fields without editing the Jobfile: `on` (a host name, added as `host/<name>` to `requires`), `priority` and `begin`. They apply to every job in the call, are recorded in the `job.submitted` event, and are ignored for a job that already exists. An unknown host is refused.

A job's priority can be changed while it is `blocked` or `queued`. Once a host has been given the job it cannot.

### 3.5 Templates

A template is a Jobfile stored on the server so it can be started repeatedly.

- `ARG NAME` or `ARG NAME=default` declares an argument; names are capitals, digits and underscores. `ARG` is an error in a plain job.
- Starting a template replaces `${NAME}` for every declared argument throughout the text, front matter included, and removes the `ARG` lines. Undeclared names are left alone. An argument with no default must be supplied; an unknown argument is an error.
- The template's `id` is its name and may not contain an argument. Each run is submitted as the job `<name>/<n>`. The counter belongs to the name and survives removal of the template, so job ids are never reused, and it skips any id that already exists.
- A run may have a key. It comes from the run request, or else from the template's `key:` front matter line, which is filled from the arguments like the rest of the text (`key: ${PROJECT}-${ISSUE}`). A keyed run is the job `<name>/<key>`. The key may contain `/` and must match `[A-Za-z0-9._#-]+(/[A-Za-z0-9._#-]+)*`, and the whole id must be a valid id. A segment may not be `.` or `..`, and the key may not be all digits: those ids are the numbered runs, so a keyed run and a numbered one never share an id. The line is read as the template writes it, before arguments are filled in: a bare value is taken literally, not as a YAML number (`0x7` stays `0x7`), up to a ` #` comment as YAML would; a quoted value is read as a YAML string. A `#` or a quote in an argument's value is part of the key, and is refused as not a valid id segment. A key given with the run replaces the declared one entirely; the declared one is not read. `key` is an error in a plain Jobfile, and the `key:` line is removed from the job a run creates.
- A keyed run whose job already exists is a no-op, in any state of that job and whatever the arguments or the template now say: no job, no event, no count. To make that hold for a declared key, only the `key:` line is filled (from the arguments given and the defaults) to find the job; the rest of the template is filled only for a new run. A failed or cancelled run is run again with requeue. This makes a run safe to offer repeatedly, like a submission (3.3).
- A job by that id that the template did not start (a plain submission, or a run of another template whose name makes the same id) is not taken for the run: the request is refused with 409.
- A run is an ordinary job: its text is the filled-in template and does not change if the template does. It carries the label `template: <name>`.
- Adding a template whose name exists replaces its text and keeps its number. A template is found by number, by name, or by the path of the file it was added from.
- A template is validated when added, with `1` standing in for arguments that have no default. Its key is checked too, with `x` standing in instead, so `key: ${ISSUE}` is accepted; an error in it quotes the `key:` line as written. A run whose value makes such a key all digits is refused, with the advice to prefix the key in the template.

## 4. Adapters

An adapter is a file named `<harness>.harness` in the same syntax.

| Instruction | Meaning |
|---|---|
| `REQUIRE bin...` | The host offers the harness only if each binary is on its `PATH`. |
| `TMUX command` | Required, first. Starts the session in the project directory. |
| `EXPECT "regex" [TIMEOUT n]` | Waits for the visible screen to match. Default 60 seconds. |
| `TYPE "text" Key...` | Sends text and named keys. Multi-line or long text is pasted. |
| `SLEEP n` | Waits `n` seconds. |
| `STOP TYPE…` / `STOP SLEEP…` | Steps run when the session is asked to end. |

Variables: `${PROMPT}`, `${REPORT}` (the reporting instructions), `${TASK}` (both), `${ARGS}`, `${JOB}`, `${ATTEMPT}`, `${STAGE}`. Inside `TMUX`, the three free-text variables are shell-quoted. Any other `${NAME}` is left for the shell.

A stage ends when the harness reports a result, the process exits, the job's time limit passes, or a cancel arrives. The client then runs the `STOP` steps, waits up to five seconds for the process to exit, saves the scrollback to a log file and removes the session.

A failed `EXPECT` fails the job with a reason that quotes the last lines of the screen. That is how a login prompt or a "trust this folder" prompt becomes a readable failure, not a silent hang.

Sessions run under `/bin/sh` on a dedicated tmux socket named `cnoc`, with the client's environment plus the job's `ENV`.

## 5. Result contract

Each session has on its `PATH`:

```
cnoc progress "note"                # a changelog event; best effort
cnoc done "summary"                 # the stage succeeded
cnoc fail "reason"                  # the stage failed
cnoc handoff MERGED [-m "note"]     # succeeded, and says how the work was left
cnoc handoff BLOCKED -m "reason"    # failed, the same way; the message is required
cnoc usage                          # record token usage so far; does not end the stage
```

- The first `done`, `fail` or `handoff` for a stage wins; later ones are ignored.
- **A client that is not answering.** The client restarts itself to update (§6.1), which takes some seconds. `done`, `fail` and `handoff` retry a request that did not reach it (no socket file, connection refused, or the connection dropped before any answer) every 1.5 seconds for up to 90 seconds, and say once on stderr that they are waiting. An HTTP answer of any status is final, and so is a timeout once the request is out. The restarted client serves the same socket path and re-adopts the attempt with the same token, so the retry lands; a second copy of a result that did land is answered "already reported". `progress` and `usage` are tried once: a note is disposable, and a session may call them often. `CNOC_REPORT_WAIT_MS` lowers these limits (0: no retry).
- A stage that ends with no report is `failed` with reason `no-result`.
- A project may call these from a stop hook so a result is reported even when the agent forgets.
- The instructions appended to a prompt (`${REPORT}`) tell the agent to use the closing command its prompt names, and `done` or `fail` only if it names none.

**Handoff.** The status is read in any case and stored upper case in the stage result's `handoff` field. The set is fixed in the code (`MERGED` → `done`, `BLOCKED` → `failed`); anything else is refused with the list. It is not the `blocked` job state.

**Usage.** `done`, `fail` and `handoff` attach the calling session's token usage to the result when they can read it. A collector per harness finds the session; only Claude Code has one. It takes the session id from `CLAUDE_CODE_SESSION_ID`, reads `<config>/projects/*/<id>.jsonl` (config is `$CLAUDE_CONFIG_DIR` or `~/.claude`) and every `*.jsonl` under `<id>/subagents/`, as a stream with a time limit. Claude Code writes a line per content block and repeats the response's usage on each under one `message.id`, with a smaller `output_tokens` on early blocks and not always in order; each id is counted once, at the largest value of each count, across all of the session's files. Lines that are not `assistant` entries with usage, and entries whose counts are all zero, are ignored.

```
usage: { harness, session, responses, at,
         tokens:   { input, output, cache_creation, cache_read },
         by_model: { <model>: { input, output, cache_creation, cache_read } },
         partial?: "why the numbers are a lower bound" }
```

- No session, no transcript, a main transcript that is not a regular readable file means no `usage`; the result is never refused for it. A time limit, an unreadable subagent file or an unparseable line that carried usage gives `partial`. Symbolic links under `subagents/` are not followed, and the search goes four levels deep.
- The read checks its time limit between chunks, and the whole collection is raced against the limit plus half a second, so a read that never returns (a FIFO, a hung mount) gives no usage and the report still goes out. Each call to the client's socket has a 10-second timeout.
- `cnoc usage` is for a Claude Code `Stop` hook: it takes `session_id` and `transcript_path` from the hook's JSON on stdin when present, is silent and always exits 0. The client keeps the latest snapshot per stage.
- Every session command sends the stage it was started under (`CNOC_STAGE`); the client refuses a report, and drops a snapshot, from a stage that is over.
- When a report carries usage and a snapshot exists too, the stage keeps the report's if the snapshot is of another session. Otherwise a partial reading is a lower bound: a complete one is kept only if it counted at least as many responses, else the one that counted more; on a tie, the report's.
- A stage that ends with no report (no result, time limit, cancel, launch failure) but has a snapshot gets the result `{ status: "failed", summary: <reason>, reported: false, usage }`. **An entry with `reported: false` is not a report:** it exists only to carry the usage, its `status` is always `failed` whatever the attempt's outcome (a cancelled attempt included), and a consumer must check `reported` before reading `status` or `summary` as the agent's word. `cnoc show` prints it as `no report`.
- The client checks usage from the socket before passing it on: counts, `responses` and `at` must be non-negative integers, names at most 200 characters, at most 32 models (the reader counts any beyond 31 together as `(other)`); what does not conform is dropped.
- A session never inherits a harness session variable (`CLAUDE_CODE_SESSION_ID`) from the client or from the tmux server's global environment: it is set empty. A job's `ENV` may set one.
- The commands talk to the client over a local socket using a per-attempt token. A job holds no server credential.
- The same socket forwards server API calls, so a job can submit follow-up jobs. They are recorded as submitted by the host.

## 6. States

```
blocked ──► queued ──► assigned ──► running ──► done | failed | cancelled
   ▲                       │
   └── requeue             └── given back (host declined or went away before starting) ──► queued
```

| State | Meaning |
|---|---|
| `blocked` | A dependency is not `done`. If one has failed or been cancelled, the reason names it. |
| `queued` | Ready. `pending_reason` says why it is not placed: `resources`, `no-eligible-host`, `held-back`, or `scheduled` when its `begin` time has not come. |
| `assigned` | Handed to a host that has not yet started it. |
| `running` | The host has started the first session. |
| `done`, `failed`, `cancelled` | Terminal. `failed` carries a reason. |

- Blocked is a scheduling rule only. A job cannot become blocked after it starts.
- `failed` or `cancelled` jobs can be requeued. That opens a new attempt on the same id and re-evaluates dependents when it finishes.
- A time limit ends a job as `failed` with reason `timeout`.

## 7. Resources and placement

- A **resource** is a name and a count. A host declares its capacity in its client config. The server keeps the ledger of what open attempts hold.
- A host that does not declare a name has zero of it.
- A **pool** is a fleet-wide counter in the server config. A job resource with a pool's name draws from the pool, not from the host.
- Every status message carries the host's reserved counts and measured load (CPU count, one-minute load, memory).
- A client declines an assignment it cannot honour: missing project, missing adapter, counts exceeded, or load above its configured ceiling. The server keeps that job off that host for a backoff period.

Placement is three pluggable functions, after the Kubernetes scheduler:

1. `order(queue)` — default: priority, then age.
2. `filter(job, host)` — default: skip a host that recently declined the job.
3. `score(job, host)` — default: most free capacity, least load.

**Begin times.** A job whose `begin` is in the future is not offered to the policy at all. From its begin time on, it is aged from that time, not from submission.

**Starvation.** A job that has waited longer than `starveAfterS` for resources holds back later jobs that want the same resource names on hosts that could run it. A job no host could ever fit holds nothing back.

## 8. Client and server protocol

One WebSocket per host, JSON messages, opened by the client at `/v1/client`.

| Direction | Message | Meaning |
|---|---|---|
| server → client | `challenge` | A nonce, the server's version and protocol number. |
| client → server | `hello` | Host name, public key, signature over the nonce, its version. On another version, an `update` note saying what it is doing about it. |
| server → client | `pending` | The key is not approved yet. The connection closes. |
| server → client | `welcome` | Accepted. Carries the heartbeat interval. |
| client → server | `sync` | The full view: capacity, features, running attempts, finished-but-unacknowledged attempts. |
| client → server | `status` | Heartbeat: measured load, reserved counts, running attempts. |
| server → client | `assign` | An attempt and its job. |
| client → server | `decline` | The host will not run it, with a reason. |
| client → server | `started` | The first session exists. |
| client → server | `progress` | A note from the harness. |
| client → server | `ended` | Outcome, reason, per-stage results (each with its optional `handoff` and `usage`, §5), and the host's signature over the run record (§8.3). |
| server → client | `ack` | The `ended` was recorded. |
| server → client | `cancel` | Stop this attempt. |

### 8.1 Versions and updates

- **The version is the code.** A process running from a git checkout reports the commit it was started from, resolved once at start (`src/version.ts`). Tracked files that differ from it add `-dirty`; untracked files do not count. Without a checkout, or when git fails, it reports the constant `VERSION` in `src/protocol.ts`. `CNOC_VERSION` overrides all of this. The git calls are read-only, name the directory safe for that call (so a service user can read another user's clone), and have a time limit. The session-side commands (`cnoc done` and the like) never resolve it.
- A server or client whose version is the fallback or ends in `-dirty` logs a `WARNING` line at start saying why, because either strands every other host.
- The `challenge` states the server's version. A client on a different version still sends a signed `hello` carrying its version and an `update` note; the server enrolls an unknown key as usual and closes. No work is sent. For an approved key only, it records the version (if it is a commit or a plain version string, else `(invalid)`) and the note with control characters removed and its length bounded, for `cnoc hosts`; the CLI strips control characters again. The record goes when the host connects on the right version, when its key is not approved, or when the server restarts.
- The client then brings its own checkout to exactly that commit: `git fetch origin`, and if that does not bring it, `git fetch origin COMMIT`; `git checkout --detach COMMIT`; `bun install --frozen-lockfile`. It exits with status 75 so its service manager starts the new code. If a step after the checkout fails, it checks the previous commit (or branch) out again and reinstalls its dependencies, so a host is never left on new code with old dependencies. It refuses a version that is not a full commit name (a `-dirty` server, a non-checkout fallback) a commit name of the other hash kind, and a clone with uncommitted changes (the log line says how to discard them, for a checkout an interrupted update left behind).
- The config's `update` field, if set, replaces that procedure with a shell command run with `CNOC_TARGET_VERSION` set. If the client runs from a git checkout, the result is checked: a command that succeeds but leaves the checkout short of the target counts as a failure. The command an older installer wrote there, or the example config showed (`git pull` of a branch), is recognised by one pattern, `LEGACY_UPDATE`, that the client and `install.sh` share; the client ignores it and the installer removes it.
- **Backoff.** Each try for one target is recorded in the state directory (`update.json`), so it survives the exit. After a try that failed, or did not end in a restart, the next waits 1 minute, doubling to at most 30. A client exits only when that can help: its checkout moved, or the code was already in place and it has not yet restarted for this target. Meanwhile it asks the server at most every 5 minutes whether the version changed; a new target is tried at once. A target the client has not run within the last hour is always tried, however many deploys there were. Going back to a version it ran within the hour (the record lists the version each restart left) is a return, and at most 5 returns in an hour end in a restart, so a server whose version flaps cannot make a host thrash. A return over the limit waits until the oldest return is an hour old, and the log line and the note to the server give that wait. A wait is capped at 30 minutes, or an hour for that hold, even if the clock jumps back. A record written by the version before returns were counted has no versions in it: its restarts count for nothing, and a hold it made for its own limit (which counted every restart) is dropped. The record keeps that version's fields, so a client downgraded to it can still read it; its `restarts`, which that version counts against its own limit, gets only returns, so a downgraded client is not held by new deploys. A hold says it is holding, and a note claims a restart only when one happened. If the disk refuses the record, it is kept in memory and the failure logged once. Agreement clears the record, except the restart history.
- Running sessions are unaffected and are re-adopted on restart.
- **Trust.** The server chooses which commit of the client clone's own `origin` the client runs, and nothing more: the commit is validated as a hex object name and passed to git as an argument, never through a shell, and the remote is the one the clone already has. A compromised server can roll a host to any commit of that repository, old ones included.

### 8.2 Reconciliation

State is reconciled, not assumed. Both sides can restart at any time.

**When a host connects and sends `sync`:**

| Server believes | Host says | Result |
|---|---|---|
| attempt is assigned or running | running | Kept, marked running. |
| attempt is assigned | not mentioned | Given back; the job is queued again. |
| attempt is running | not mentioned | Failed with reason `lost-by-host`. |
| attempt was given back, job still queued | running | Adopted: the job is running on that host after all. |
| attempt ended, was abandoned, or the job moved on | running | The host is told to cancel it. |
| anything | finished, awaiting ack | The `ended` message follows and is recorded if the attempt is still open. |

**When a host disconnects:** attempts it never started go back to the queue. Attempts it started stay with it, for as long as it takes.

**When the server restarts:** every assigned-but-not-started attempt is given back.

**When a client restarts:** it reads its saved attempts. A session that still exists is watched again. A session that is gone ends the attempt as `failed`. An attempt caught mid-launch is failed.

**A finished attempt** stays in the client's outbox on disk until the server acknowledges it.

**The server never declares running work lost because of time.** A host that is unreachable keeps its jobs. A person can `abandon` a job on an offline host, accepting that the session may still be alive; if the host returns, it is told to stop.

### 8.3 Identity

- A client generates a key on first start (`host.key`, PKCS8 PEM, mode 0600). The default is `ml-dsa-65`; `cnoc client --alg` may choose `ml-dsa-87`, `ed25519`, `ecdsa-p384` or `ecdsa-p521`. An existing `host.key` is left as it is, including an Ed25519 key. Its fingerprint is shown in `cnoc hosts`. The same key signs the WebSocket hello, the host's HTTP calls and the run record below. The algorithm is read from the key: its type, and for an EC key the curve, which must be exactly `secp384r1` or `secp521r1`. P-256, secp256k1, and any other kind are refused at enrollment.
- An unknown key is recorded as `pending` until an admin approves it, unless the server runs with open enrollment.
- A host name is bound to the first key that claimed it.
- One state directory serves one client process. A second connection under the same identity replaces the first, and the replaced client backs off.
- There is no API token. `welcome` carries the heartbeat interval only. A job talks to the server through the client's local socket; the client signs the forwarded call with the host key. The attempt token on that socket is checked by the client and is not a server credential.
- When an attempt finishes, the host signs a run record and sends it on `ended`. The bytes are one JSON object with `v` 1: attempt, job, host, outcome, reason, the host's start and end times, the sha256 of the stage results and of the scrollback the host saved, and `alg`, the algorithm of the signing key. A record sealed before `alg` was added has no such field and still verifies; the algorithm is then taken from the key. A record whose `alg` does not match the key is refused. The server checks the signature against the enrolled public key, and that the record matches the attempt and the results, before it stores the record and the signature. It does not have the scrollback, so the log hash is the host's word, covered by the signature. A record that is missing or fails any of those checks is not stored and the reason is logged, but the outcome is still recorded and acknowledged: the connection is that host's own, as it was before records were signed, and an attempt left open would hold its slot for good. `cnoc verify` reports such an attempt as missing its host signature. An attempt that ended on a client older than this, and was reported after the upgrade, is the ordinary case. `cnoc verify ID` checks the stored signature again, using the host public key the server reports. `cnoc verify ID --pubkey KEY` checks it against a key you supply instead: `KEY` is a path to a PEM or base64 SPKI file (`~/` is expanded), or that key text itself. The same key is used for every attempt of the job. A restart of the server, or an attempt the server itself closed (`abandoned`, `lost-by-host`), has no host signature.

## 9. HTTP API

Every call except `GET /v1/health` and the WebSocket upgrade is signed with the caller's key: `ml-dsa-65`, `ml-dsa-87`, `ed25519`, `ecdsa-p384`, or `ecdsa-p521`. The algorithm is read from that key. The request does not name it, so it cannot be downgraded. ECDSA uses SHA-384 on P-384 and SHA-512 on P-521, and the signature is IEEE P1363 (96 or 132 bytes), not DER. `X-Cnoc-Sig` is the base64 signature: 88 characters for Ed25519, 4412 for `ml-dsa-65`, 6172 for `ml-dsa-87`, and well under that for either ECDSA curve. Bun accepts that header; a proxy in front of the server must allow a header field of at least 8 KB. There is no bearer token: the server ignores an `Authorization` header. The `cnoc` command still sends a token it is configured with (`CNOC_TOKEN`, or `token` in `cli.json`) beside the signature, so that one configuration works against a server from before signed requests and against this one while a deployment is switched over. With a token and no key it sends the token alone, and reports a 401 as a server that no longer accepts one. The signed bytes, with no trailing newline, are:

```
CNOC-HTTP/1
METHOD
/path?query
<unix seconds>
<nonce>
<sha256 hex of the raw body>
```

The path and query are the request target as sent. Query order is part of the signature. An empty body hashes the empty string. The headers are `X-Cnoc-Key`, `X-Cnoc-Ts`, `X-Cnoc-Nonce` and `X-Cnoc-Sig` (base64). The server accepts a timestamp within 300 seconds of its clock, inclusive, and rejects a nonce it has already seen for that key. The same nonce from a different key is a different request. Accepted nonces are rows in the server's database, kept until the timestamp they came with leaves the window, so a restart does not forget them and a request captured before one is still a replay after it. A signature that does not verify is refused before the nonce is stored. Each key may hold 4,096 unexpired nonces. A key that has used them all is answered 429 until its oldest expire, rather than forgetting one that could still be replayed; no other key is affected. A host's budget is shared by the jobs that use its proxy.

The headers, the clock and the key are checked before the body is read. A body over 4 MiB is refused with 413.

`X-Cnoc-Key` is the key id. For a person it is the file name of a public key. For a host it is `host:<name>`, checked with the public key stored at enrollment. A pending or unknown host is refused as an unknown key.

Admin and submitter public keys live in a checkout of the private config repository, one PEM or base64 SPKI key per file:

```
trust/keys/admin/<id>.pub
trust/keys/submitter/<id>.pub
```

The server's `trustDir` is that checkout, or the `trust/keys` directory itself. Keys are read at start, on SIGHUP, and when a listed file's mtime or size changes, which the next request notices. A file that is not an `ml-dsa-65`, `ml-dsa-87`, Ed25519, P-384 or P-521 public key is skipped and logged. RSA, P-256, secp256k1, `ml-dsa-44`, X25519 and any other kind are not accepted for a person or for a host. Ed25519 remains accepted so keys already in the trust directory keep working; NIST deprecated it on 2026-12-30 and disallows new Ed25519 signatures after 2027-12-31. P-384 and P-521 stay acceptable through 2028 and are disallowed for new signatures from 2033. Replace Ed25519 keys with `ml-dsa-65` before 2028. Verifying an existing signature stays allowed. The same id twice refuses to start; a later reload that finds a duplicate keeps the set already loaded. The server does not fetch the repository. The changelog actor is `admin:<id>`, `submitter:<id>` or `host:<name>`.

| Role | May |
|---|---|
| admin | Every call. |
| submitter | Reads, and `POST /v1/template/run`. Not a raw submit, cancel, requeue, priority, template add or remove, approve, drain, abandon or subscriptions. |
| host | Submit, read, cancel, requeue, priority and template run. Not the admin calls. |

The roles allowed on each route are one table (`src/auth/roles.ts`). A route that is not in it is answered 404 for every role, an admin included, so a new route is closed until it is listed.

| Call | Purpose |
|---|---|
| `POST /v1/jobs` | Admin or host. Submit. Body is one Jobfile as text, or `{ "jobs": [text...], "overrides"?: { on, priority, begin } }` as an atomic batch. |
| `GET /v1/jobs` | Non-terminal jobs. `?all=1`, `?state=a,b`, `?project=`. |
| `GET /v1/job?id=` | One job with its text and attempts. Each stage in `result` may carry `handoff` and `usage` (§5). |
| `POST /v1/job/cancel?id=` | Admin or host. Cancel. Immediate before start; a request to the host after. |
| `POST /v1/job/requeue?id=` | Admin or host. Run a failed or cancelled job again. |
| `POST /v1/job/abandon?id=` | Admin. Give up on a running job whose host is offline. |
| `POST /v1/job/priority?id=&value=` | Admin or host. Change the priority of a job that has not been dispatched. |
| `GET /v1/templates` | Templates, without their text. |
| `POST /v1/templates` | Admin. Add or replace: `{ "text", "source"? }`. |
| `GET /v1/template?ref=` | One template with its text. `ref` is a number, a name or a source path. |
| `DELETE /v1/template?ref=` | Admin. Remove. Jobs it started are unaffected. |
| `POST /v1/template/run?ref=` | Admin, submitter or host. Start a job: `{ "set"?: { NAME: value }, "overrides"?, "key"?: string, "keyed"?: boolean }`. A `key` of null is the same as none. `keyed: true` refuses (400) a run that has no key from the request or the template; a key whose id belongs to a job the template did not start is refused with 409. Answers `{ job, template, created, state, seq }`; `created` is false when a keyed run's job already existed, and `state` is the job's state. |
| `GET /v1/hosts` | The server's `version`, and hosts with capacity, reserved counts, load, running attempts, the version each last connected with, and `mismatch` (version, note, time) for a host last refused for its version. |
| `POST /v1/host/approve?name=` | Admin. Approve a pending key. |
| `POST /v1/host/drain?name=&on=1\|0` | Admin. Stop or resume placing work on a host. |
| `GET /v1/state` | Snapshot of jobs, hosts and pools, with `as_of`. |
| `GET /v1/events?after=&limit=&wait=` | A page of the changelog; `wait` long-polls up to 60 seconds. |
| `GET /v1/events/stream?after=` | Server-sent events. `Last-Event-ID` also resumes. |
| `POST`, `GET`, `DELETE /v1/subscriptions` | Admin. Webhooks. |
| `GET /v1/health` | Version, protocol and `features` (`keyed-runs`). No signature. |

Every mutation returns the changelog sequence it reached. Every read returns `as_of`.

## 10. Changelog

Each event is `{ seq, ts, type, job, attempt, host, actor, data }`. `seq` increases by one and never repeats.

| Type | When |
|---|---|
| `job.submitted` | A new job is stored. |
| `job.ready` | Its last dependency finished; it is queued. |
| `job.unstartable` | A dependency failed or was cancelled. |
| `job.cancel_requested` | Cancel was asked of a job already on a host. |
| `job.requeued` | A terminal job was sent round again. |
| `job.priority` | A waiting job's priority was changed. |
| `template.added`, `.updated`, `.removed` | A template changed. |
| `template.run` | A template started a job; the event names the job, the arguments and the key, if any. A keyed run that changed nothing has no event. |
| `job.terminal` | The job is `done`, `failed` or `cancelled`. Data: `state`, `reason`, and `handoff` when the stage that ended the attempt reported one and its outcome is the attempt's (never an earlier stage's). |
| `attempt.assigned`, `.returned`, `.started`, `.progress`, `.ended` | The life of one attempt. `.ended` data: `outcome`, `reason`, `handoff` as above, and `usage`, one entry per stage result (null where none), when any stage has usage. |
| `attempt.late_report` | A result arrived for an attempt that was no longer open. It is not applied. |
| `host.pending`, `.approved`, `.online`, `.offline`, `.drained`, `.undrained` | Host lifecycle. |

Webhooks are delivered in order and at least once. Each carries `X-Cnoc-Seq` and `X-Cnoc-Signature: sha256=<HMAC of the body with the subscription's secret>`. A failed delivery stops that subscription's queue until it succeeds.

## 11. Jobs from git

`cnoc ingest DIR` pulls a checkout and submits every `*.job` under `DIR/jobs` as one batch, repeating on an interval if asked. Idempotent submission makes this safe to repeat. The server itself knows nothing about git.

Specified but not built:

- The server merges pull requests that add job files once their checks pass.
- The server pushes job status back to the repository, eventually consistent.
- A cancel can be requested by a pull request that edits a job's front matter.

## 12. Security

- Whoever can submit a job can run a prompt on a host with that host's credentials. Guard admin keys, and guard the main branch of any ingested repository equally. A submitter key can start only a template an admin has saved.
- The server speaks plain HTTP. A signature does not hide the body. Run it behind TLS or on a private network.
- The local socket is readable only by the client's user. A job's attempt token is valid for that attempt only, and only on that socket.
- `cnoc verify` uses the host public key the server stored at enrollment, unless `--pubkey` supplies another (a PEM or base64 SPKI file, or the key text). Host keys are not yet pinned in the config repository.
- A job runs as the same user as the client, so it can read `host.key`. With it a job can make the host's HTTP calls and sign a run record. A run record therefore shows that the holder of the host's key vouched for an attempt, not that the client ran it as described. Running jobs as another user is not built (`docs/PLAN.md` §4).
- The signature covers the method, the target, the time, the nonce and the body. It does not cover `Content-Type`, or which server the request was meant for: a request signed for one server is valid at another that trusts the same key, once, within the time window.
- `ENV` is stored in the job text. Do not put secrets in it.

## 13. Decisions and why

| Decision | Reason |
|---|---|
| One server, no failover | Leader election between hosts needs consensus or an outside arbiter. Neither is worth it at this size; an outage only pauses new work. |
| Coordination state is not in git | Leases and heartbeats would mean hundreds of commits an hour. Git is a way in for jobs, not the store. |
| No path locks | Overlap is avoided at planning time with dependency edges. A fleet pool of one covers the rare mutex. |
| tmux, not a headless mode | Sessions outlive the client, and a person can attach and see what went wrong. Headless is an adapter detail. |
| No time-based "lost" | Agent work is not safe to run twice. A person decides when to give up on a host. |
| Submitter-chosen ids | Dependencies and git files need to name a job before the server has seen it. |
| Separate from mcp-cli | That daemon is a per-user developer tool with a different lifecycle and far more credentials. It can be a harness adapter, and later a second client of this protocol. |

## 14. Feeding from a backlog

`cnoc feed [--every DURATION] [--max N] [--dry-run] -- COMMAND [ARGS...]` is a client of the HTTP API. The server knows nothing about it.

- COMMAND is executed directly, without a shell, as the leader of a new process group, with an environment that lacks `CNOC_KEY`, `CNOC_KEY_ID`, `CNOC_TOKEN` and `CNOC_SOCK`. It has two minutes, 10,000 lines and 16 MiB of standard output; only the end of its standard error is kept, for the log. On expiry or overflow the process group is sent SIGTERM, then SIGKILL after a grace period, and if the output pipes are still open a second later (held by a descendant that left the group) the reads are abandoned. When the command exits, anything still alive in its group is stopped the same way.
- Its standard output is JSON lines, one template run each: `{ "template", "key"?, "set"?, "priority"?, "on"?, "begin"? }`. `template` is a name or a number; `set` maps ARG names to strings or to integers that JSON carries exactly (other numbers are refused, so a key cannot change by rounding); the last three are the overrides of §3.4. A null field is the same as an absent one. The key rules are those of §3.5; the server checks them. Blank lines are skipped. A line that is not a JSON object, or has an unknown or ill-typed field, is reported with its line number and skipped.
- Each valid line is sent to `POST /v1/template/run` with `keyed: true`, so the server refuses a run for which neither the line nor the template gives a key. A key that exists answers `created: false` and creates nothing. Offering the whole backlog every pass is therefore safe, and the feeder holds no state.
- A command that exits non-zero, is killed, times out or prints too much submits nothing from that pass.
- `--max N`, default 10, stops a pass after N new jobs. Lines after that are not sent; they are offered again next pass.
- On every pass with something to offer, before submitting, the feeder reads `GET /v1/health` and refuses to submit anything unless `features` lists `keyed-runs`: an older server would make a new numbered job of every run, and a restarted feeder would make another each time. Asking every pass means a server replaced by an older one under a running feeder gets no job from it. A run answer without `created` is treated the same way, as a second check.
- A run request that is stopped or times out after it was sent is logged with its line, template and key as one whose job may have been created.
- A run the server refuses (400, 404, 409, 422) is reported with its line number and the pass goes on. 401 or 403 ends the feeder. Any other failure (no connection, a server error, a malformed answer, no answer within 30 seconds) ends the pass.
- The feeder exits 78 (`EX_CONFIG`) when the server lacks keyed runs or refuses the credentials, with or without `--every`, so that a service manager can be told not to restart it.
- A stop signal ends the command or the request in flight and sends no further lines; a second one exits at once.
- Without `--every`: one pass, exit 1 if the command failed or any line was rejected. With it: passes start `DURATION` apart and never overlap; failures are logged and the loop goes on.
- Output: one line per job created, one summary per pass (created, already there, rejected, held back). `--dry-run` runs the command and prints the runs it would offer, without contacting the server.
- Nothing is retried by the feeder. A job that failed keeps its key, so it is not created again; `cnoc requeue` runs it again.
