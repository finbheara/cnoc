import type { AttemptEnd, SignedRun } from "../protocol";
/** Stores the run records hosts sign (src/provenance.ts) after checking them against the host's key. */
import { checkRun } from "../provenance";
import type { Store } from "./store";

export interface StoredRun extends SignedRun {
  attempt: number;
  host: string;
  at: number;
}

export class Provenance {
  constructor(
    private store: Store,
    private log: (line: string) => void,
  ) {
    store.db.run(`CREATE TABLE IF NOT EXISTS provenance(
      attempt INTEGER PRIMARY KEY, job TEXT NOT NULL, host TEXT NOT NULL,
      record TEXT NOT NULL, sig TEXT NOT NULL, at INTEGER NOT NULL)`);
  }

  /** Keeps a host's signed record of an ended attempt if it verifies; logs and records an event if not. */
  accept(host: string, end: AttemptEnd): void {
    const a = this.store.attempt(end.attempt);
    const h = this.store.host(host);
    if (!a || !h || a.host !== host) return;
    const problems = end.provenance
      ? checkRun(h.pubkey, end.provenance, {
          job: a.job,
          attempt: a.id,
          host,
          outcome: end.outcome,
          results: end.results,
        })
      : ["no signed record"];
    if (problems.length) {
      this.log(`attempt ${a.id} on ${host}: run record refused: ${problems.join("; ")}`);
      this.store.emit("attempt.unsigned", { job: a.job, attempt: a.id, host, data: { problems } });
      return;
    }
    const p = end.provenance as SignedRun;
    this.store.db.run("INSERT OR IGNORE INTO provenance(attempt, job, host, record, sig, at) VALUES(?,?,?,?,?,?)", [
      a.id,
      a.job,
      host,
      p.record,
      p.sig,
      Date.now(),
    ]);
  }

  of(job: string): StoredRun[] {
    return this.store.db
      .query("SELECT attempt, host, record, sig, at FROM provenance WHERE job = ? ORDER BY attempt")
      .all(job) as StoredRun[];
  }
}
