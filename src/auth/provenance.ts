/**
 * What a host attests when an attempt finishes, and the check the server and
 * `cnoc verify` both run.
 *
 * The signed bytes are one JSON object (`v` is 1) produced by `canonicalRun`.
 * The server does not have the scrollback, so `log_sha256` is the host's word,
 * covered by the signature. `results_sha256` is checked against the results
 * the host sent. `cnoc verify` checks the signature again with the host's
 * enrolled public key, and that the stored record still matches the attempt.
 */
import { type KeyObject, createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AttemptEnd } from "../protocol";
import { allowedKey, isAlg, keyAlg, loadPublicKey, signBytes, verifyBytes } from "./sign";

export interface RunRecord {
  attempt: number;
  job: string;
  host: string;
  outcome: string;
  reason: string;
  started_at: number | null;
  ended_at: number;
  results_sha256: string;
  log_sha256: string;
  /**
   * Algorithm of the key that signed this record. Absent on records sealed before
   * ML-DSA; those still verify, with the algorithm taken from the key.
   */
  alg?: string;
}

/** Attempts the server closes itself, which no host signature can cover. */
export const SERVER_CLOSED = new Set(["abandoned", "lost-by-host"]);

export function resultsDigest(results: unknown): string {
  return createHash("sha256").update(JSON.stringify(results)).digest("hex");
}

/** Scrollback the host saved, one file per stage. Stages with no file are absent. */
export function logsDigest(logs: Array<{ stage: number; bytes: Uint8Array }>): string {
  const h = createHash("sha256");
  for (const f of [...logs].sort((a, b) => a.stage - b.stage)) {
    h.update(`${f.stage}\n`);
    h.update(f.bytes);
    h.update("\n");
  }
  return h.digest("hex");
}

export function canonicalRun(r: RunRecord): string {
  return JSON.stringify({
    v: 1,
    attempt: r.attempt,
    job: r.job,
    host: r.host,
    outcome: r.outcome,
    reason: r.reason,
    started_at: r.started_at,
    ended_at: r.ended_at,
    results_sha256: r.results_sha256,
    log_sha256: r.log_sha256,
    ...(r.alg ? { alg: r.alg } : {}),
  });
}

export function parseRun(payload: string): RunRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1) return null;
  if (typeof r.attempt !== "number" || !Number.isInteger(r.attempt)) return null;
  if (typeof r.job !== "string" || typeof r.host !== "string") return null;
  if (typeof r.outcome !== "string" || typeof r.reason !== "string") return null;
  if (!(r.started_at === null || typeof r.started_at === "number")) return null;
  if (typeof r.ended_at !== "number") return null;
  if (typeof r.results_sha256 !== "string" || typeof r.log_sha256 !== "string") return null;
  if (r.alg !== undefined && (typeof r.alg !== "string" || !isAlg(r.alg))) return null;
  return {
    attempt: r.attempt,
    job: r.job,
    host: r.host,
    outcome: r.outcome,
    reason: r.reason,
    started_at: r.started_at,
    ended_at: r.ended_at,
    results_sha256: r.results_sha256,
    log_sha256: r.log_sha256,
    ...(typeof r.alg === "string" ? { alg: r.alg } : {}),
  };
}

export function sealRun(
  privateKey: KeyObject,
  input: Omit<RunRecord, "results_sha256" | "log_sha256"> & {
    results: unknown;
    logs: Array<{ stage: number; bytes: Uint8Array }>;
  },
): { run: string; run_sig: string } {
  const key = allowedKey(privateKey);
  const run = canonicalRun({
    attempt: input.attempt,
    job: input.job,
    host: input.host,
    outcome: input.outcome,
    reason: input.reason,
    started_at: input.started_at,
    ended_at: input.ended_at,
    results_sha256: resultsDigest(input.results),
    log_sha256: logsDigest(input.logs),
    alg: keyAlg(key),
  });
  return { run, run_sig: signBytes(key, run).toString("base64") };
}

export type ProvenanceOk = { ok: true; payload: string; sig: string };
export type ProvenanceNo = { ok: false; reason: string };

