import { afterAll, beforeAll, expect, test } from "bun:test";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { specTempDir } from "../scripts/testkit";
import { Authenticator, Keyring } from "../src/server/auth";
import { CnocServer } from "../src/server/server";
import { HEADER, SKEW_MS, canonical, newKeyPair } from "../src/signing";
import { type TestKey, testTrust } from "./trust-fixture";

const NOW = 1_800_000_000_000;
const URL_ = "http://cnoc.test/v1/jobs?state=queued";
const trust = testTrust();
const submitter = trust.add("submitter", "feeder");
const quiet = () => {};

/** An authenticator on a fixed clock, with one approved host. */
const host = newKeyPair();
const hostDer = (pem: string) => createPublicKey(pem).export({ type: "spki", format: "der" }).toString("base64");
const make = (maxNonces?: number) =>
  new Authenticator(
    new Keyring(trust.dir, quiet),
    (name) => (name === "alpha" ? hostDer(host.publicPem) : null),
    () => NOW,
    maxNonces,
  );

function req(k: TestKey, opts: { method?: string; url?: string; body?: string; ts?: number } = {}): Request {
  const method = opts.method ?? "POST";
  const body = opts.body ?? '{"jobs":[]}';
  const headers = k.sign(method, opts.url ?? URL_, body, opts.ts ?? NOW);
  return new Request(opts.url ?? URL_, { method, headers, body: method === "GET" ? undefined : body });
}

test("a signed request names its key's role", async () => {
  const auth = make();
  expect(await auth.check(req(trust.admin))).toEqual({ ok: true, who: { role: "admin", actor: "test-admin" } });
  expect(await auth.check(req(submitter))).toEqual({ ok: true, who: { role: "submitter", actor: "feeder" } });
});

test("the route can still read the body after the check", async () => {
  const r = req(trust.admin, { body: '{"x":1}' });
  expect((await make().check(r)).ok).toBe(true);
  expect(await r.json()).toEqual({ x: 1 });
});

test("a changed body, path, query or method breaks the signature", async () => {
  const auth = make();
  const signed = trust.admin.sign("POST", URL_, '{"jobs":[]}', NOW);
  const send = (url: string, method: string, body?: string) =>
    auth.check(new Request(url, { method, headers: signed, body }));
  expect(await send(URL_, "POST", '{"jobs":["evil"]}')).toMatchObject({ ok: false, error: "bad signature" });
  expect(await send("http://cnoc.test/v1/templates?state=queued", "POST", '{"jobs":[]}')).toMatchObject({
    error: "bad signature",
  });
  expect(await send("http://cnoc.test/v1/jobs?state=done", "POST", '{"jobs":[]}')).toMatchObject({
    error: "bad signature",
  });
  expect(await send(URL_, "PUT", '{"jobs":[]}')).toMatchObject({ error: "bad signature" });
});

test("missing or malformed headers are refused", async () => {
  const auth = make();
  expect(await auth.check(new Request(URL_))).toMatchObject({ ok: false, status: 401, error: "unsigned request" });
  const h = { ...trust.admin.sign("GET", URL_, "", NOW), [HEADER.ts]: "soon" };
  expect(await auth.check(new Request(URL_, { headers: h }))).toMatchObject({ error: "malformed signature headers" });
  expect(await auth.check(new Request(URL_, { headers: { authorization: "Bearer x" } }))).toMatchObject({
    error: "unsigned request",
  });
});

test("the clock may be off by five minutes either way, inclusive, and no more", async () => {
  const auth = make();
  for (const ts of [NOW - SKEW_MS, NOW + SKEW_MS]) expect((await auth.check(req(trust.admin, { ts }))).ok).toBe(true);
  for (const ts of [NOW - SKEW_MS - 1, NOW + SKEW_MS + 1])
    expect(await auth.check(req(trust.admin, { ts }))).toMatchObject({
      ok: false,
      error: expect.stringMatching(/outside the allowed window/),
    });
});

test("a replayed request is refused; the same nonce from another key is not a replay", async () => {
  const auth = make();
  const nonce = "AAAAAAAAAAAAAAAAAAAAAA";
  const fixed = (k: TestKey) => {
    const c = canonical("GET", "/v1/jobs?state=queued", String(NOW), nonce, k.id, "");
    const headers = {
      [HEADER.key]: k.id,
      [HEADER.ts]: String(NOW),
      [HEADER.nonce]: nonce,
      [HEADER.sig]: sign(null, Buffer.from(c), k.key).toString("base64"),
    };
    return new Request(URL_, { headers });
  };
  expect((await auth.check(fixed(trust.admin))).ok).toBe(true);
  expect(await auth.check(fixed(trust.admin))).toMatchObject({ ok: false, status: 401, error: "replayed request" });
  expect((await auth.check(fixed(submitter))).ok).toBe(true);
});

