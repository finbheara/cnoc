/**
 * The controller: one process, one SQLite file. HTTP for submitters and observers,
 * a WebSocket per host client. If it is down nothing new starts; clients finish what
 * they are running and report when it is back.
 */
import { createHash, createHmac, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Server as BunServer, ServerWebSocket } from "bun";
import { HttpAuth } from "../auth/http";
import { verifyRun } from "../auth/provenance";
import { refuse } from "../auth/roles";
import { MAX_BODY_BYTES, ed25519 } from "../auth/sign";
import type {
  ChangeEvent,
  ClientMsg,
  JobState,
  Measured,
  Overrides,
  Resources,
  ServerMsg,
  StageResult,
} from "../protocol";
import { PROTOCOL, TERMINAL, impliedFeatures } from "../protocol";
import { INVALID_VERSION, SAFE_VERSION, printable, runningVersion, runningVersionProblem } from "../version";
import { type HostView, type Policy, type QueuedJob, defaultPolicy, schedule } from "./scheduler";
import { type AttemptRow, type HostRow, Store, SubmitError } from "./store";

export interface ServerOptions {
  dataDir: string;
  port?: number;
  hostname?: string;
  /** Approve unknown host keys on first contact. For tests and single-user setups. */
  openEnrollment?: boolean;
  /** Fleet-wide counters, e.g. { "claude-max": 3 }. */
  pools?: Resources;
  /** Path to a module whose default export is a Partial<Policy>. */
  policy?: string;
  /**
   * Checkout of the config repo, or its `trust/keys` directory. Admin and submitter
   * public keys are loaded from there. Unset: no such keys, hosts only.
   */
  trustDir?: string;
  starveAfterS?: number;
  declineBackoffS?: number;
  version?: string;
  log?: (line: string) => void;
}

interface Conn {
  nonce: string;
  host: string | null;
}

/** A job as the HTTP API reports it. */
export interface JobInfo {
  id: string;
  state: JobState;
  reason: string | null;
  /** Why a waiting job has not been placed: a placement reason, `scheduled` or `dependency`. */
  pending_reason: string | null;
  cancel_requested: boolean;
  project: string;
  priority: number;
  resources: Resources;
  requires: string[];
  begin_at: number | null;
  depends: string[];
  labels: Record<string, string>;
  submitted_at: number;
  updated_at: number;
  /** The host holding the open attempt, if there is one. */
  host: string | null;
  result: StageResult[] | null;
}

/** A host as the HTTP API reports it. */
export interface HostInfo extends HostRow {
  fingerprint: string;
  online: boolean;
  reserved: Resources;
  running: Array<{ attempt: number; job: string; state: AttemptRow["state"] }>;
  /** Set while the host's last contact was refused for running another version. */
  mismatch: Mismatch | null;
}

/** What a host on another version said when it last tried to connect. */
export interface Mismatch {
  version: string;
  /** The host's own account of its update, such as why it failed. */
  note: string | null;
  at: number;
}

/** How often the server re-runs placement and the webhook pump when no event prompts it. Also the resolution of a job's begin time. */
const SCHEDULE_TICK_MS = 2000;
/** How long one webhook delivery may take before it counts as failed and is retried. */
const WEBHOOK_TIMEOUT_MS = 10_000;
/** How often an idle event stream sends a comment line, so proxies keep the connection open. */
const SSE_KEEPALIVE_MS = 20_000;

export function fingerprint(pubkey: string): string {
  return createHash("sha256").update(Buffer.from(pubkey, "base64")).digest("hex").slice(0, 16);
}

export class CnocServer {
  readonly store: Store;
  readonly auth: HttpAuth;
  readonly version: string;
  private http: BunServer<Conn> | null = null;
  private online = new Map<string, ServerWebSocket<Conn>>();
  private backoff = new Map<string, number>();
  private pending: Record<string, string> = {};
  /** Hosts whose last contact was refused for their version. In memory: a restart starts over. */
  private mismatched = new Map<string, Mismatch>();
  private policy: Policy = defaultPolicy;
  private timers: Timer[] = [];
  private dirty = false;
  private pumping = false;
  private log: (line: string) => void;

