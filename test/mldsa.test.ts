/**
 * ML-DSA beside Ed25519: each allowed algorithm signs and verifies, a disallowed key
 * does not, an old Ed25519 run record still checks out, and the algorithm comes from
 * the key rather than from the record.
 */
import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { specTempDir } from "../scripts/testkit";
import { checkStored, sealRun, verifyRun } from "../src/auth/provenance";
import {
  ALLOWED_ALGS,
  canonicalHttp,
  generateSigningKey,
  keyAlg,
  loadPublicKey,
  requestTarget,
  signBytes,
  signHeaders,
  spkiBase64,
  spkiPem,
  verifyBytes,
} from "../src/auth/sign";
import { CnocServer } from "../src/server/server";
import { type TestKey, authedFetch, testCreds } from "./credentials";

const root = specTempDir("cnoc-mldsa-");
const quiet = () => {};
const job = (id: string) => `---\nid: ${id}\n---\nFROM proj\nHARNESS shell\nPROMPT true\n`;

function pair(alg: (typeof ALLOWED_ALGS)[number]): TestKey {
  const { privateKey } = generateSigningKey(alg);
  return {
    id: alg,
    file: "",
    key: privateKey,
    pubB64: spkiBase64(privateKey),
    pem: spkiPem(privateKey),
  };
}

test("each allowed algorithm signs and verifies, and a signature of the wrong length does not", () => {
  for (const alg of ALLOWED_ALGS) {
    const key = pair(alg);
    expect(keyAlg(loadPublicKey(key.pem))).toBe(alg);
    const headers = signHeaders({
      method: "GET",
      target: "/v1/jobs",
      body: new Uint8Array(),
      keyId: "k",
      privateKey: key.key,
    });
    const payload = canonicalHttp(
      "GET",
      "/v1/jobs",
      headers["x-cnoc-ts"] ?? "",
      headers["x-cnoc-nonce"] ?? "",
      new Uint8Array(),
    );
    expect(verifyBytes(key.key, payload, headers["x-cnoc-sig"] ?? "")).toBe(true);
    // An Ed25519-sized signature is not an ML-DSA signature, and the reverse.
    const short = Buffer.alloc(alg === "ed25519" ? 3309 : 64).toString("base64");
    expect(verifyBytes(key.key, payload, short)).toBe(false);
  }
});

test("an Ed25519 key and an ML-DSA key are both accepted by one server", async () => {
  const dir = join(root, "mixed");
  const creds = testCreds(dir);
  const mldsa = pair("ml-dsa-65");
  const strong = pair("ml-dsa-87");
  const p384 = pair("ecdsa-p384");
  mkdirSync(join(dir, "trust", "keys", "admin"), { recursive: true });
  writeFileSync(join(dir, "trust", "keys", "admin", "mldsa.pub"), mldsa.pem);
  writeFileSync(join(dir, "trust", "keys", "submitter", "strong.pub"), strong.pem);
  writeFileSync(join(dir, "trust", "keys", "submitter", "p384.pub"), p384.pem);
  const srv = await new CnocServer({
    dataDir: join(dir, "data"),
    port: 0,
    trustDir: creds.trustDir,
    log: quiet,
  }).start();
  try {
    expect((await authedFetch(srv.url, "GET", "/v1/jobs", undefined, creds.admin)).status).toBe(200);
    expect((await authedFetch(srv.url, "GET", "/v1/jobs", undefined, mldsa, "mldsa")).status).toBe(200);
    expect((await authedFetch(srv.url, "GET", "/v1/jobs", undefined, strong, "strong")).status).toBe(200);
    expect((await authedFetch(srv.url, "GET", "/v1/jobs", undefined, p384, "p384")).status).toBe(200);
    // The ML-DSA signature is several kilobytes of base64 and still fits in the request headers.
    const url = new URL("/v1/jobs", srv.url);
    const headers = signHeaders({
      method: "GET",
      target: requestTarget(url),
      body: new Uint8Array(),
      keyId: "strong",
      privateKey: strong.key,
    });
    expect((headers["x-cnoc-sig"] ?? "").length).toBeGreaterThan(6000);
    expect((await fetch(url, { headers })).status).toBe(200);
  } finally {
    await srv.stop();
  }
});

