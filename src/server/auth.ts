/**
 * Who is calling: verifies a signed request (src/signing.ts) against the trust directory, a
 * checkout of the private config repository, or against an approved host's enrolled key.
 *
 * Layout: `<trustDir>/keys/<role>/<id>.pub`, role `admin` or `submitter`. The directory is
 * read again every KEYRING_RELOAD_MS and on SIGHUP, so a `git pull` of that checkout is picked
 * up without a restart. The server never pulls it itself.
 */
import { type KeyObject, verify } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HEADER, KEY_ID, SKEW_MS, canonical, publicKey } from "../signing";

export type Role = "admin" | "submitter" | "host";
export const PRINCIPAL_ROLES = ["admin", "submitter"] as const;
export interface Principal {
  role: Role;
  /** Recorded on changelog events: the key id, or `host:<name>`. */
  actor: string;
}

/** How often the trust directory is read again. */
export const KEYRING_RELOAD_MS = 30_000;
/** Requests remembered for replay detection. A full cache refuses new requests rather than forget one. */
const MAX_NONCES = 100_000;

export class Keyring {
  private keys = new Map<string, { role: Role; key: KeyObject }>();
  private loaded = false;

  constructor(
    readonly dir: string | undefined,
    private log: (line: string) => void,
  ) {
    this.reload();
  }

  get(id: string): { role: Role; key: KeyObject } | undefined {
    return this.keys.get(id);
  }

  ids(): string[] {
    return [...this.keys.keys()];
  }

  /** Reads the directory again. One that cannot be read keeps the last good set, and says so. */
  reload(): void {
    if (!this.dir) return;
    const root = join(this.dir, "keys");
    if (!existsSync(root)) {
      this.log(
        `WARNING: trust directory ${root} does not exist${this.loaded ? "; keeping the keys already loaded" : ""}`,
      );
      return;
    }
    const next = new Map<string, { role: Role; key: KeyObject }>();
    const twice = new Set<string>();
    try {
      for (const role of PRINCIPAL_ROLES) {
        const dir = join(root, role);
        if (!existsSync(dir)) continue;
        for (const f of readdirSync(dir)) {
          if (!f.endsWith(".pub")) continue;
          const id = f.slice(0, -".pub".length);
          if (!KEY_ID.test(id)) {
            this.log(`WARNING: ${join(dir, f)}: key id must match ${KEY_ID}; ignored`);
            continue;
          }
          try {
            const key = publicKey(readFileSync(join(dir, f), "utf8"));
            if (next.has(id)) twice.add(id);
            next.set(id, { role, key });
          } catch (e) {
            this.log(`WARNING: ${join(dir, f)}: ${(e as Error).message}; ignored`);
          }
        }
      }
    } catch (e) {
      this.log(`WARNING: cannot read ${root}: ${(e as Error).message}; keeping the keys already loaded`);
      return;
    }
    for (const id of twice) {
      this.log(`WARNING: key id ${id} is under more than one role; ignored until that is fixed`);
      next.delete(id);
    }
    const before = new Set(this.keys.keys());
    const added = [...next.keys()].filter((k) => !before.has(k));
    const removed = [...before].filter((k) => !next.has(k));
    if (added.length || removed.length || !this.loaded)
      this.log(
        `trust: ${next.size} key(s)${added.length ? `, added ${added.join(" ")}` : ""}${removed.length ? `, removed ${removed.join(" ")}` : ""}`,
      );
    this.keys = next;
    this.loaded = true;
  }
}

/** Nonces seen inside the replay window, per key. */
export class NonceCache {
  private seen = new Map<string, number>();

  constructor(private max = MAX_NONCES) {}

  /** Records the nonce. "replay" if this key used it already, "full" if nothing can be forgotten yet. */
  add(keyId: string, nonce: string, ts: number, now: number): "ok" | "replay" | "full" {
    const k = `${keyId}\n${nonce}`;
    if (this.seen.has(k)) return "replay";
    if (this.seen.size >= this.max) {
      for (const [n, expires] of this.seen) if (expires < now) this.seen.delete(n);
      if (this.seen.size >= this.max) return "full";
    }
    // After ts + SKEW_MS the timestamp check refuses the request, so the nonce can be forgotten.
    this.seen.set(k, ts + SKEW_MS);
    return "ok";
  }
}

export type AuthResult = { ok: true; who: Principal } | { ok: false; status: 401 | 503; error: string };

export class Authenticator {
  private nonces: NonceCache;

  constructor(
    readonly keyring: Keyring,
    /** The enrolled public key (base64 SPKI DER) of an approved host, or null. */
    private hostKey: (name: string) => string | null,
    private now: () => number = Date.now,
    maxNonces = MAX_NONCES,
  ) {
    this.nonces = new NonceCache(maxNonces);
  }

  /** Checks the signature. The request's body is read from a clone, so the route can still read it. */
  async check(req: Request): Promise<AuthResult> {
    const no = (error: string): AuthResult => ({ ok: false, status: 401, error });
    const h = (n: string) => req.headers.get(n);
    const [keyId, ts, nonce, sig] = [h(HEADER.key), h(HEADER.ts), h(HEADER.nonce), h(HEADER.sig)];
    if (!keyId || !ts || !nonce || !sig) return no("unsigned request");
    if (!/^\d{1,16}$/.test(ts) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return no("malformed signature headers");
    const now = this.now();
    if (Math.abs(now - Number(ts)) > SKEW_MS) return no("timestamp outside the allowed window; check the clock");
    let who: Principal;
    let key: KeyObject;
    if (keyId.startsWith("host:")) {
      const name = keyId.slice("host:".length);
      const pub = this.hostKey(name);
      if (!pub) return no(`unknown key ${keyId}`);
      key = publicKey(pub);
      who = { role: "host", actor: keyId };
    } else {
      const k = this.keyring.get(keyId);
      if (!k) return no(`unknown key ${keyId}`);
      key = k.key;
      who = { role: k.role, actor: keyId };
    }
    const url = new URL(req.url);
    const body = new Uint8Array(await req.clone().arrayBuffer());
    let good = false;
    try {
      good = verify(
        null,
        Buffer.from(canonical(req.method, url.pathname + url.search, ts, nonce, keyId, body)),
        key,
        Buffer.from(sig, "base64"),
      );
    } catch {
      good = false;
    }
    if (!good) return no("bad signature");
    // Only a verified request is remembered, so junk cannot fill the cache.
    const seen = this.nonces.add(keyId, nonce, Number(ts), now);
    if (seen === "replay") return no("replayed request");
    if (seen === "full") return { ok: false, status: 503, error: "too many requests in the replay window" };
    return { ok: true, who };
  }
}
