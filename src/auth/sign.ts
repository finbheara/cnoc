/**
 * Ed25519 signatures for HTTP requests and for anything else that signs bytes.
 * One canonical string, shared by the CLI, the host client and the server, so a
 * request is signed exactly as it is checked.
 */
import { type KeyObject, createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";

/** How far a signed request's timestamp may sit from the server's clock, in seconds. Inclusive. */
export const HTTP_SKEW_S = 300;
/** A key id, and a host name: the same alphabet the WebSocket hello already requires. */
export const PRINCIPAL_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** 128 bits, base64url, no padding. */
export const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;

export const HEADER_KEY = "x-cnoc-key";
export const HEADER_TS = "x-cnoc-ts";
export const HEADER_NONCE = "x-cnoc-nonce";
export const HEADER_SIG = "x-cnoc-sig";

/** The largest request body the server reads. A batch of Jobfiles is a few kilobytes each. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Path and query as the URL parser will see them on both sides. Query order is kept. */
export function requestTarget(url: URL): string {
  return `${url.pathname}${url.search}`;
}

export function bodyHash(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

/**
 * The bytes that are signed. No trailing newline: the body hash is the last line.
 *
 * ```
 * CNOC-HTTP/1
 * METHOD
 * /path?query
 * unix-seconds
 * nonce
 * sha256-hex of the raw body
 * ```
 */
export function canonicalHttp(method: string, target: string, ts: string, nonce: string, body: Uint8Array): string {
  return ["CNOC-HTTP/1", method.toUpperCase(), target, ts, nonce, bodyHash(body)].join("\n");
}

export function withinSkew(nowMs: number, tsSec: number, skewS = HTTP_SKEW_S): boolean {
  return Math.abs(Math.floor(nowMs / 1000) - tsSec) <= skewS;
}

/** SPKI DER, base64. The same encoding a host's public key is stored in. */
export function spkiBase64(key: KeyObject): string {
  const der = createPublicKey(key).export({ type: "spki", format: "der" });
  return Buffer.from(der).toString("base64");
}

export function spkiPem(key: KeyObject): string {
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
}

/**
 * Ed25519 and nothing else. `verify` would check a signature with whatever kind of key
 * it is handed, so a key of another kind is refused where it is loaded.
 */
export function ed25519(key: KeyObject): KeyObject {
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`not an Ed25519 key (${key.asymmetricKeyType ?? key.type})`);
  return key;
}

/** PEM (the form committed to cnocma) or raw SPKI DER in base64 (the form hosts store). */
export function loadPublicKey(material: string): KeyObject {
  const text = material.trim();
  if (text.includes("BEGIN PUBLIC KEY")) return ed25519(createPublicKey(text));
  const der = Buffer.from(text.replace(/\s+/g, ""), "base64");
  if (der.length === 0) throw new Error("empty public key");
  return ed25519(createPublicKey({ key: der, format: "der", type: "spki" }));
}

export function loadPrivateKey(material: string): KeyObject {
  return ed25519(createPrivateKey(material));
}

export function verifyBytes(publicKey: KeyObject, payload: string | Uint8Array, sigB64: string): boolean {
  try {
    return verify(null, Buffer.from(payload), ed25519(publicKey), Buffer.from(sigB64, "base64"));
  } catch {
    return false;
  }
}

export function signHeaders(opts: {
  method: string;
  target: string;
  body: Uint8Array;
  keyId: string;
  privateKey: KeyObject;
  /** Epoch milliseconds. Default: now. */
  now?: number;
  nonce?: string;
}): Record<string, string> {
  const ts = String(Math.floor((opts.now ?? Date.now()) / 1000));
  const nonce = opts.nonce ?? randomBytes(16).toString("base64url");
  const payload = canonicalHttp(opts.method, opts.target, ts, nonce, opts.body);
  const sig = sign(null, Buffer.from(payload), opts.privateKey).toString("base64");
  return {
    [HEADER_KEY]: opts.keyId,
    [HEADER_TS]: ts,
    [HEADER_NONCE]: nonce,
    [HEADER_SIG]: sig,
  };
}