test("an old Ed25519 run record still verifies, with and without --pubkey", async () => {
  const dir = join(root, "legacy");
  const creds = testCreds(dir, { admin: "verifier" });
  const { privateKey } = generateKeyPairSync("ed25519");
  const pubFile = join(dir, "host.pub");
  writeFileSync(pubFile, spkiPem(privateKey));
  const srv = await new CnocServer({
    dataDir: join(dir, "data"),
    port: 0,
    trustDir: creds.trustDir,
    log: quiet,
  }).start();
  try {
    srv.store.enroll("alpha", spkiBase64(privateKey), true);
    srv.store.submit([job("legacy/one")], "admin:verifier");
    const att = srv.store.assign("legacy/one", "alpha");
    srv.store.started(att.id, "alpha");
    const results = [{ status: "done" as const, summary: "ok" }];
    // The record as it was sealed before ML-DSA: no algorithm field.
    const run = JSON.stringify({
      v: 1,
      attempt: att.id,
      job: "legacy/one",
      host: "alpha",
      outcome: "done",
      reason: "",
      started_at: 1,
      ended_at: 2,
      results_sha256: new Bun.CryptoHasher("sha256").update(JSON.stringify(results)).digest("hex"),
      log_sha256: new Bun.CryptoHasher("sha256").digest("hex"),
    });
    const run_sig = sign(null, Buffer.from(run), privateKey).toString("base64");
    expect(
      srv.store.ended({ attempt: att.id, outcome: "done", reason: null, results, run, run_sig }, "alpha", {
        payload: run,
        sig: run_sig,
      }),
    ).toBe("ok");
    expect(
      verifyRun(spkiBase64(privateKey), "alpha", "legacy/one", {
        attempt: att.id,
        outcome: "done",
        reason: null,
        results,
        run,
        run_sig,
      }).ok,
    ).toBe(true);

    const cli = (args: string[]) => {
      const proc = Bun.spawn(
        [process.execPath, join(import.meta.dir, "../src/cli.ts"), "verify", "legacy/one", ...args],
        {
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            CNOC_URL: srv.url,
            CNOC_KEY: creds.admin.file,
            CNOC_KEY_ID: creds.admin.id,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
        ([out, err, code]) => ({ out, err, code }),
      );
    };
    const enrolled = await cli([]);
    expect(enrolled.code).toBe(0);
    expect(enrolled.out).toContain("signature ok");
    const pinned = await cli(["--pubkey", pubFile]);
    expect(pinned.code).toBe(0);
    expect(pinned.out).toContain("signature ok (supplied key)");
  } finally {
    await srv.stop();
  }
});

test("a tampered ML-DSA record fails, and a record cannot name another algorithm", () => {
  const host = pair("ml-dsa-65");
  const other = pair("ed25519");
  const results = [{ status: "done" as const, summary: "ok" }];
  const sealed = sealRun(host.key, {
    attempt: 3,
    job: "j",
    host: "h",
    outcome: "done",
    reason: "",
    started_at: 1,
    ended_at: 2,
    results,
    logs: [],
  });
  expect(sealed.run).toContain('"alg":"ml-dsa-65"');
  const end = { attempt: 3, outcome: "done" as const, reason: null, results, ...sealed };
  expect(verifyRun(host.pubB64, "h", "j", end).ok).toBe(true);
  expect(verifyRun(host.pubB64, "h", "j", { ...end, run: end.run.replace("done", "failed") }).ok).toBe(false);

  // Rewriting the algorithm breaks the signature, because the algorithm is inside the signed bytes.
  const downgraded = end.run.replace('"alg":"ml-dsa-65"', '"alg":"ed25519"');
  expect(verifyRun(host.pubB64, "h", "j", { ...end, run: downgraded }).ok).toBe(false);
  // And the same signature is not accepted under an Ed25519 key.
  expect(verifyRun(other.pubB64, "h", "j", end).ok).toBe(false);
  const attempt = { id: 3, job: "j", host: "h", outcome: "done", reason: null, result: results };
  expect(checkStored(sealed.run, sealed.run_sig, host.pubB64, attempt).ok).toBe(true);
  expect(checkStored(downgraded, sealed.run_sig, host.pubB64, attempt).ok).toBe(false);
});

test("ECDSA is pinned to the curve's hash and to IEEE P1363", () => {
  const msg = "cnoc";
  for (const [alg, hash, other] of [
    ["ecdsa-p384", "sha384", "sha512"],
    ["ecdsa-p521", "sha512", "sha384"],
  ] as const) {
    const key = pair(alg);
    const good = signBytes(key.key, msg).toString("base64");
    expect(verifyBytes(key.key, msg, good)).toBe(true);
    // The other curve's hash does not verify, even with the right key.
    const wrongHash = sign(other, Buffer.from(msg), { key: key.key, dsaEncoding: "ieee-p1363" }).toString("base64");
    expect(verifyBytes(key.key, msg, wrongHash)).toBe(false);
    // DER is a different encoding and a different length, and is refused.
    const der = sign(hash, Buffer.from(msg), { key: key.key, dsaEncoding: "der" }).toString("base64");
    expect(verifyBytes(key.key, msg, der)).toBe(false);
    // A P-384 signature is not a P-521 signature.
    const flipped = pair(alg === "ecdsa-p384" ? "ecdsa-p521" : "ecdsa-p384");
    expect(verifyBytes(flipped.key, msg, good)).toBe(false);
    // A sealed record names the curve, not the OpenSSL type `ec`.
    const sealed = sealRun(key.key, {
      attempt: 1,
      job: "j",
      host: "h",
      outcome: "done",
      reason: "",
      started_at: 1,
      ended_at: 2,
      results: [],
      logs: [],
    });
    expect(sealed.run).toContain(`"alg":"${alg}"`);
    const end = { attempt: 1, outcome: "done" as const, reason: null, results: [], ...sealed };
    expect(verifyRun(key.pubB64, "h", "j", end).ok).toBe(true);
    expect(
      checkStored(sealed.run, sealed.run_sig, key.pubB64, {
        id: 1,
        job: "j",
        host: "h",
        outcome: "done",
        reason: null,
        result: [],
      }).ok,
    ).toBe(true);
  }
});

test("keygen defaults to ml-dsa-65, and --alg ed25519 warns", async () => {
  const dir = join(root, "keygen");
  mkdirSync(dir, { recursive: true });
  const run = (args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "keygen", ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: dir },
      stdout: "pipe",
      stderr: "pipe",
    });
    return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
      ([out, err, code]) => ({ out, err, code }),
    );
  };
  const fresh = await run(["--id", "new", "--out", join(dir, "new.key")]);
  expect(fresh.code).toBe(0);
  expect(fresh.out).toContain("algorithm: ml-dsa-65");
  expect(fresh.err).not.toContain("deprecated");
  const old = await run(["--id", "old", "--alg", "ed25519", "--out", join(dir, "old.key")]);
  expect(old.code).toBe(0);
  expect(old.out).toContain("algorithm: ed25519");
  expect(old.err).toContain("deprecated");
  const bad = await run(["--id", "bad", "--alg", "ml-dsa-44", "--out", join(dir, "bad.key")]);
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("--alg must be");
  const curve = await run(["--id", "p384", "--alg", "ecdsa-p384", "--out", join(dir, "p384.key")]);
  expect(curve.code).toBe(0);
  expect(curve.out).toContain("algorithm: ecdsa-p384");
  expect(curve.err).not.toContain("deprecated");
});
