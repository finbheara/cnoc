/**
 * The limits of signed HTTP: what one key can use up, what a restart forgets, which keys
 * count, which routes exist, how large a body may be, and what happens to an attempt whose
 * run record does not verify. The server here is real; nothing needs tmux.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type KeyObject, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { specTempDir } from "../scripts/testkit";
import { NonceCache } from "../src/auth/nonce";
import { knownRoutes, refuse } from "../src/auth/roles";
import {
  MAX_BODY_BYTES,
  loadPrivateKey,
  loadPublicKey,
  requestTarget,
  signHeaders,
  spkiBase64,
  verifyBytes,
} from "../src/auth/sign";
import { PROTOCOL } from "../src/protocol";
import { CnocServer } from "../src/server/server";
import { authedFetch, testCreds } from "./credentials";

const root = specTempDir("cnoc-auth-limits-");
const quiet = () => {};

const job = (id: string) => `---\nid: ${id}\n---\nFROM proj\nHARNESS shell\nPROMPT true\n`;
const spki = (key: KeyObject) => key.export({ type: "spki", format: "pem" }).toString();
const spkiDer = (key: KeyObject) => key.export({ type: "spki", format: "der" }).toString("base64");

test("a key that fills its nonce budget is refused alone", () => {
  const cache = new NonceCache(undefined, 2, () => 1_700_000_000_000);
  expect(cache.remember("greedy", "n1", 1_700_000_000, 300)).toBe("ok");
  expect(cache.remember("greedy", "n2", 1_700_000_000, 300)).toBe("ok");
  expect(cache.remember("greedy", "n3", 1_700_000_000, 300)).toBe("full");
  // Another key still has all of its own, and can even use the nonces the first one spent.
  expect(cache.remember("other", "n1", 1_700_000_000, 300)).toBe("ok");
  expect(cache.remember("other", "n2", 1_700_000_000, 300)).toBe("ok");
  // Refusing did not make room: nothing live was dropped.
  expect(cache.remember("greedy", "n1", 1_700_000_000, 300)).toBe("replay");
});

test("a nonce is still spent after the database is closed and opened again", () => {
  const file = join(root, "nonces.db");
  const now = () => 1_700_000_000_000;
  const first = new Database(file, { create: true });
  expect(new NonceCache(first, 8, now).remember("a", "n1", 1_700_000_000, 300)).toBe("ok");
  first.close();
  const second = new Database(file);
  try {
    const cache = new NonceCache(second, 8, now);
    expect(cache.remember("a", "n1", 1_700_000_000, 300)).toBe("replay");
    expect(cache.remember("a", "n2", 1_700_000_000, 300)).toBe("ok");
  } finally {
    second.close();
  }
});

test("a request replayed after the server restarts is refused", async () => {
  const dir = join(root, "restart");
  const creds = testCreds(dir);
  const options = { dataDir: join(dir, "data"), port: 0, trustDir: creds.trustDir, log: quiet };
  const send = (srv: CnocServer, headers: Record<string, string>) => fetch(new URL("/v1/jobs", srv.url), { headers });
  const headers = signHeaders({
    method: "GET",
    target: "/v1/jobs",
    body: new Uint8Array(),
    keyId: creds.admin.id,
    privateKey: creds.admin.key,
  });

  const before = await new CnocServer(options).start();
  try {
    expect((await send(before, headers)).status).toBe(200);
  } finally {
    await before.stop();
  }
  const after = await new CnocServer(options).start();
  try {
    const replayed = await send(after, headers);
    expect(replayed.status).toBe(401);
    expect((await replayed.json()).error).toBe("nonce already used");
    expect((await authedFetch(after.url, "GET", "/v1/jobs", undefined, creds.admin)).status).toBe(200);
  } finally {
    await after.stop();
  }
});

test("only the allowed algorithms are keys", async () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const p256 = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const mldsa44 = generateKeyPairSync("ml-dsa-44");
  const x25519 = generateKeyPairSync("x25519");
  // This OpenSSL may not offer secp256k1. When it does, the key is refused like P-256.
  // When it does not, the SPKI cannot be read, and the key is still refused.
  let k256: { privateKey: KeyObject; publicKey: KeyObject } | undefined;
  try {
    k256 = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  } catch {
    const der =
      "MFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAEtbhd8ktyfOoq7DFQ420hxOZIgCbVyf/bC2+oM42OwCSnTw41o/5gVQPxf8rwExLMLZYoLsqPdk2l4jvnzQ6FRA==";
    expect(() => loadPublicKey(der)).toThrow();
  }
  for (const pair of [rsa, p256, mldsa44, x25519, ...(k256 ? [k256] : [])]) {
    expect(() => loadPublicKey(spki(pair.publicKey))).toThrow(/is not allowed/);
    expect(() => loadPublicKey(spkiDer(pair.publicKey))).toThrow(/is not allowed/);
    expect(() => loadPrivateKey(pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString())).toThrow(
      /is not allowed/,
    );
    // A signature its own key would vouch for is still not one this server takes.
    // X25519 cannot sign at all; the others can, and verifyBytes still refuses them.
    if (pair.privateKey.asymmetricKeyType !== "x25519") {
      const made = sign(null, Buffer.from("x"), pair.privateKey).toString("base64");
      expect(verifyBytes(pair.publicKey, "x", made)).toBe(false);
    } else {
      expect(verifyBytes(pair.publicKey, "x", "AA==")).toBe(false);
    }
  }

  const dir = join(root, "kinds");
  const creds = testCreds(dir);
  writeFileSync(join(dir, "trust", "keys", "admin", "rsa.pub"), spki(rsa.publicKey));
  writeFileSync(join(dir, "trust", "keys", "admin", "p256.pub"), spki(p256.publicKey));
  writeFileSync(join(dir, "trust", "keys", "admin", "mldsa44.pub"), spki(mldsa44.publicKey));
  const logs: string[] = [];
  const srv = await new CnocServer({
    dataDir: join(dir, "data"),
    port: 0,
    trustDir: creds.trustDir,
    log: (l) => logs.push(l),
  }).start();
  try {
    expect(logs.some((l) => l.includes("skipping admin/rsa.pub:") && l.includes("is not allowed"))).toBe(true);
    expect(logs.some((l) => l.includes("skipping admin/p256.pub:") && l.includes("is not allowed"))).toBe(true);
    expect(logs.some((l) => l.includes("skipping admin/mldsa44.pub:") && l.includes("is not allowed"))).toBe(true);
    expect(srv.auth.counts()).toEqual({ admin: 1, submitter: 1 });
    for (const id of ["rsa", "p256", "mldsa44"]) {
      const url = new URL("/v1/jobs", srv.url);
      // The key was not loaded, so the request is refused before any signature is checked.
      const res = await fetch(url, {
        headers: {
          "x-cnoc-key": id,
          "x-cnoc-ts": String(Math.floor(Date.now() / 1000)),
          "x-cnoc-nonce": "abcdefghijklmnopqrstuv",
          "x-cnoc-sig": "AA==",
        },
      });
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe("unknown key");
    }
    expect(() =>
      signHeaders({
        method: "GET",
        target: "/v1/jobs",
        body: new Uint8Array(),
        keyId: "rsa",
        privateKey: rsa.privateKey,
      }),
    ).toThrow(/is not allowed/);
  } finally {
    await srv.stop();
  }
});

test("every route the server answers is listed with its roles, and nothing else is a route", async () => {
  const source = readFileSync(join(import.meta.dir, "..", "src", "server", "server.ts"), "utf8");
  const served = [...source.matchAll(/case "((?:GET|POST|PUT|PATCH|DELETE) \/v1\/[^"]+)"/g)].map((m) => m[1]);
  expect(served.length).toBeGreaterThan(0);
  expect([...served].sort()).toEqual(knownRoutes().sort());

  for (const role of ["admin", "submitter", "host"] as const)
    expect(() => refuse(role, "POST /v1/not-yet-listed")).toThrow("no route: POST /v1/not-yet-listed");
  expect(() => refuse("submitter", "POST /v1/jobs")).toThrow("a submitter key cannot do that");
  expect(() => refuse("host", "POST /v1/host/approve")).toThrow("admin key required");
  expect(() => refuse("host", "POST /v1/jobs")).not.toThrow();

  const dir = join(root, "routes");
  const creds = testCreds(dir);
  const srv = await new CnocServer({
    dataDir: join(dir, "data"),
    port: 0,
    trustDir: creds.trustDir,
    log: quiet,
  }).start();
  try {
    for (const key of [creds.admin, creds.submitter]) {
      const res = await authedFetch(srv.url, "POST", "/v1/not-yet-listed", {}, key);
      expect(res.status).toBe(404);
    }
  } finally {
    await srv.stop();
  }
});

test("a body over the limit is refused, and a caller with no key is refused before its body counts", async () => {
  const dir = join(root, "body");
  const creds = testCreds(dir);
  const srv = await new CnocServer({
    dataDir: join(dir, "data"),
    port: 0,
    trustDir: creds.trustDir,
    log: quiet,
  }).start();
  try {
    const atLimit = "x".repeat(MAX_BODY_BYTES);
    const fits = await authedFetch(srv.url, "POST", "/v1/jobs", atLimit, creds.admin);
    // Read and parsed: it is refused for what it says, not for its size.
    expect(fits.status).toBe(400);
    const over = await authedFetch(srv.url, "POST", "/v1/jobs", `${atLimit}x`, creds.admin);
    expect(over.status).toBe(413);
    const unsigned = await fetch(new URL("/v1/jobs", srv.url), { method: "POST", body: "x".repeat(64 * 1024) });
    expect(unsigned.status).toBe(401);
    expect((await authedFetch(srv.url, "POST", "/v1/jobs", job("body/ok"), creds.admin)).status).toBe(200);
  } finally {
    await srv.stop();
  }
});

test("an attempt whose run record does not verify still ends, without a stored record", async () => {
  const dir = join(root, "unsigned");
  const creds = testCreds(dir);
  const logs: string[] = [];
  const srv = await new CnocServer({
    dataDir: join(dir, "data"),
    port: 0,
    trustDir: creds.trustDir,
    openEnrollment: true,
    log: (l) => logs.push(l),
    version: "v-now",
  }).start();
  const { privateKey } = generateKeyPairSync("ed25519");
  const ws = new WebSocket(`${srv.url.replace(/^http/, "ws")}/v1/client`);
  try {
    // A host as an older client would be: it reports the end of its attempt with no run record.
    const acked = new Promise<number>((resolve, reject) => {
      ws.onclose = () => reject(new Error("closed before the ack"));
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { t: string; nonce?: string; attempt?: number };
        const say = (m: unknown) => ws.send(JSON.stringify(m));
        if (msg.t === "challenge") {
          const sig = sign(null, Buffer.from(`cnoc-hello\nbox\n${msg.nonce}`), privateKey).toString("base64");
          say({ t: "hello", name: "box", pubkey: spkiBase64(privateKey), sig, protocol: PROTOCOL, version: "v-now" });
        } else if (msg.t === "welcome") {
          const features = ["project/proj", "harness/shell"];
          say({ t: "sync", capacity: { slots: 1 }, features, running: [], ended: [] });
          void authedFetch(srv.url, "POST", "/v1/jobs", job("unsigned/1"), creds.admin);
        } else if (msg.t === "assign") {
          say({ t: "started", attempt: msg.attempt });
          say({ t: "ended", attempt: msg.attempt, outcome: "done", reason: null, results: [] });
        } else if (msg.t === "ack") resolve(msg.attempt as number);
      };
    });
    const attempt = await acked;
    const row = srv.store.attempt(attempt);
    expect(row).toMatchObject({ state: "ended", outcome: "done", provenance: null, provenance_sig: null });
    expect(srv.store.job("unsigned/1")?.state).toBe("done");
    expect(srv.store.openAttempts("box")).toEqual([]);
    expect(logs).toContain(`run record from box for attempt ${attempt} not stored: missing run signature`);
  } finally {
    ws.onclose = null;
    ws.close();
    await srv.stop();
  }
});

test("during a cutover the CLI sends the old token as well as the signature, so either server takes it", async () => {
  const dir = join(root, "cutover");
  const creds = testCreds(dir);
  const cli = (env: Record<string, string>) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "queue", "--json"], {
      // Its own home, so no cli.json of the person running the tests is read.
      env: { PATH: process.env.PATH ?? "", HOME: dir, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return Promise.all([new Response(proc.stderr).text(), proc.exited]).then(([err, code]) => ({ err, code }));
  };
  const key = { CNOC_KEY: creds.admin.file, CNOC_KEY_ID: creds.admin.id };

  // A server from before signed requests: it knows one token and has never heard of the signature headers.
  const seen: Headers[] = [];
  const old = Bun.serve({
    port: 0,
    fetch: (req) => {
      seen.push(req.headers);
      const ok = req.headers.get("authorization") === "Bearer old-token";
      return Response.json(ok ? { jobs: [] } : { error: "unauthorized" }, { status: ok ? 200 : 401 });
    },
  });
  const upgraded = await new CnocServer({
    dataDir: join(dir, "data"),
    port: 0,
    trustDir: creds.trustDir,
    log: quiet,
  }).start();
  try {
    const oldUrl = `http://127.0.0.1:${old.port}`;
    expect((await cli({ CNOC_URL: oldUrl, CNOC_TOKEN: "old-token", ...key })).code).toBe(0);
    expect(seen.at(-1)?.get("x-cnoc-sig")).toBeTruthy();
    expect((await cli({ CNOC_URL: oldUrl, CNOC_TOKEN: "old-token" })).code).toBe(0);
    expect(seen.at(-1)?.get("x-cnoc-sig")).toBeNull();

    expect((await cli({ CNOC_URL: upgraded.url, CNOC_TOKEN: "old-token", ...key })).code).toBe(0);
    expect((await cli({ CNOC_URL: upgraded.url, ...key })).code).toBe(0);
    const tokenOnly = await cli({ CNOC_URL: upgraded.url, CNOC_TOKEN: "old-token" });
    expect(tokenOnly.code).not.toBe(0);
    expect(tokenOnly.err).toContain("this server no longer accepts a token");
    const nothing = await cli({ CNOC_URL: upgraded.url });
    expect(nothing.err).toContain("no credentials");
  } finally {
    await old.stop(true);
    await upgraded.stop();
  }
});