  constructor(private opts: ServerOptions) {
    mkdirSync(opts.dataDir, { recursive: true });
    this.store = new Store(join(opts.dataDir, "cnoc.sqlite"));
    this.version = opts.version ?? runningVersion();
    this.log = opts.log ?? ((l) => console.log(`[server] ${l}`));
    // Either one strands every client: say so where whoever started the server will look.
    const problem = opts.version === undefined ? runningVersionProblem() : null;
    if (problem) this.log(`WARNING: ${problem}`);
    this.auth = new HttpAuth({
      trustDir: opts.trustDir ?? null,
      log: (l) => this.log(l),
      hostKey: (name) => this.store.host(name),
      db: this.store.db,
    });
  }

  /** Re-read the trust dir. A bad tree keeps the keys already loaded. */
  reloadTrust(): void {
    if (!this.auth.reload()) return;
    const n = this.auth.counts();
    this.log(`trust reloaded: ${n.admin} admin, ${n.submitter} submitter`);
  }

  get port(): number {
    return this.http?.port ?? 0;
  }

  get url(): string {
    return `http://${this.opts.hostname ?? "127.0.0.1"}:${this.port}`;
  }

  async start(): Promise<this> {
    if (this.opts.policy) {
      const mod = (await import(resolve(this.opts.policy))) as { default?: Partial<Policy> };
      this.policy = { ...defaultPolicy, ...(mod.default ?? {}) };
    }
    this.http = Bun.serve<Conn, never>({
      port: this.opts.port ?? 7878,
      hostname: this.opts.hostname ?? "127.0.0.1",
      idleTimeout: 255,
      maxRequestBodySize: MAX_BODY_BYTES,
      fetch: (req, server) => this.fetch(req, server),
      websocket: {
        open: (ws) =>
          this.send(ws, { t: "challenge", nonce: ws.data.nonce, version: this.version, protocol: PROTOCOL }),
        message: (ws, raw) => {
          try {
            this.onMessage(ws, JSON.parse(String(raw)) as ClientMsg);
          } catch (e) {
            this.log(`bad message from ${ws.data.host ?? "unauthenticated"}: ${(e as Error).message}`);
          }
        },
        close: (ws) => this.onClose(ws),
      },
    });
    // No host is connected yet, so nothing handed out before the restart can be in flight.
    // A host that did start one re-adopts it when it syncs.
    for (const a of this.store.openAttempts())
      if (a.state === "assigned") this.store.giveBack(a.id, "server-restarted");
    this.store.onEvent(() => this.kick());
    this.timers.push(setInterval(() => this.kick(), SCHEDULE_TICK_MS));
    this.kick();
    const n = this.auth.counts();
    if (!this.auth.root) this.log("WARNING: no trust dir; no admin or submitter keys");
    this.log(`trust ${this.auth.root ?? "(none)"}: ${n.admin} admin, ${n.submitter} submitter`);
    return this;
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    const http = this.http;
    this.http = null;
    for (const ws of this.online.values()) ws.close(1001, "server stopping");
    await http?.stop(true);
    this.store.close();
  }

  // ---- scheduling ----------------------------------------------------------

  /** Coalesces triggers into one scheduling pass and one webhook pump. */
  private kick(): void {
    if (this.dirty) return;
    this.dirty = true;
    queueMicrotask(() => {
      this.dirty = false;
      if (!this.http) return;
      this.runSchedule();
      void this.pumpWebhooks();
    });
  }

  private hostViews(): HostView[] {
    const reserved = this.store.reserved();
    return this.store
      .hosts()
      .filter((h) => h.status === "approved")
      .map((h) => ({
        name: h.name,
        online: this.online.has(h.name),
        drained: h.drained,
        capacity: h.capacity,
        reserved: reserved.get(h.name) ?? {},
        features: h.features,
        measured: h.measured,
      }));
  }