test("a full replay cache refuses new requests instead of forgetting one", async () => {
  const auth = make(2);
  expect((await auth.check(req(trust.admin))).ok).toBe(true);
  expect((await auth.check(req(trust.admin))).ok).toBe(true);
  expect(await auth.check(req(trust.admin))).toMatchObject({ ok: false, status: 503 });
});

test("unknown keys are refused: not listed, under no role, or under two roles", async () => {
  const auth = make();
  const stranger = trust.add("admin", "stranger", false);
  expect(await auth.check(req(stranger))).toMatchObject({ ok: false, error: "unknown key stranger" });
  // Signed by a listed key's private half but claiming another id.
  const h = { ...trust.admin.sign("GET", URL_, "", NOW), [HEADER.key]: "feeder" };
  expect(await auth.check(new Request(URL_, { headers: h }))).toMatchObject({ error: "bad signature" });
  const other = trust.add("operator", "op");
  expect(await make().check(req(other))).toMatchObject({ error: "unknown key op" });
  const both = trust.add("admin", "both");
  mkdirSync(join(trust.dir, "keys", "submitter"), { recursive: true });
  writeFileSync(join(trust.dir, "keys", "submitter", "both.pub"), newKeyPair().publicPem);
  expect(await make().check(req(both))).toMatchObject({ error: "unknown key both" });
});

test("a reload drops a removed key and picks up a new one", async () => {
  const auth = make();
  const later = trust.add("submitter", "later", false);
  expect((await auth.check(req(later))).ok).toBe(false);
  const temp = trust.add("submitter", "temp");
  auth.keyring.reload();
  expect((await auth.check(req(temp))).ok).toBe(true);
  trust.remove("submitter", "temp");
  auth.keyring.reload();
  expect(await auth.check(req(temp))).toMatchObject({ ok: false, error: "unknown key temp" });
});

test("a host signs as host:<name> with its enrolled key, only while approved", async () => {
  const auth = make();
  const hostKey = createPrivateKey(host.privatePem);
  const signedAs = (id: string) => {
    const c = canonical("GET", "/v1/jobs?state=queued", String(NOW), "BBBBBBBBBBBBBBBBBBBBBB", id, "");
    return new Request(URL_, {
      headers: {
        [HEADER.key]: id,
        [HEADER.ts]: String(NOW),
        [HEADER.nonce]: "BBBBBBBBBBBBBBBBBBBBBB",
        [HEADER.sig]: sign(null, Buffer.from(c), hostKey).toString("base64"),
      },
    });
  };
  expect(await auth.check(signedAs("host:alpha"))).toEqual({ ok: true, who: { role: "host", actor: "host:alpha" } });
  expect(await auth.check(signedAs("host:beta"))).toMatchObject({ ok: false, error: "unknown key host:beta" });
});

let server: CnocServer;
beforeAll(async () => {
  server = await new CnocServer({
    trustDir: trust.dir,
    dataDir: specTempDir("cnoc-auth-"),
    port: 0,
    log: quiet,
  }).start();
});
afterAll(async () => {
  await server.stop();
});

test("the server: health is open, admin routes need an admin key, other routes any known key", async () => {
  const call = (k: TestKey | null, method: string, path: string, body?: string) =>
    fetch(`${server.url}${path}`, {
      method,
      headers: { ...(k ? k.sign(method, `${server.url}${path}`, body) : {}), "content-type": "application/json" },
      body,
    });
  expect((await call(null, "GET", "/v1/health")).status).toBe(200);
  expect((await call(null, "GET", "/v1/jobs")).status).toBe(401);
  const tpl = JSON.stringify({ text: "---\nid: t/x\n---\nFROM proj\nHARNESS shell\nPROMPT true\n" });
  const refused = await call(submitter, "POST", "/v1/templates", tpl);
  expect(refused.status).toBe(403);
  expect(((await refused.json()) as { error: string }).error).toBe("admin key required");
  expect((await call(submitter, "GET", "/v1/jobs")).status).toBe(200);
  expect((await call(trust.admin, "GET", "/v1/subscriptions")).status).toBe(200);
  expect((await call(submitter, "GET", "/v1/subscriptions")).status).toBe(403);
});

test("cnoc keygen writes a private key only it can read and will not replace one", async () => {
  const out = join(specTempDir("cnoc-keygen-"), "cfg", "cli.key");
  const run = () =>
    Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "keygen", "laptop", "--out", out], {
      env: { PATH: process.env.PATH ?? "" },
    });
  const first = run();
  expect(first.exitCode).toBe(0);
  expect(first.stdout.toString()).toContain("trust/keys/admin/laptop.pub");
  expect(statSync(out).mode & 0o777).toBe(0o600);
  expect(existsSync(`${out}.pub`)).toBe(true);
  const again = run();
  expect(again.exitCode).not.toBe(0);
  expect(again.stderr.toString()).toContain("not replacing a key");
});
