/**
 * Nonces already accepted for a key, kept until the signed timestamp falls outside the
 * skew window. In memory only: a restart forgets them, so a request that was in flight
 * can be replayed until its own timestamp expires (at most five minutes). The cache is
 * bounded; once it is full of unexpired nonces, new requests are refused rather than
 * evicting one that could still be replayed.
 */

export const NONCE_CACHE_LIMIT = 10_000;

export type NonceVerdict = "ok" | "replay" | "full";

export class NonceCache {
  private seen = new Map<string, number>();

  constructor(
    private limit = NONCE_CACHE_LIMIT,
    private now: () => number = () => Date.now(),
  ) {}

  /**
   * Records `(keyId, nonce)` until `tsSec + skewS`. A second use before then is a replay.
   * The same nonce under a different key id is a different request.
   */
  remember(keyId: string, nonce: string, tsSec: number, skewS: number): NonceVerdict {
    const nowSec = Math.floor(this.now() / 1000);
    for (const [k, exp] of this.seen) if (exp < nowSec) this.seen.delete(k);
    const k = `${keyId}\0${nonce}`;
    const exp = this.seen.get(k);
    if (exp !== undefined && exp >= nowSec) return "replay";
    if (this.seen.size >= this.limit) return "full";
    this.seen.set(k, tsSec + skewS);
    return "ok";
  }
}
