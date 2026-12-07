/**
 * Ed25519 request signing, shared by the CLI, the host client and the server. There are no
 * bearer tokens: every HTTP call to the server except health carries a signature over the
 * method, path and query, a timestamp, a nonce, the key id and the body's hash (SPEC §9).
 */
import {
  type KeyObject,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { readFileSync } from "node:fs";

/** How far a request's timestamp may be from the server's clock, either way. Inclusive. */
export const SKEW_MS = 5 * 60_000;

export const HEADER = {
  key: "x-cnoc-key",
  ts: "x-cnoc-ts",
  nonce: "x-cnoc-nonce",
  sig: "x-cnoc-signature",
} as const;

/** A principal's key id: the file name in the trust directory. A host signs as `host:<name>`. */
export const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;

export const sha256hex = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

/** The exact bytes signed. Domain-separated from the WebSocket hello and from run records. */
export function canonical(
  method: string,
  pathAndQuery: string,
  ts: string,
  nonce: string,
  keyId: string,
  body: Uint8Array | string,
): string {
  return ["CNOC-HTTP/1", method.toUpperCase(), pathAndQuery, ts, nonce, keyId, sha256hex(body)].join("\n");
}

/** The headers that authenticate one request. `pathAndQuery` is the URL's pathname plus search. */
export function signHeaders(
  key: KeyObject,
  keyId: string,
  method: string,
  pathAndQuery: string,
  body: Uint8Array | string = "",
  now = Date.now(),
): Record<string, string> {
  const ts = String(now);
  const nonce = randomBytes(16).toString("base64url");
  const sig = sign(null, Buffer.from(canonical(method, pathAndQuery, ts, nonce, keyId, body)), key).toString("base64");
  return { [HEADER.key]: keyId, [HEADER.ts]: ts, [HEADER.nonce]: nonce, [HEADER.sig]: sig };
}

/** A public key from a `.pub` file: SPKI PEM, or the base64 SPKI DER that hosts use. */
export function publicKey(text: string): KeyObject {
  const t = text.trim();
  const key = t.startsWith("-----")
    ? createPublicKey(t)
    : createPublicKey({ key: Buffer.from(t, "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`expected an ed25519 key, got ${key.asymmetricKeyType}`);
  return key;
}

export function readPrivateKey(file: string): KeyObject {
  const key = createPrivateKey(readFileSync(file));
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`${file}: expected an ed25519 key`);
  return key;
}

/** A new key pair as PEM: PKCS8 private, SPKI public. */
export function newKeyPair(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey: pub } = generateKeyPairSync("ed25519");
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: pub.export({ type: "spki", format: "pem" }).toString(),
  };
}
