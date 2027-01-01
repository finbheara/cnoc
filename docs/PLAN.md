# Plan

What exists, what does not, and the order to build the rest. The design is in [SPEC.md](SPEC.md).

## Built and tested

Tested means covered by `bun test`: 231 tests of cnoc itself (the count `bun test test/` prints), 41 of them end to end: 36 with a real server, real clients and real tmux sessions, and 5 that run `cnoc feed` as its own process against a real server or a stand-in for an older one. One more runs `install.sh` in a temporary `HOME` against a local repository, without a service. And 274 specs of the gate.

| Area | What works |
|---|---|
| Jobfile | Front matter, `FROM` / `HARNESS` / `PROMPT` / `ENV`, heredocs, multi-stage jobs, line-numbered errors, `cnoc check`. |
| Adapters | `REQUIRE`, `TMUX`, `EXPECT`, `TYPE`, `SLEEP`, `STOP`; `claude`, `codex` and `shell` built in; extra directory via `harness_dir`. |
| Server | Atomic idempotent batch submit, dependency edges, cancel, requeue, abandon, drain, SQLite persistence. |
| Placement | Counted host resources, fleet pools, features, priority and age, decline backoff, starvation hold-back, policy loaded from a file. |
| Client | Outbound WebSocket with reconnect, key generation and enrollment, resource and load reporting, local socket for the harness (whose final reports wait out a client restart), on-disk outbox. |
| Reconciliation | Client restart re-adopts sessions; results produced while the server was down are delivered later; vanished sessions and abandoned jobs are resolved. |
| Changelog | Numbered events, paging and long-poll, server-sent events, signed in-order webhooks, `/v1/state` snapshot. |
| Updates | The version is the commit a process runs. A client on another version takes no work, checks out exactly the server's commit from its clone's `origin` and exits for its service manager; failures back off across restarts, only going back to a version already run within the hour is rate-limited, and `cnoc hosts` shows each host's version and why it has not caught up. |
| Git intake | `cnoc ingest` of a checkout's `jobs/` directory. |
| Templates | `ARG` and `--set`, saved on the server, each run a numbered job; add, list, show, run, remove. Keyed runs (`--key`, or `key:` in the template) start once however often they are offered; `keyed` refuses a run with no key. |
| Feeding | `cnoc feed`: keyed template runs from a command's JSON lines, once or on an interval, with a per-pass cap, limits on the command's time and output, a check that the server does keyed runs, exit 78 for what a restart cannot fix, `--dry-run`, and a GitHub issues source in `examples/`. |
| When and where | `begin` (a time or a delay), `--on HOST` through a `host/NAME` feature, priority at submit and on a waiting job. |
| Gate | `bun am-i-done`: one ordered list of checks with a deadline, modes for the git hooks, and output kept out of an agent's context. `bun doing-it-wrong`: the rule engine, with the package's built-in rules and this repository's own, each with fixtures. Both come from the `am-i-done` package. CI runs the gate on Linux and macOS, and both jobs are required on `main`. |
| Client install | `install.sh`: clone, `cnoc` command, config, and a systemd user unit or launchd agent that leaves tmux sessions alone on restart. |

Checked by hand, not by the test suite:

- A real Claude Code session through the `claude` adapter: launched, did the task, reported with `cnoc done`, exited on the stop sequence.
- The same adapter against a directory Claude Code had not been told to trust: failed after 45 seconds with the prompt text in the reason.
- Server and client as separate processes driven through the CLI, including host approval.
- The full test suite on Linux under WSL2 (Bun 1.4.5, tmux 3.4) and on a Debian container (Bun 1.4.4), as well as macOS.
- `install.sh` through `curl | bash` on Linux with systemd, and from a local copy on macOS with launchd: install, approval, a job that kept running across a restart of the client service, re-run, and on macOS uninstall.
- A server on one machine and a client on another: a shell job and a Claude Code job, both reported `done`.

