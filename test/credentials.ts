/**
 * A throwaway admin and submitter key, laid out the way a cnocma checkout is:
 * `trust/keys/<role>/<id>.pub` under `dir`. Private keys sit beside that tree, not in it.
 */
import { type KeyObject, generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { requestTarget, signHeaders, spkiBase64, spkiPem } from "../src/auth/sign";

export interface TestKey {
  id: string;
  file: string;
  key: KeyObject;
  /** SPKI DER, base64, the form a host key is stored in. */
  pubB64: string;
  pem: string;
}

export interface TestCreds {
  /** Pass this as the server's trustDir: the checkout root, not trust/keys itself. */
  trustDir: string;
  admin: TestKey;
  submitter: TestKey;
}

function writeKey(dir: string, role: "admin" | "submitter", id: string): TestKey {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const file = join(dir, "private", `${id}.key`);
  mkdirSync(join(dir, "private"), { recursive: true });
  writeFileSync(file, pem, { mode: 0o600 });
  const pub = join(dir, "trust", "keys", role);
  mkdirSync(pub, { recursive: true });
  const pubPem = spkiPem(privateKey);
  writeFileSync(join(pub, `${id}.pub`), pubPem);
  return { id, file, key: privateKey, pubB64: spkiBase64(privateKey), pem: pubPem };
}

export function testCreds(dir: string, ids: { admin?: string; submitter?: string } = {}): TestCreds {
  return {
    trustDir: dir,
    admin: writeKey(dir, "admin", ids.admin ?? "tester"),
    submitter: writeKey(dir, "submitter", ids.submitter ?? "feeder"),
  };
}

/** One signed request. `keyId` defaults to the principal id; hosts pass `host:<name>`. */
export async function authedFetch(
  base: string,
  method: string,
  path: string,
  body: unknown,
  key: TestKey,
  keyId = key.id,
): Promise<Response> {
  const raw =
    body === undefined ? new Uint8Array() : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  const url = new URL(path, base);
  const headers = new Headers(
    signHeaders({ method, target: requestTarget(url), body: raw, keyId, privateKey: key.key }),
  );
  if (body !== undefined) headers.set("content-type", typeof body === "string" ? "text/plain" : "application/json");
  return fetch(url, { method, headers, body: body === undefined ? undefined : raw });
}
