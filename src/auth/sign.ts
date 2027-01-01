/**
 * Signatures for HTTP requests and for anything else that signs bytes.
 * One canonical string, shared by the CLI, the host client and the server, so a
 * request is signed exactly as it is checked.
 *
 * The algorithm is read from the key: `asymmetricKeyType`, and for an EC key
 * the curve as well. Nothing in the request names it, so a caller cannot ask
 * for a weaker one. Ed25519 stays accepted so keys and run records made before
 * ML-DSA keep verifying; new keys are ML-DSA. ECDSA P-384 and P-521 are
 * accepted with a hash pinned to the curve.
 */
import {
  type KeyObject,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";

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

/** Algorithms a key may use. Anything else is refused where the key is loaded. */
export const ALLOWED_ALGS = ["ml-dsa-65", "ml-dsa-87", "ed25519", "ecdsa-p384", "ecdsa-p521"] as const;
export type Alg = (typeof ALLOWED_ALGS)[number];
export const DEFAULT_ALG: Alg = "ml-dsa-65";

/**
 * Signature length in bytes. ECDSA uses IEEE P1363 (r || s), which is a fixed
 * length: 96 bytes for P-384 and 132 for P-521. DER is refused.
 */
const SIG_BYTES: Record<Alg, number> = {
  "ml-dsa-65": 3309,
  "ml-dsa-87": 4627,
  ed25519: 64,
  "ecdsa-p384": 96,
  "ecdsa-p521": 132,
};

export function isAlg(value: string): value is Alg {
  return (ALLOWED_ALGS as readonly string[]).includes(value);
}

/**
 * `generateKeyPairSync` accepts ML-DSA at runtime on Bun 1.5. The installed types
 * do not list it yet, so the name is passed through one cast. EC curves are named
 * the way OpenSSL reports them back.
 */
export function generateSigningKey(alg: Alg): { privateKey: KeyObject; publicKey: KeyObject } {
  if (alg === "ecdsa-p384") return generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  if (alg === "ecdsa-p521") return generateKeyPairSync("ec", { namedCurve: "secp521r1" });
  return generateKeyPairSync(alg as "ed25519");
}

export const ED25519_DEPRECATION =
  "Ed25519 is deprecated for new signatures after 2027-12-31; use ml-dsa-65 unless this key must stay Ed25519.";

/**
 * The key, if its algorithm is one this server accepts. `verify` would otherwise
 * check a signature with whatever kind of key it is handed, so another kind is
 * refused where the key is loaded. The algorithm is read from the key, never
 * from the request.
 */
export function allowedKey(key: KeyObject): KeyObject {
  keyAlg(key);
  return key;
}

/**
 * The algorithm, from the key alone. An EC key is `ec` whatever the curve, so
 * the curve must be exactly secp384r1 or secp521r1. P-256 and secp256k1 are refused.
 */
export function keyAlg(key: KeyObject): Alg {
  const type = key.asymmetricKeyType;
  if (type === "ec") {
    const curve = key.asymmetricKeyDetails?.namedCurve;
    if (curve === "secp384r1") return "ecdsa-p384";
    if (curve === "secp521r1") return "ecdsa-p521";
    throw new Error(`key type ec (${curve ?? "unknown curve"}) is not allowed (${ALLOWED_ALGS.join(", ")})`);
  }
  if (type && isAlg(type)) return type;
  throw new Error(`key type ${type ?? key.type} is not allowed (${ALLOWED_ALGS.join(", ")})`);
}

/** ECDSA hashes are pinned to the curve. Ed25519 and ML-DSA take no digest. */
function digestOf(alg: Alg): "sha384" | "sha512" | null {
  if (alg === "ecdsa-p384") return "sha384";
  if (alg === "ecdsa-p521") return "sha512";
  return null;
}

/** Sign with the key's own algorithm. ECDSA signatures are IEEE P1363, not DER. */
export function signBytes(key: KeyObject, payload: string | Uint8Array): Buffer {
  const alg = keyAlg(key);
  const data = Buffer.from(payload);
  const hash = digestOf(alg);
  if (!hash) return sign(null, data, key);
  return sign(hash, data, { key, dsaEncoding: "ieee-p1363" });
}

/** PEM (the form committed to cnocma) or raw SPKI DER in base64 (the form hosts store). */
export function loadPublicKey(material: string): KeyObject {
  const text = material.trim();
  if (text.includes("BEGIN PUBLIC KEY")) return allowedKey(createPublicKey(text));
  const der = Buffer.from(text.replace(/\s+/g, ""), "base64");
  if (der.length === 0) throw new Error("empty public key");
  return allowedKey(createPublicKey({ key: der, format: "der", type: "spki" }));
}

export function loadPrivateKey(material: string): KeyObject {
  return allowedKey(createPrivateKey(material));
}

export function verifyBytes(publicKey: KeyObject, payload: string | Uint8Array, sigB64: string): boolean {
  try {
    const alg = keyAlg(publicKey);
    const sig = Buffer.from(sigB64, "base64");
    // The length is fixed by the key's algorithm. A signature of another length,
    // including a DER ECDSA signature, cannot be this key's.
    if (sig.length !== SIG_BYTES[alg]) return false;
    const data = Buffer.from(payload);
    const hash = digestOf(alg);
    if (!hash) return verify(null, data, publicKey, sig);
    return verify(hash, data, { key: publicKey, dsaEncoding: "ieee-p1363" }, sig);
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
  const sig = signBytes(opts.privateKey, payload).toString("base64");
  return {
    [HEADER_KEY]: opts.keyId,
    [HEADER_TS]: ts,
    [HEADER_NONCE]: nonce,
    [HEADER_SIG]: sig,
  };
}