  private poolState(): Record<string, { total: number; used: number }> {
    const pools: Record<string, { total: number; used: number }> = {};
    for (const [n, total] of Object.entries(this.opts.pools ?? {})) pools[n] = { total, used: 0 };
    for (const a of this.store.openAttempts()) {
      const spec = this.store.job(a.job)?.spec;
      for (const [n, v] of Object.entries(spec?.resources ?? {})) {
        const p = pools[n];
        if (p) p.used += v;
      }
    }
    return pools;
  }

  private runSchedule(): void {
    const now = Date.now();
    const queued = this.store.jobs(["queued"]);
    // A job with a begin time is not offered to the policy until that time. From then on it
    // is aged from its begin time, so it neither jumps ahead nor counts as starved early.
    const notYet = queued.filter((j) => (j.spec.begin_at ?? 0) > now);
    const queue: QueuedJob[] = queued
      .filter((j) => (j.spec.begin_at ?? 0) <= now)
      .map((j) => ({
        id: j.id,
        priority: j.spec.priority,
        submitted_at: Math.max(j.submitted_at, j.spec.begin_at ?? 0),
        resources: j.spec.resources,
        features: impliedFeatures(j.spec),
      }));
    const scheduled = Object.fromEntries(notYet.map((j) => [j.id, "scheduled" as const]));
    if (queue.length === 0) {
      this.pending = scheduled;
      return;
    }
    const placement = schedule(
      queue,
      this.hostViews(),
      {
        now,
        pools: this.poolState(),
        backedOff: (job, host) => (this.backoff.get(`${job}\n${host}`) ?? 0) > now,
        starve_after_s: this.opts.starveAfterS ?? 600,
      },
      this.policy,
    );
    this.pending = { ...placement.pending, ...scheduled };
    for (const { job, host } of placement.assignments) {
      const ws = this.online.get(host);
      const row = this.store.job(job);
      if (!ws || !row) continue;
      const attempt = this.store.assign(job, host);
      this.send(ws, { t: "assign", attempt: attempt.id, spec: row.spec });
    }
  }

  // ---- host clients --------------------------------------------------------

  private send(ws: ServerWebSocket<Conn>, msg: ServerMsg): void {
    ws.send(JSON.stringify(msg));
  }

  private onMessage(ws: ServerWebSocket<Conn>, msg: ClientMsg): void {
    if (msg.t === "hello") {
      this.onHello(ws, msg);
      return;
    }
    const host = ws.data.host;
    if (!host) {
      ws.close(1008, "hello first");
      return;
    }
    switch (msg.t) {
      case "sync": {
        this.onSync(ws, host, msg);
        return;
      }
      case "status": {
        this.store.measured(host, msg.measured as Measured);
        return;
      }
      case "decline":
        this.backoff.set(
          `${this.store.attempt(msg.attempt)?.job}\n${host}`,
          Date.now() + (this.opts.declineBackoffS ?? 60) * 1000,
        );
        {
          this.store.giveBack(msg.attempt, `declined: ${msg.reason}`);
          return;
        }
      case "started":
        if (this.store.started(msg.attempt, host) === "stale")
          this.send(ws, { t: "cancel", attempt: msg.attempt, reason: "not-yours" });
        else if (this.store.job(this.store.attempt(msg.attempt)?.job ?? "")?.cancel_requested)
          this.send(ws, { t: "cancel", attempt: msg.attempt, reason: "cancelled" });
        return;
      case "progress": {
        const a = this.store.attempt(msg.attempt);
        if (a && a.host === host && a.state === "running")
          this.store.emit("attempt.progress", {
            job: a.job,
            attempt: a.id,
            host,
            data: { stage: msg.stage, note: msg.note },
          });
        return;
      }
      case "ended": {
        // Only the host that holds the attempt has anything to attest. A record that fails the check is not
        // stored, but the outcome still is: this connection is that host's, as it was before records were
        // signed, and an attempt left open would hold its slot for good. `cnoc verify` reports it unsigned.
        const known = this.store.attempt(msg.attempt);
        const checked =
          known?.host === host ? verifyRun(this.store.host(host)?.pubkey ?? "", host, known.job, msg) : null;
        if (checked && !checked.ok)
          this.log(`run record from ${host} for attempt ${msg.attempt} not stored: ${checked.reason}`);
        this.store.ended(msg, host, checked?.ok ? { payload: checked.payload, sig: checked.sig } : undefined);
        this.send(ws, { t: "ack", attempt: msg.attempt });
        return;
      }
    }
  }