/** The server's check before it records an `ended` message. */
export function verifyRun(pubkey: string, host: string, job: string, end: AttemptEnd): ProvenanceOk | ProvenanceNo {
  if (!end.run || !end.run_sig) return { ok: false, reason: "missing run signature" };
  let key: KeyObject;
  try {
    key = loadPublicKey(pubkey);
  } catch {
    return { ok: false, reason: "host public key is unreadable" };
  }
  if (!verifyBytes(key, end.run, end.run_sig)) return { ok: false, reason: "bad run signature" };
  const rec = parseRun(end.run);
  if (!rec) return { ok: false, reason: "run record is not CNOC-RUN/1" };
  if (rec.alg !== undefined && rec.alg !== keyAlg(key))
    return { ok: false, reason: "algorithm does not match the key" };
  if (rec.host !== host || rec.job !== job || rec.attempt !== end.attempt)
    return { ok: false, reason: "run record does not match the attempt" };
  if (rec.outcome !== end.outcome || rec.reason !== (end.reason ?? ""))
    return { ok: false, reason: "run record does not match the outcome" };
  if (rec.results_sha256 !== resultsDigest(end.results))
    return { ok: false, reason: "results do not match the signed hash" };
  return { ok: true, payload: end.run, sig: end.run_sig };
}

/**
 * The value of `cnoc verify --pubkey`. A path that exists is read (`~/` expanded); the
 * file is PEM or base64 SPKI. Otherwise the value is the key text itself, which may
 * contain slashes because base64 does. A missing path is an error, so a typo is not
 * reported as a bad signature.
 */
export function readSuppliedPublicKey(spec: string): string {
  const path = spec === "~" ? homedir() : spec.startsWith("~/") ? join(homedir(), spec.slice(2)) : spec;
  if (isFile(path)) {
    const text = readFileSync(path, "utf8");
    try {
      loadPublicKey(text);
    } catch {
      throw new Error(`${path} is not a public key`);
    }
    return text;
  }
  try {
    loadPublicKey(spec);
    return spec;
  } catch {
    const pathLike =
      spec.startsWith("~") ||
      spec.startsWith("/") ||
      spec.startsWith("./") ||
      spec.startsWith("../") ||
      spec.endsWith(".pub") ||
      spec.endsWith(".pem");
    throw new Error(pathLike ? `no such public key file: ${spec}` : `not a public key: ${spec}`);
  }
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/** `cnoc verify`: the signature, then that the stored record still describes this attempt. */
export function checkStored(
  payload: string,
  sig: string,
  pubkey: string,
  attempt: { id: number; job: string; host: string; outcome: string | null; reason: string | null; result?: unknown },
): { ok: true } | { ok: false; reason: string } {
  let key: KeyObject;
  try {
    key = loadPublicKey(pubkey);
  } catch {
    return { ok: false, reason: "host public key is unreadable" };
  }
  if (!verifyBytes(key, payload, sig)) return { ok: false, reason: "bad signature" };
  const rec = parseRun(payload);
  if (!rec) return { ok: false, reason: "run record is not CNOC-RUN/1" };
  // The algorithm is the key's. A record that names another one is refused even
  // if the signature bytes happen to check out.
  if (rec.alg !== undefined && rec.alg !== keyAlg(key))
    return { ok: false, reason: "algorithm does not match the key" };
  if (rec.attempt !== attempt.id || rec.job !== attempt.job || rec.host !== attempt.host)
    return { ok: false, reason: "run record does not match the attempt" };
  if (rec.outcome !== (attempt.outcome ?? "") || rec.reason !== (attempt.reason ?? ""))
    return { ok: false, reason: "run record does not match the outcome" };
  if (attempt.result !== undefined && rec.results_sha256 !== resultsDigest(attempt.result))
    return { ok: false, reason: "results do not match the signed hash" };
  return { ok: true };
}

export function describeAttempt(
  a: {
    id: number;
    job: string;
    host: string;
    state: string;
    outcome: string | null;
    reason: string | null;
    result?: unknown;
    provenance: string | null;
    provenance_sig: string | null;
  },
  pubkey: string | null,
): { ok: boolean; text: string } {
  const head = `attempt ${a.id} on ${a.host}: ${a.state}`;
  if (a.state !== "ended") return { ok: true, text: `${head} (not finished)` };
  if (!a.provenance || !a.provenance_sig) {
    if (a.reason && SERVER_CLOSED.has(a.reason))
      return { ok: true, text: `${head} closed by the server (${a.reason}), no host signature` };
    return { ok: false, text: `${head} missing host signature` };
  }
  if (!pubkey) return { ok: false, text: `${head} no public key for ${a.host}` };
  const checked = checkStored(a.provenance, a.provenance_sig, pubkey, a);
  if (!checked.ok) return { ok: false, text: `${head} ${checked.reason}` };
  return { ok: true, text: `${head} signature ok` };
}
