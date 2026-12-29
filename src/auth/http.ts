/**
 * Checks one HTTP request: headers, clock, key, signature, nonce. Health and the
 * WebSocket upgrade are not passed through here.
 *
 * The headers, the clock and the key are checked before the body is read, so a caller
 * with no key cannot make the server hold a body, and no body over `MAX_BODY_BYTES`
 * is read for anyone. The body is read once and put back on a new Request so the
 * route can parse it.
 */
import type { Database } from "bun:sqlite";
import type { KeyObject } from "node:crypto";
import { SubmitError } from "../server/errors";
import { KeyRing } from "./keys";
import { NonceCache } from "./nonce";
import type { Role } from "./roles";
import {
  HEADER_KEY,
  HEADER_NONCE,
  HEADER_SIG,
  HEADER_TS,
  HTTP_SKEW_S,
  MAX_BODY_BYTES,
  NONCE_RE,
  canonicalHttp,
  loadPublicKey,
  requestTarget,
  verifyBytes,
  withinSkew,
} from "./sign";

export interface Principal {
  role: Role;
  /** `admin:<id>`, `submitter:<id>`, or `host:<name>`. */
  actor: string;
  keyId: string;
}

export interface HttpAuthOptions {
  trustDir: string | null;
  log: (line: string) => void;
  hostKey: (name: string) => { pubkey: string; status: string } | null;
  /** Where accepted nonces are kept. The server passes its database so they outlive a restart. */
  db?: Database;
  now?: () => number;
}

/** A request whose headers, clock and key are in order. Its signature is not checked yet. */
interface Claim {
  keyId: string;
  ts: string;
  nonce: string;
  sig: string;
  publicKey: KeyObject;
  principal: Principal;
}

export class HttpAuth {
  readonly keys: KeyRing;
  private nonces: NonceCache;
  private now: () => number;

  constructor(private opts: HttpAuthOptions) {
    this.keys = new KeyRing(opts.trustDir, opts.log);
    this.now = opts.now ?? (() => Date.now());
    this.nonces = new NonceCache(opts.db, undefined, this.now);
  }

  get root(): string | null {
    return this.keys.root;
  }

  reload(): boolean {
    return this.keys.force();
  }

  counts(): { admin: number; submitter: number } {
    return this.keys.counts();
  }

  async open(req: Request): Promise<{ principal: Principal; request: Request }> {
    const claim = this.claim(req.headers);
    const tooLarge = new SubmitError(`request body is over ${MAX_BODY_BYTES} bytes`, 413);
    if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw tooLarge;
    // A body sent without a length is cut off by the server's own limit, which is the same number.
    const body = new Uint8Array(await req.arrayBuffer());
    if (body.byteLength > MAX_BODY_BYTES) throw tooLarge;
    const principal = this.settle(claim, req.method, requestTarget(new URL(req.url)), body);
    const request = new Request(req.url, {
      method: req.method,
      headers: req.headers,
      body: body.byteLength > 0 ? body : undefined,
    });
    return { principal, request };
  }

  verify(method: string, target: string, body: Uint8Array, headers: Headers): Principal {
    return this.settle(this.claim(headers), method, target, body);
  }

  /** Everything that can be refused without the body. */
  private claim(headers: Headers): Claim {
    const keyId = headers.get(HEADER_KEY);
    const ts = headers.get(HEADER_TS);
    const nonce = headers.get(HEADER_NONCE);
    const sig = headers.get(HEADER_SIG);
    if (!keyId || !ts || !nonce || !sig) throw new SubmitError("unauthorized", 401);
    if (!/^\d{1,12}$/.test(ts) || !NONCE_RE.test(nonce)) throw new SubmitError("unauthorized", 401);
    if (!withinSkew(this.now(), Number(ts))) throw new SubmitError("request is outside the allowed time window", 401);
    return { keyId, ts, nonce, sig, ...this.identify(keyId) };
  }

  /** The signature, then the nonce: a request that is not the key's own never uses up its budget. */
  private settle(claim: Claim, method: string, target: string, body: Uint8Array): Principal {
    const payload = canonicalHttp(method, target, claim.ts, claim.nonce, body);
    if (!verifyBytes(claim.publicKey, payload, claim.sig)) throw new SubmitError("bad signature", 401);
    const verdict = this.nonces.remember(claim.keyId, claim.nonce, Number(claim.ts), HTTP_SKEW_S);
    if (verdict === "replay") throw new SubmitError("nonce already used", 401);
    if (verdict === "full") throw new SubmitError("too many requests from this key; try again in a few minutes", 429);
    return claim.principal;
  }

  private identify(keyId: string): { publicKey: KeyObject; principal: Principal } {
    if (keyId.startsWith("host:")) {
      const name = keyId.slice("host:".length);
      const host = this.opts.hostKey(name);
      // Pending and unknown look the same: the caller does not learn who is enrolled.
      if (!host || host.status !== "approved") throw new SubmitError("unknown key", 401);
      let publicKey: KeyObject;
      try {
        publicKey = loadPublicKey(host.pubkey);
      } catch {
        throw new SubmitError("unknown key", 401);
      }
      return { publicKey, principal: { role: "host", actor: `host:${name}`, keyId } };
    }
    const key = this.keys.lookup(keyId);
    if (!key) throw new SubmitError("unknown key", 401);
    return {
      publicKey: key.key,
      principal: { role: key.role, actor: `${key.role}:${key.id}`, keyId },
    };
  }
}