  private onHello(ws: ServerWebSocket<Conn>, msg: Extract<ClientMsg, { t: "hello" }>): void {
    if (msg.protocol !== PROTOCOL) {
      ws.close(1008, "version mismatch");
      return;
    }
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(msg.name)) {
      ws.close(1008, "bad host name");
      return;
    }
    let ok = false;
    try {
      const key = ed25519(createPublicKey({ key: Buffer.from(msg.pubkey, "base64"), format: "der", type: "spki" }));
      ok = verify(null, Buffer.from(`cnoc-hello\n${msg.name}\n${ws.data.nonce}`), key, Buffer.from(msg.sig, "base64"));
    } catch {
      ok = false;
    }
    if (!ok) {
      ws.close(1008, "bad signature");
      return;
    }
    let host = this.store.host(msg.name);
    if (host && host.pubkey !== msg.pubkey) {
      ws.close(1008, "host name is enrolled with a different key");
      return;
    }
    if (!host) host = this.store.enroll(msg.name, msg.pubkey, this.opts.openEnrollment === true);
    if (host.status !== "approved") {
      this.mismatched.delete(msg.name);
      this.send(ws, { t: "pending", fingerprint: fingerprint(msg.pubkey) });
      ws.close(1008, "pending approval");
      return;
    }
    if (msg.version !== this.version) {
      // Signed by the approved key the name is bound to, so the note is the host's own; it is still made safe to print.
      const version = typeof msg.version === "string" && SAFE_VERSION.test(msg.version) ? msg.version : INVALID_VERSION;
      const note = typeof msg.update === "string" ? printable(msg.update, 300) : null;
      this.mismatched.set(msg.name, { version, note, at: Date.now() });
      ws.close(1008, "version mismatch");
      return;
    }
    this.mismatched.delete(msg.name);
    this.online.get(msg.name)?.close(4001, "replaced by a newer connection");
    ws.data.host = msg.name;
    this.online.set(msg.name, ws);
    this.send(ws, { t: "welcome", host: msg.name, heartbeat_s: 10 });
  }

  /** Reconciles the server's view of a host with what the host says it is running. */
  private onSync(ws: ServerWebSocket<Conn>, host: string, msg: Extract<ClientMsg, { t: "sync" }>): void {
    // host/<name> lets a job ask for one host. The server adds it, so a host cannot claim another's.
    const features = [...msg.features.filter((f) => !f.startsWith("host/")), `host/${host}`];
    this.store.inventory(host, msg.capacity, features, this.version);
    const running = new Set(msg.running);
    const ended = new Set(msg.ended);
    for (const a of this.store.openAttempts(host)) {
      if (running.has(a.id) || ended.has(a.id)) continue;
      if (a.state === "assigned") this.store.giveBack(a.id, "host-reconnected-without-it");
      else this.store.fail(a.id, "lost-by-host");
    }
    for (const id of running) {
      if (this.store.started(id, host) === "stale") this.send(ws, { t: "cancel", attempt: id, reason: "not-yours" });
      else if (this.store.job(this.store.attempt(id)?.job ?? "")?.cancel_requested)
        this.send(ws, { t: "cancel", attempt: id, reason: "cancelled" });
    }
    this.store.emit("host.online", { host, data: { capacity: msg.capacity, features: msg.features } });
  }

  private onClose(ws: ServerWebSocket<Conn>): void {
    const host = ws.data.host;
    if (!host || this.online.get(host) !== ws) return;
    this.online.delete(host);
    if (!this.http) return;
    // Work the host never started goes back to the queue. Work it started stays with it.
    for (const a of this.store.openAttempts(host))
      if (a.state === "assigned") this.store.giveBack(a.id, "host-disconnected");
    this.store.emit("host.offline", { host });
  }

  // ---- webhooks ------------------------------------------------------------

  private async pumpWebhooks(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (const sub of this.store.subscriptions()) {
        for (const ev of this.store.events(sub.cursor, 100)) {
          if (!sub.types.length || sub.types.includes(ev.type)) {
            const body = JSON.stringify(ev);
            const sig = createHmac("sha256", sub.secret).update(body).digest("hex");
            const res = await fetch(sub.url, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-cnoc-seq": String(ev.seq),
                "x-cnoc-signature": `sha256=${sig}`,
              },
              body,
              signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
            }).catch(() => /* a network failure is a failed delivery: retried below */ null);
            // Delivery is in order and at least once: stop at the first failure and retry later.
            if (!res?.ok) break;
          }
          if (!this.http) return;
          this.store.advance(sub.id, ev.seq);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  // ---- HTTP ----------------------------------------------------------------

  private jobView(id: string): JobInfo | null {
    const j = this.store.job(id);
    if (!j) return null;
    return {
      id: j.id,
      state: j.state,
      reason: j.reason,
      pending_reason: j.state === "queued" ? (this.pending[j.id] ?? null) : j.state === "blocked" ? "dependency" : null,
      cancel_requested: j.cancel_requested,
      project: j.spec.project,
      priority: j.spec.priority,
      resources: j.spec.resources,
      requires: j.spec.requires,
      begin_at: j.spec.begin_at ?? null,
      depends: j.spec.depends,
      labels: j.spec.labels,
      submitted_at: j.submitted_at,
      updated_at: j.updated_at,
      host: this.store.openAttempt(j.id)?.host ?? null,
      result: j.result as StageResult[] | null,
    };
  }

  private hostsView(): HostInfo[] {
    const reserved = this.store.reserved();
    return this.store.hosts().map((h) => ({
      ...h,
      // An online host passed the version check at hello; the stored value is only written at its sync.
      version: this.online.has(h.name) ? this.version : h.version,
      fingerprint: fingerprint(h.pubkey),
      online: this.online.has(h.name),
      reserved: reserved.get(h.name) ?? {},
      running: this.store.openAttempts(h.name).map((a: AttemptRow) => ({ attempt: a.id, job: a.job, state: a.state })),
      mismatch: this.mismatched.get(h.name) ?? null,
    }));
  }

  private async fetch(incoming: Request, server: BunServer<Conn>): Promise<Response | undefined> {
    const url = new URL(incoming.url);
    const path = url.pathname;
    const q = url.searchParams;
    const J = (body: unknown, status = 200) => Response.json(body, { status });
    try {
      if (path === "/v1/health")
        return J({ ok: true, version: this.version, protocol: PROTOCOL, features: ["keyed-runs"] });
      if (path === "/v1/client") {
        if (server.upgrade(incoming, { data: { nonce: randomBytes(16).toString("base64url"), host: null } }))
          return undefined;
        return J({ error: "expected a websocket upgrade" }, 400);
      }
      const opened = await this.auth.open(incoming);
      const req = opened.request;
      const who = opened.principal;
      const id = () => {
        const v = q.get("id");
        if (!v) throw new SubmitError("missing ?id=");
        return v;
      };
      const route = `${req.method} ${path}`;
      refuse(who.role, route);
      switch (route) {
        case "POST /v1/jobs": {
          const ct = req.headers.get("content-type") ?? "";
          const sent = ct.includes("json")
            ? ((await req.json()) as { jobs: string[]; overrides?: Overrides })
            : { jobs: [await req.text()] };
          const bodies = sent.jobs;
          if (!Array.isArray(bodies) || bodies.some((b) => typeof b !== "string"))
            throw new SubmitError("expected { jobs: string[] }");
          const jobs = this.store.submit(bodies, who.actor, sent.overrides ?? {});
          return J({ jobs, seq: this.store.seq() });
        }
        case "GET /v1/jobs": {
          const states = q.get("state")?.split(",") as JobState[] | undefined;
          const all = q.get("all") === "1";
          const jobs = this.store
            .jobs(states)
            .filter((j) => all || states || !TERMINAL.includes(j.state))
            .filter((j) => !q.get("project") || j.spec.project === q.get("project"))
            .map((j) => this.jobView(j.id));
          return J({ as_of: this.store.seq(), jobs });
        }
        case "GET /v1/job": {
          const view = this.jobView(id());
          if (!view) return J({ error: "no such job" }, 404);
          return J({
            as_of: this.store.seq(),
            job: view,
            body: this.store.job(id())?.body,
            attempts: this.store.attemptsOf(id()),
          });
        }
        case "POST /v1/job/cancel": {
          const { job, attempt } = this.store.cancel(id(), who.actor);
          if (attempt) {
            const ws = this.online.get(attempt.host);
            if (ws && attempt.state === "running")
              this.send(ws, { t: "cancel", attempt: attempt.id, reason: "cancelled" });
            else if (attempt.state === "assigned") this.store.giveBack(attempt.id, "cancelled");
          }
          return J({ job: this.jobView(job.id), seq: this.store.seq() });
        }
        case "POST /v1/job/requeue":
          return J({ job: this.jobView(this.store.requeue(id(), who.actor).id), seq: this.store.seq() });
        case "POST /v1/job/priority":
          return J({
            job: this.jobView(this.store.setPriority(id(), Number(q.get("value") ?? Number.NaN), who.actor).id),
            seq: this.store.seq(),
          });
        case "GET /v1/templates":
          return J({ templates: this.store.templates().map((t) => ({ ...t, body: undefined })) });
        case "POST /v1/templates": {
          const b = (await req.json()) as { text?: string; source?: string };
          if (typeof b.text !== "string") throw new SubmitError("expected { text, source? }");
          return J({ ...this.store.templateAdd(b.text, b.source ?? null, who.actor), seq: this.store.seq() });
        }
        case "GET /v1/template": {
          const t = this.store.template(q.get("ref") ?? "", q.get("path") ?? undefined);
          if (!t) return J({ error: "no such template" }, 404);
          return J({ template: t });
        }
        case "DELETE /v1/template":
          return J({
            template: {
              ...this.store.templateRemove(q.get("ref") ?? "", q.get("path") ?? undefined, who.actor),
              body: undefined,
            },
            seq: this.store.seq(),
          });
        case "POST /v1/template/run": {
          const b = (await req.json().catch(() => ({}))) as {
            set?: Record<string, string>;
            overrides?: Overrides;
            key?: string | null;
            keyed?: boolean | null;
          };
          const set = b.set ?? {};
          if (typeof set !== "object" || Object.values(set).some((v) => typeof v !== "string"))
            throw new SubmitError("expected { set: { NAME: value } }");
          const key = b.key ?? undefined; // null is the same as absent
          if (key !== undefined && typeof key !== "string") throw new SubmitError("key must be a string");
          if (b.keyed != null && typeof b.keyed !== "boolean") throw new SubmitError("keyed must be a boolean");
          const r = this.store.templateRun(q.get("ref") ?? "", set, b.overrides ?? {}, who.actor, {
            key,
            keyed: b.keyed ?? undefined,
          });
          const job = this.jobView(r.job);
          const template = { ...r.template, body: undefined };
          return J({ job, template, created: r.created, state: job?.state, seq: this.store.seq() });
        }
        case "POST /v1/job/abandon": {
          // Gives up on a running attempt whose host is unreachable. The session may still
          // be alive there; if the host returns it is told to stop.
          const a = this.store.openAttempt(id());
          if (!a) throw new SubmitError("job has no open attempt", 409);
          if (this.online.has(a.host)) throw new SubmitError(`host ${a.host} is online; cancel the job instead`, 409);
          this.store.fail(a.id, "abandoned", who.actor);
          return J({ job: this.jobView(id()), seq: this.store.seq() });
        }
        case "GET /v1/hosts":
          return J({ as_of: this.store.seq(), version: this.version, hosts: this.hostsView() });
        case "POST /v1/host/approve":
          return J({ host: this.store.approve(q.get("name") ?? "", who.actor) });
        case "POST /v1/host/drain":
          return J({ host: this.store.drain(q.get("name") ?? "", q.get("on") !== "0", who.actor) });
        case "GET /v1/state":
          return J({
            as_of: this.store.seq(),
            version: this.version,
            pools: this.poolState(),
            hosts: this.hostsView(),
            jobs: this.store
              .jobs()
              .filter((j) => !TERMINAL.includes(j.state))
              .map((j) => this.jobView(j.id)),
          });
        case "GET /v1/events": {
          const after = Number(q.get("after") ?? 0);
          const wait = Math.min(Number(q.get("wait") ?? 0), 60);
          let events = this.store.events(after, Number(q.get("limit") ?? 500));
          if (events.length === 0 && wait > 0) {
            await new Promise<void>((done) => {
              const off = this.store.onEvent(() => {
                clearTimeout(timer);
                off();
                done();
              });
              const timer = setTimeout(() => {
                off();
                done();
              }, wait * 1000);
            });
            if (!this.http) return J({ events: [], next: after });
            events = this.store.events(after, Number(q.get("limit") ?? 500));
          }
          return J({ events, next: events.at(-1)?.seq ?? after });
        }
        case "GET /v1/events/stream":
          return this.stream(Number(q.get("after") ?? req.headers.get("last-event-id") ?? 0));
        case "GET /v1/subscriptions":
          return J({ subscriptions: this.store.subscriptions().map((s) => ({ ...s, secret: undefined })) });
        case "POST /v1/subscriptions": {
          const b = (await req.json()) as { url?: string; types?: string[]; secret?: string; after?: number };
          if (!b.url || !/^https?:\/\//.test(b.url)) throw new SubmitError("url is required");
          const secret = b.secret ?? randomBytes(24).toString("base64url");
          const sub = this.store.subscribe(b.url, b.types ?? [], secret, b.after ?? this.store.seq());
          return J({ subscription: sub });
        }
        case "DELETE /v1/subscriptions":
          this.store.unsubscribe(Number(id()));
          return J({ ok: true });
      }
      return J({ error: `no route: ${route}` }, 404);
    } catch (e) {
      if (e instanceof SubmitError) return J({ error: e.message }, e.status);
      this.log(`error on ${incoming.method} ${path}: ${(e as Error).stack ?? e}`);
      return J({ error: "internal error" }, 500);
    }
  }

  /** Server-sent events, resumable with ?after= or Last-Event-ID. */
  private stream(after: number): Response {
    let cursor = after;
    let off = () => {};
    let keepalive: Timer | undefined;
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start: (ctl) => {
        const flush = () => {
          let batch: ChangeEvent[];
          try {
            batch = this.store.events(cursor, 500);
          } catch {
            return;
          }
          for (const ev of batch) {
            ctl.enqueue(enc.encode(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
            cursor = ev.seq;
          }
        };
        flush();
        off = this.store.onEvent(flush);
        keepalive = setInterval(() => ctl.enqueue(enc.encode(": keepalive\n\n")), SSE_KEEPALIVE_MS);
      },
      cancel: () => {
        off();
        clearInterval(keepalive);
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  }
}
