/**
 * Checks one HTTP request: headers, clock, nonce, key, signature. Health and the
 * WebSocket upgrade are not passed through here. The body is read once and put back
 * on a new Request so the route can parse it.
 */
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
  now?: () => number;
}

export class HttpAuth {
  readonly keys: KeyRing;
  private nonces: NonceCache;
  private now: () => number;

  constructor(private opts: HttpAuthOptions) {
    this.keys = new KeyRing(opts.trustDir, opts.log);
    this.now = opts.now ?? (() => Date.now());
    this.nonces = new NonceCache(undefined, this.now);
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
    const body = new Uint8Array(await req.arrayBuffer());
    const principal = this.verify(req.method, requestTarget(new URL(req.url)), body, req.headers);
    const request = new Request(req.url, {
      method: req.method,
      headers: req.headers,
      body: body.byteLength > 0 ? body : undefined,
    });
    return { principal, request };
  }

  verify(method: string, target: string, body: Uint8Array, headers: Headers): Principal {
    const keyId = headers.get(HEADER_KEY);
    const tsRaw = headers.get(HEADER_TS);
    const nonce = headers.get(HEADER_NONCE);
    const sig = headers.get(HEADER_SIG);
    if (!keyId || !tsRaw || !nonce || !sig) throw new SubmitError("unauthorized", 401);
    if (!/^\d{1,12}$/.test(tsRaw) || !NONCE_RE.test(nonce)) throw new SubmitError("unauthorized", 401);
    const ts = Number(tsRaw);
    if (!withinSkew(this.now(), ts)) throw new SubmitError("request is outside the allowed time window", 401);
    const found = this.identify(keyId);
    const payload = canonicalHttp(method, target, tsRaw, nonce, body);
    if (!verifyBytes(found.publicKey, payload, sig)) throw new SubmitError("bad signature", 401);
    const verdict = this.nonces.remember(keyId, nonce, ts, HTTP_SKEW_S);
    if (verdict === "replay") throw new SubmitError("nonce already used", 401);
    if (verdict === "full") throw new SubmitError("nonce cache is full", 503);
    return found.principal;
  }

  private identify(keyId: string): { publicKey: ReturnType<typeof loadPublicKey>; principal: Principal } {
    if (keyId.startsWith("host:")) {
      const name = keyId.slice("host:".length);
      const host = this.opts.hostKey(name);
      // Pending and unknown look the same: the caller does not learn who is enrolled.
      if (!host || host.status !== "approved") throw new SubmitError("unknown key", 401);
      return {
        publicKey: loadPublicKey(host.pubkey),
        principal: { role: "host", actor: `host:${name}`, keyId },
      };
    }
    const key = this.keys.lookup(keyId);
    if (!key) throw new SubmitError("unknown key", 401);
    return {
      publicKey: key.key,
      principal: { role: key.role, actor: `${key.role}:${key.id}`, keyId },
    };
  }
}