Not exercised at all: the `codex` adapter, and more than one host connected at a time on separate machines.

## Not built

In rough order of value.

### 1. Make it installable

- **Server install.** The client has an installer; the server is a clone and a command you keep running yourself.
- **Launcher and payload split.** A small, rarely changing launcher that fetches a pinned version, verifies its hash and starts it. Today the update is built in: it checks out the commit the server names from the clone's own `origin`, so it is as safe as that repository and the server's choice of commit within it. Nothing verifies a signature, and the update code that runs is the old version's, so a broken update procedure has to be fixed by hand once.
- **Published package**, so a host does not need a clone.
- **TLS** in the server, or a documented reverse-proxy setup.

### 2. Accounting

- **Tokens per stage** are collected for Claude Code from the session's own transcript, when the agent runs `cnoc done`, `fail` or `handoff`, or from a `Stop` hook running `cnoc usage` (SPEC §5). Not yet: a collector for `codex`, prices or spend, totals per job or per host, and an incremental read (each call re-reads the whole transcript, bounded to a few seconds). Not exercised against a real Claude Code session through the client; the reader was checked against real transcripts on one machine.
- **Per-job CPU and memory.** Only host-level load is measured.
- **Budgets** that stop a job, and quota-aware admission for shared subscriptions. Pools cap concurrency today, not consumption.
- **A stalled state** for a session waiting on a usage-limit reset. It currently just runs until its time limit.

### 3. Isolation and cleanup

- **`WORKTREE`** as an instruction, and a ZFS-clone equivalent, with matching teardown. Today a job runs in the project checkout and the harness's own prompts handle worktrees.
- **Footprint cleanup**: per-job temp directory, sweep of harness-private paths, a reaper for leftovers. Nothing is cleaned today except the tmux session.
- **`RUN`** for trusted authors, with a paired cleanup step.

### 4. Trust

Built:

- **Signed HTTP.** Every request except health is signed over the method, the path and query, a timestamp, a nonce and the body hash. The algorithm is the key's: `ml-dsa-65`, `ml-dsa-87`, `ed25519`, `ecdsa-p384`, or `ecdsa-p521`. An EC key is accepted only on secp384r1 or secp521r1, signed with SHA-384 or SHA-512 and IEEE P1363. P-256 and secp256k1 are refused. Nothing in the request names the algorithm, so it cannot be downgraded. New keys (`cnoc keygen`, a host's first `host.key`) are `ml-dsa-65`. Ed25519 stays accepted so existing keys and run records keep verifying; choosing it prints a deprecation warning. NIST deprecated Ed25519 and P-256 on 2026-12-30, and after 2027-12-31 they are disallowed for new signatures. P-384 and P-521 stay acceptable through 2028 and are disallowed for new signatures from 2033. Re-key admins and hosts to ML-DSA before 2028. The server rejects a timestamp outside five minutes and a nonce it has already seen, including one it saw before a restart. Each key has its own nonce budget, so one key cannot lock out another. A body over 4 MiB is refused, and nothing is read from a caller with no key. An ML-DSA signature fits in `X-Cnoc-Sig` (about 4.4 KB of base64 for `ml-dsa-65`, about 6.2 KB for `ml-dsa-87`); Bun accepts a header value up to 16 KB, and a proxy must allow a header field of at least 8 KB. There is no admin token and no host API token. `GET /v1/health` stays open. The attempt token on a host's local socket stays, and never reaches the server: the client signs the forward with the host key.
- **Roles from a config checkout.** `trustDir` points at a checkout of the private config repository, or at its `trust/keys` directory. Public keys are `trust/keys/admin/<id>.pub` and `trust/keys/submitter/<id>.pub`. The tree is re-read on SIGHUP and when a file's mtime or size changes. An admin may do everything. A submitter may read and run a template. A host, signing with the key it enrolled with, may submit, read, cancel, requeue and set priority. Every route is listed with its roles, and an unlisted route is closed to everyone.
- **Host-signed provenance.** A host signs the record of each attempt it finishes: job, host, times, outcome, and the hashes of the results and the scrollback. The server checks the signature before storing it; an outcome whose record fails the check is still recorded, without one. `cnoc verify` checks it again with the enrolled public key, or with a key given by `--pubkey` (a PEM or base64 SPKI file, or the key text).

