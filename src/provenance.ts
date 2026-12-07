/**
 * Signed run records. When an attempt ends, the host signs what it says happened with its own
 * `host.key`, so anyone holding the host's enrolled public key can check where a job ran and
 * that the server did not change the outcome, results or log hashes afterwards.
 */
import { type KeyObject, sign, verify } from "node:crypto";
import type { SignedRun, StageResult } from "./protocol";
import { publicKey, sha256hex } from "./signing";

export interface RunRecord {
  v: 1;
  job: string;
  attempt: number;
  host: string;
  project: string;
  /** When this host launched the attempt; null for an attempt adopted from an older client. */
  started_at: number | null;
  ended_at: number;
  outcome: string;
  reason: string | null;
  /** sha256 of JSON.stringify(results): the per-stage results the server stores. */
  results_sha256: string;
  /** sha256 of each stage's saved scrollback on the host, `logs/<attempt>-<stage>.log`. */
  logs: Array<{ stage: number; sha256: string }>;
}

const DOMAIN = "cnoc-run/1\n";

export const resultsHash = (results: StageResult[] | unknown): string => sha256hex(JSON.stringify(results ?? []));

export function signRun(key: KeyObject, record: RunRecord): SignedRun {
  const text = JSON.stringify(record);
  return { record: text, sig: sign(null, Buffer.from(DOMAIN + text), key).toString("base64") };
}

/**
 * Problems with a signed record, empty when it checks out. `pubkey` is the host's key (base64
 * SPKI DER or PEM). Each field of `expect` that is given must match the record.
 */
export function checkRun(
  pubkey: string,
  run: SignedRun,
  expect: { job?: string; attempt?: number; host?: string; outcome?: string; results?: unknown } = {},
): string[] {
  let ok = false;
  try {
    ok = verify(null, Buffer.from(DOMAIN + run.record), publicKey(pubkey), Buffer.from(run.sig, "base64"));
  } catch {
    ok = false;
  }
  if (!ok) return ["bad signature"];
  let r: RunRecord;
  try {
    r = JSON.parse(run.record) as RunRecord;
  } catch {
    return ["record is not JSON"];
  }
  const problems: string[] = [];
  if (r.v !== 1) problems.push(`unknown record version ${r.v}`);
  for (const k of ["job", "attempt", "host", "outcome"] as const)
    if (expect[k] !== undefined && r[k] !== expect[k]) problems.push(`${k} is ${r[k]}, expected ${expect[k]}`);
  if (expect.results !== undefined && r.results_sha256 !== resultsHash(expect.results))
    problems.push("results differ from what the host signed");
  return problems;
}
