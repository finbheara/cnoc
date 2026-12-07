import { expect, test } from "bun:test";
import { createPrivateKey } from "node:crypto";
import { type RunRecord, checkRun, resultsHash, signRun } from "../src/provenance";
import { newKeyPair } from "../src/signing";

const host = newKeyPair();
const key = createPrivateKey(host.privatePem);
const results = [{ status: "done" as const, summary: "ok" }];
const record: RunRecord = {
  v: 1,
  job: "t/a",
  attempt: 7,
  host: "alpha",
  project: "proj",
  started_at: 1,
  ended_at: 2,
  outcome: "done",
  reason: null,
  results_sha256: resultsHash(results),
  logs: [{ stage: 1, sha256: "0".repeat(64) }],
};
const expected = { job: "t/a", attempt: 7, host: "alpha", outcome: "done", results };

test("a signed run record verifies with the host's key and matches what the server stored", () => {
  expect(checkRun(host.publicPem, signRun(key, record), expected)).toEqual([]);
});

test("any change to the record breaks the signature", () => {
  const run = signRun(key, record);
  const forged = { ...run, record: run.record.replace('"done"', '"failed"') };
  expect(checkRun(host.publicPem, forged)).toEqual(["bad signature"]);
});

test("another host's key does not verify it", () => {
  expect(checkRun(newKeyPair().publicPem, signRun(key, record))).toEqual(["bad signature"]);
});

test("a record for another job, host or outcome, or other results, is reported", () => {
  const run = signRun(key, record);
  expect(checkRun(host.publicPem, run, { ...expected, host: "beta", outcome: "failed" })).toEqual([
    "host is alpha, expected beta",
    "outcome is done, expected failed",
  ]);
  expect(checkRun(host.publicPem, run, { results: [{ status: "done", summary: "edited" }] })).toEqual([
    "results differ from what the host signed",
  ]);
});
