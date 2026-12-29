/**
 * Nonces already accepted for a key, kept until the signed timestamp falls outside the
 * skew window.
 *
 * They are rows in the server's database, so a restart does not forget them: a request
 * captured before a restart is still a replay after it. Each key has its own budget.
 * A key that fills it is refused until its oldest nonces expire, rather than evicting
 * one that could still be replayed, and no other key is affected.
 */
import { Database } from "bun:sqlite";

/** Unexpired nonces one key may hold: about 13 requests a second, sustained, with an honest clock. */
export const NONCES_PER_KEY = 4096;

export type NonceVerdict = "ok" | "replay" | "full";

export class NonceCache {
  private db: Database;

  /** `db` is the server's database. Without one the nonces live in memory, which suits a test. */
  constructor(
    db?: Database,
    private limit = NONCES_PER_KEY,
    private now: () => number = () => Date.now(),
  ) {
    this.db = db ?? new Database(":memory:");
    this.db.run(`CREATE TABLE IF NOT EXISTS nonces(
      key_id TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(key_id, nonce)) WITHOUT ROWID`);
    this.db.run("CREATE INDEX IF NOT EXISTS nonces_expires ON nonces(expires)");
  }

  /**
   * Records `(keyId, nonce)` until `tsSec + skewS`. A second use before then is a replay.
   * The same nonce under a different key id is a different request.
   */
  remember(keyId: string, nonce: string, tsSec: number, skewS: number): NonceVerdict {
    const nowSec = Math.floor(this.now() / 1000);
    return this.db.transaction((): NonceVerdict => {
      this.db.run("DELETE FROM nonces WHERE expires < ?", [nowSec]);
      if (this.db.query("SELECT 1 FROM nonces WHERE key_id = ? AND nonce = ?").get(keyId, nonce)) return "replay";
      const held = this.db.query("SELECT COUNT(*) AS n FROM nonces WHERE key_id = ?").get(keyId) as { n: number };
      if (held.n >= this.limit) return "full";
      this.db.run("INSERT INTO nonces(key_id, nonce, expires) VALUES (?, ?, ?)", [keyId, nonce, tsSec + skewS]);
      return "ok";
    })();
  }
}