Not built:

- **Hold and release.** A submitter's template run starts at once. Held jobs that a person releases are still to come.
- **A directory repository** for host keys and version pins. Host keys are still approved with one command; only admin and submitter keys are files in the config repository. The version is still whatever the server runs. Without `--pubkey`, `cnoc verify` trusts the public key the server stored at enrollment.
- **Checkout roots.** A host does not yet pin project paths with `realpath` under an allowed root.
- **Template-only intake for hosts.** A submitter cannot post a raw Jobfile. A host still can, including a job that uses the host's proxy.
- **Jobs as another user.** A job runs as the client's user and can read `host.key`, so it can act as the host over HTTP and sign a run record. Until jobs run as a separate user, or the host key can do less, a run record is the word of whoever holds that key.
- **Sign more of the request.** The signature does not cover `Content-Type` (which `POST /v1/jobs` branches on) or the server the request was meant for, so a request is valid once at any server that trusts the same key.
- **A canonical form for hashed JSON.** The run record and the results hash are `JSON.stringify` of an object, which depends on key order. The server hashes the results it received and stores the record's bytes as sent, so this holds today; a second implementation would need a defined form.
- **Rate limits before the signature check.** A caller with no key costs a header parse and is refused; a caller with a key costs a signature check and a database write per request, bounded only by that key's nonce budget.
- **A changelog event for an unsigned outcome.** It is logged and `cnoc verify` reports it; nothing in the changelog marks it.
- **Drop the token from the CLI.** It still sends a configured token beside the signature, for a server not yet upgraded. Remove that once no such server is left.
- **Signed changelog entries** and prompts encrypted to host keys. These matter only if the server is ever run by someone else.

### 5. Git as a full intake path

- The server merging job pull requests whose checks pass.
- Status pushed back to the repository.
- Cancel by a front-matter edit.

### 6. Reach

- **`mcx` adapter**, delegating to a local `mcpd`, then `mcx cluster join` as a second client of this protocol.
- **Logs from the server.** Scrollback is saved on the host; `cnoc log` should fetch it.
- **Remote attach.**
- **Automatic retry policy** per job. Requeue is manual.
- **Recurring schedules.** A template can be started at a time, once. Nothing starts it every night; an external timer calling `cnoc template run` does that today.
- **Templates from git.** `cnoc ingest` submits jobs only. Templates are added by hand.
- **Server backup or a warm spare.** The whole state is one SQLite file; nothing copies it yet.

### 7. The gate

Brought across without these parts of the gate it was taken from:

- **Coverage ratchet**, per-file spec accounting and per-file timing. `--ci` is the same list as `--pre-push` until they exist.
- **Stale-todo check.** A suppression must cite an issue, but nothing fails when that issue is closed.
- **Dead-module check.**
- **File size.** The cap is 750 lines because five files were over 400 when the rule landed. Splitting them and lowering the cap is open.

## Open questions

- **How long may a session sit idle?** A harness waiting at its prompt after finishing without reporting looks the same as one thinking. An idle-screen detector in the adapter would catch it sooner than the time limit.
- **Should a failed stage keep its session?** It is removed today and only the scrollback is kept. Keeping it would allow a person to attach and continue.
- **What is the version?** Answered: the git commit the process runs, which is a content hash of the tree, plus `-dirty` for uncommitted changes. Still compared for equality; pinning a fleet to something other than the server's own commit is the directory repository's job.
- **Where do host capacities live?** In each host's config today. A directory repository would make them reviewable, at the cost of a second place to edit.
