/**
 * Signed HTTP and host-signed run records. The server here is real; nothing needs tmux.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { specTempDir } from "../scripts/testkit";
import { KeyRing } from "../src/auth/keys";
import { NonceCache } from "../src/auth/nonce";
import { checkStored, readSuppliedPublicKey, sealRun, verifyRun } from "../src/auth/provenance";
import {
  HEADER_SIG,
  bodyHash,
  canonicalHttp,
  requestTarget,
  signHeaders,
  spkiBase64,
  spkiPem,
  verifyBytes,
  withinSkew,
} from "../src/auth/sign";
import { CnocServer } from "../src/server/server";
import { type TestKey, authedFetch, testCreds } from "./credentials";

const root = specTempDir("cnoc-auth-");
const creds = testCreds(root);
const quiet = () => {};
let server: CnocServer;

const job = (id: string) => `---\nid: ${id}\n---\nFROM proj\nHARNESS shell\nPROMPT true\n`;

beforeAll(async () => {
  server = await new CnocServer({
    dataDir: join(root, "data"),
    port: 0,
    trustDir: creds.trustDir,
    log: quiet,
  }).start();
});
afterAll(async () => {
  await server.stop();
});

async function at(offsetMs: number, nonce?: string, key: TestKey = creds.admin, keyId = key.id): Promise<Response> {
  const url = new URL("/v1/jobs", server.url);
  const body = new Uint8Array();
  const headers = signHeaders({
    method: "GET",
    target: requestTarget(url),
    body,
    keyId,
    privateKey: key.key,
    now: Date.now() + offsetMs,
    nonce,
  });
  return fetch(url, { headers });
}

test("the canonical request is the method, target, time, nonce and body hash", () => {
  const body = new TextEncoder().encode("hi");
  expect(canonicalHttp("get", "/v1/jobs?x=1", "10", "n", body)).toBe(
    `CNOC-HTTP/1\nGET\n/v1/jobs?x=1\n10\nn\n${bodyHash(body)}`,
  );
  expect(bodyHash(new Uint8Array())).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  const headers = signHeaders({
    method: "GET",
    target: "/v1/jobs",
    body: new Uint8Array(),
    keyId: creds.admin.id,
    privateKey: creds.admin.key,
    now: 1_700_000_000_000,
    nonce: "abcdefghijklmnopqrstuv",
  });
  const payload = canonicalHttp("GET", "/v1/jobs", "1700000000", "abcdefghijklmnopqrstuv", new Uint8Array());
  expect(verifyBytes(createPublicKey(creds.admin.key), payload, headers[HEADER_SIG] ?? "")).toBe(true);
});

test("the skew window is five minutes, inclusive", () => {
  const now = 1_700_000_000_000;
  const sec = 1_700_000_000;
  expect(withinSkew(now, sec - 300)).toBe(true);
  expect(withinSkew(now, sec + 300)).toBe(true);
  expect(withinSkew(now, sec - 301)).toBe(false);
  expect(withinSkew(now, sec + 301)).toBe(false);
});

test("health is open; a bearer token and a missing signature are refused", async () => {
  expect((await fetch(`${server.url}/v1/health`)).status).toBe(200);
  const bearer = await fetch(`${server.url}/v1/jobs`, { headers: { authorization: "Bearer nope" } });
  expect(bearer.status).toBe(401);
  expect((await bearer.json()).error).toBe("unauthorized");
});

test("an admin key is accepted and recorded as admin:<id>", async () => {
  const res = await authedFetch(server.url, "POST", "/v1/jobs", { jobs: [job("auth/admin")] }, creds.admin);
  expect(res.status).toBe(200);
  const events = (await (
    await authedFetch(server.url, "GET", "/v1/events?after=0", undefined, creds.admin)
  ).json()) as {
    events: Array<{ type: string; actor: string | null; job: string | null }>;
  };
  expect(events.events.find((e) => e.type === "job.submitted" && e.job === "auth/admin")?.actor).toBe("admin:tester");
});

test("a changed body, path or query fails the signature", async () => {
  const url = new URL("/v1/jobs", server.url);
  const raw = Buffer.from(JSON.stringify({ jobs: [job("auth/body")] }));
  const headers = signHeaders({
    method: "POST",
    target: requestTarget(url),
    body: raw,
    keyId: creds.admin.id,
    privateKey: creds.admin.key,
  });
  const flipped = Buffer.from(raw);
  flipped[0] = flipped[0] === 0x7b ? 0x5b : 0x7b;
  const body = await fetch(url, { method: "POST", headers, body: flipped });
  expect(body.status).toBe(401);
  expect((await body.json()).error).toBe("bad signature");

  const other = new URL("/v1/hosts", server.url);
  const path = await fetch(other, { method: "POST", headers, body: raw });
  expect(path.status).toBe(401);

  const signed = new URL("/v1/jobs?a=1&b=2", server.url);
  const queryHeaders = signHeaders({
    method: "GET",
    target: requestTarget(signed),
    body: new Uint8Array(),
    keyId: creds.admin.id,
    privateKey: creds.admin.key,
  });
  const swapped = new URL("/v1/jobs?b=2&a=1", server.url);
  expect((await fetch(swapped, { headers: queryHeaders })).status).toBe(401);
});

test("a timestamp 299 seconds off is accepted and 301 seconds off is not", async () => {
  expect((await at(-299_000)).status).toBe(200);
  expect((await at(299_000)).status).toBe(200);
  const early = await at(-301_000);
  const late = await at(301_000);
  expect(early.status).toBe(401);
  expect(late.status).toBe(401);
  expect((await early.json()).error).toBe("request is outside the allowed time window");
});

test("a nonce cannot be reused by the same key, and can be reused by another", async () => {
  const nonce = randomBytes(16).toString("base64url");
  expect((await at(0, nonce)).status).toBe(200);
  const again = await at(0, nonce);
  expect(again.status).toBe(401);
  expect((await again.json()).error).toBe("nonce already used");
  expect((await at(0, nonce, creds.submitter)).status).toBe(200);
});

test("an unknown key is refused", async () => {
  const res = await authedFetch(server.url, "GET", "/v1/jobs", undefined, creds.admin, "nobody");
  expect(res.status).toBe(401);
  expect((await res.json()).error).toBe("unknown key");
});

test("a submitter may read and run a template, and may not submit or administer", async () => {
  const text = "---\nid: lane\n---\nFROM proj\nHARNESS shell\nPROMPT true\n";
  expect((await authedFetch(server.url, "POST", "/v1/templates", { text }, creds.admin)).status).toBe(200);
  expect((await authedFetch(server.url, "POST", "/v1/template/run?ref=lane", {}, creds.submitter)).status).toBe(200);
  expect((await authedFetch(server.url, "GET", "/v1/hosts", undefined, creds.submitter)).status).toBe(200);
  const submit = await authedFetch(server.url, "POST", "/v1/jobs", { jobs: [job("auth/nope")] }, creds.submitter);
  expect(submit.status).toBe(403);
  expect((await submit.json()).error).toBe("a submitter key cannot do that");
  const add = await authedFetch(server.url, "POST", "/v1/templates", { text }, creds.submitter);
  expect(add.status).toBe(403);
  expect((await add.json()).error).toBe("admin key required");
  // The same key material in the submitter directory is a submitter, not an admin.
  const misplaced = join(root, "trust", "keys", "submitter", "placed.pub");
  writeFileSync(misplaced, creds.admin.pem);
  server.reloadTrust();
  const asSubmitter = await authedFetch(
    server.url,
    "POST",
    "/v1/host/approve?name=nope",
    undefined,
    creds.admin,
    "placed",
  );
  expect(asSubmitter.status).toBe(403);
  rmSync(misplaced);
  server.reloadTrust();
});

test("an approved host signs its own HTTP calls and is not an admin", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const host: TestKey = {
    id: "box",
    file: "",
    key: privateKey,
    pubB64: spkiBase64(privateKey),
    pem: "",
  };
  server.store.enroll("box", host.pubB64, true);
  const submitted = await authedFetch(server.url, "POST", "/v1/jobs", { jobs: [job("auth/host")] }, host, "host:box");
  expect(submitted.status).toBe(200);
  const events = (await (
    await authedFetch(server.url, "GET", "/v1/events?after=0", undefined, creds.admin)
  ).json()) as {
    events: Array<{ type: string; actor: string | null; job: string | null }>;
  };
  expect(events.events.find((e) => e.job === "auth/host")?.actor).toBe("host:box");
  expect(
    (await authedFetch(server.url, "POST", "/v1/host/drain?name=box&on=1", undefined, host, "host:box")).status,
  ).toBe(403);
});

test("the nonce cache expires with the skew window and does not drop a live nonce", () => {
  let now = 1_700_000_000_000;
  const cache = new NonceCache(undefined, 2, () => now);
  expect(cache.remember("a", "n1", 1_700_000_000, 300)).toBe("ok");
  expect(cache.remember("a", "n1", 1_700_000_000, 300)).toBe("replay");
  expect(cache.remember("a", "n2", 1_700_000_000, 300)).toBe("ok");
  expect(cache.remember("a", "n3", 1_700_000_000, 300)).toBe("full");
  now += 301_000;
  expect(cache.remember("a", "n1", Math.floor(now / 1000), 300)).toBe("ok");
});

test("a duplicate key id refuses to start", () => {
  const dup = join(root, "dup");
  const local = testCreds(dup, { admin: "once" });
  writeFileSync(join(dup, "trust", "keys", "submitter", "once.pub"), local.admin.pem);
  expect(() => new CnocServer({ dataDir: join(dup, "data"), port: 0, trustDir: dup, log: quiet })).toThrow(
    /duplicate key id once/,
  );
});

test("reload drops a revoked key, picks up a new one, and ignores a file that is not a key", async () => {
  const dir = join(root, "reload");
  const local = testCreds(dir, { admin: "old" });
  const logs: string[] = [];
  writeFileSync(join(dir, "trust", "keys", "admin", "notes.txt"), "hello");
  writeFileSync(join(dir, "trust", "keys", "admin", "bad.pub"), "not a key");
  const srv = await new CnocServer({
    dataDir: join(dir, "data"),
    port: 0,
    trustDir: dir,
    log: (l) => logs.push(l),
  }).start();
  try {
    expect(logs.some((l) => l.includes("skipping admin/notes.txt"))).toBe(true);
    expect(logs.some((l) => l.includes("skipping admin/bad.pub"))).toBe(true);
    expect((await authedFetch(srv.url, "GET", "/v1/jobs", undefined, local.admin)).status).toBe(200);
    rmSync(join(dir, "trust", "keys", "admin", "old.pub"));
    expect((await authedFetch(srv.url, "GET", "/v1/jobs", undefined, local.admin)).status).toBe(401);
    writeFileSync(join(dir, "trust", "keys", "admin", "newer.pub"), local.admin.pem);
    srv.reloadTrust();
    expect((await authedFetch(srv.url, "GET", "/v1/jobs", undefined, local.admin, "newer")).status).toBe(200);
    writeFileSync(join(dir, "trust", "keys", "submitter", "newer.pub"), local.admin.pem);
    srv.reloadTrust();
    expect(logs.some((l) => l.includes("duplicate key id newer"))).toBe(true);
    expect((await authedFetch(srv.url, "GET", "/v1/jobs", undefined, local.admin, "newer")).status).toBe(200);
  } finally {
    await srv.stop();
  }
});

test("a host signature verifies, and a tampered record or result does not", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pub = spkiBase64(privateKey);
  const results = [{ status: "done" as const, summary: "ok" }];
  const logs = [{ stage: 1, bytes: Buffer.from("scrollback") }];
  const sealed = sealRun(privateKey, {
    attempt: 7,
    job: "j",
    host: "h",
    outcome: "done",
    reason: "",
    started_at: 10,
    ended_at: 20,
    results,
    logs,
  });
  const end = { attempt: 7, outcome: "done" as const, reason: null, results, ...sealed };
  // What the server sees has been through JSON, the same as a WebSocket message.
  const wire = JSON.parse(JSON.stringify(end)) as typeof end;
  expect(verifyRun(pub, "h", "j", wire).ok).toBe(true);
  expect(verifyRun(pub, "h", "j", { ...wire, run: wire.run.replace("done", "failed") }).ok).toBe(false);
  expect(verifyRun(pub, "h", "j", { ...wire, results: [{ status: "failed", summary: "no" }] }).ok).toBe(false);
  const attempt = { id: 7, job: "j", host: "h", outcome: "done", reason: null, result: results };
  expect(checkStored(sealed.run, sealed.run_sig, pub, attempt).ok).toBe(true);
  expect(checkStored(sealed.run, sealed.run_sig, pub, { ...attempt, outcome: "failed" }).ok).toBe(false);
  expect(checkStored(`${sealed.run} `, sealed.run_sig, pub, attempt).ok).toBe(false);
});

test("cnoc verify --pubkey checks the supplied key, and a wrong or tampered record fails", async () => {
  const dir = join(root, "verify-cli");
  const local = testCreds(dir, { admin: "verifier" });
  const { privateKey } = generateKeyPairSync("ed25519");
  const hostPem = spkiPem(privateKey);
  const pubFile = join(dir, "host.pub");
  const wrongFile = join(dir, "wrong.pub");
  writeFileSync(pubFile, hostPem);
  writeFileSync(wrongFile, spkiPem(generateKeyPairSync("ed25519").privateKey));
  const srv = await new CnocServer({ dataDir: join(dir, "data"), port: 0, trustDir: dir, log: quiet }).start();
  const cli = (args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "verify", "prov/one", ...args], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        CNOC_URL: srv.url,
        CNOC_KEY: local.admin.file,
        CNOC_KEY_ID: local.admin.id,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
      ([out, err, code]) => ({ out, err, code }),
    );
  };
  try {
    srv.store.enroll("alpha", spkiBase64(privateKey), true);
    srv.store.submit([job("prov/one")], "admin:verifier");
    const att = srv.store.assign("prov/one", "alpha");
    srv.store.started(att.id, "alpha");
    const results = [{ status: "done" as const, summary: "ok" }];
    const sealed = sealRun(privateKey, {
      attempt: att.id,
      job: "prov/one",
      host: "alpha",
      outcome: "done",
      reason: "",
      started_at: 1,
      ended_at: 2,
      results,
      logs: [],
    });
    expect(
      srv.store.ended({ attempt: att.id, outcome: "done", reason: null, results, ...sealed }, "alpha", {
        payload: sealed.run,
        sig: sealed.run_sig,
      }),
    ).toBe("ok");
    expect(readSuppliedPublicKey(pubFile)).toContain("BEGIN PUBLIC KEY");
    expect(readSuppliedPublicKey(hostPem)).toBe(hostPem);

    const enrolled = await cli([]);
    expect(enrolled.code).toBe(0);
    expect(enrolled.out).toContain("signature ok");
    expect(enrolled.out).not.toContain("supplied key");

    const supplied = await cli(["--pubkey", pubFile]);
    expect(supplied.code).toBe(0);
    expect(supplied.out).toContain("signature ok (supplied key)");

    const inline = await cli(["--pubkey", spkiBase64(privateKey)]);
    expect(inline.code).toBe(0);

    const wrong = await cli(["--pubkey", wrongFile]);
    expect(wrong.code).toBe(1);
    expect(`${wrong.out}\n${wrong.err}`).toContain("bad signature");

    srv.store.db.run("UPDATE attempts SET provenance = provenance || ' ' WHERE id = ?", [att.id]);
    const tampered = await cli(["--pubkey", pubFile]);
    expect(tampered.code).toBe(1);
    expect(`${tampered.out}\n${tampered.err}`).toContain("bad signature");
  } finally {
    await srv.stop();
  }
});

test("pointing trustDir at a checkout finds trust/keys inside it", () => {
  const ring = new KeyRing(creds.trustDir, quiet);
  expect(ring.lookup("tester")?.role).toBe("admin");
  expect(ring.lookup("feeder")?.role).toBe("submitter");
  expect(ring.counts()).toEqual({ admin: 1, submitter: 1 });
});
