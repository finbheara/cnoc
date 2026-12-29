import type { KeyObject } from "node:crypto";
/**
 * Admin and submitter public keys, read from a checkout of the private config repo.
 *
 * `trustDir` is either that checkout or its `trust/keys` directory. The files are
 * `trust/keys/<role>/<id>.pub`, one key per file, PEM or base64 SPKI. The file name
 * (without `.pub`) is the key id and becomes the changelog actor `role:id`.
 *
 * The tree is re-read when a file's mtime or size changes, which a request notices,
 * and when `force()` runs (SIGHUP). A reload that cannot be trusted (a duplicate id)
 * keeps the previous set. An unreadable file is skipped. Nothing here is a secret.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PRINCIPAL_ID, loadPublicKey } from "./sign";

export type DirectoryRole = "admin" | "submitter";

export interface TrustedKey {
  id: string;
  role: DirectoryRole;
  key: KeyObject;
}

const ROLES: readonly DirectoryRole[] = ["admin", "submitter"];

/** A cnocma checkout contains `trust/keys`; a path that already is that directory does not. */
export function resolveKeysRoot(dir: string): string {
  const nested = join(dir, "trust", "keys");
  if (existsSync(nested) && statSync(nested).isDirectory()) return nested;
  return dir;
}

function expand(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

export class KeyRing {
  /** The directory that contains `admin/` and `submitter/`, after `~/` expansion. */
  readonly root: string | null;
  private keys = new Map<string, TrustedKey>();
  private goodStamp: string | null = null;
  private failedStamp: string | null = null;
  private loaded = false;

  constructor(
    trustDir: string | null,
    private log: (line: string) => void,
  ) {
    this.root = trustDir ? resolveKeysRoot(expand(trustDir)) : null;
    this.current();
  }

  current(): ReadonlyMap<string, TrustedKey> {
    const stamp = this.stamp();
    if (this.loaded && stamp === this.goodStamp) return this.keys;
    try {
      this.keys = this.read();
      this.goodStamp = stamp;
      this.failedStamp = null;
      this.loaded = true;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (this.failedStamp !== stamp) {
        this.log(`trust dir not reloaded: ${message}`);
        this.failedStamp = stamp;
      }
      if (!this.loaded) throw e instanceof Error ? e : new Error(message);
    }
    return this.keys;
  }

  /** Read again even when mtimes have not moved. A failed read keeps the loaded set. */
  force(): boolean {
    this.goodStamp = null;
    this.failedStamp = null;
    const before = this.loaded;
    try {
      this.current();
      return this.goodStamp !== null;
    } catch (e) {
      if (!before) throw e;
      return false;
    }
  }

  lookup(id: string): TrustedKey | null {
    return this.current().get(id) ?? null;
  }

  counts(): { admin: number; submitter: number } {
    const n = { admin: 0, submitter: 0 };
    for (const k of this.current().values()) n[k.role]++;
    return n;
  }

  private read(): Map<string, TrustedKey> {
    const map = new Map<string, TrustedKey>();
    if (!this.root) return map;
    if (!existsSync(this.root)) throw new Error(`trust dir does not exist: ${this.root}`);
    for (const role of ROLES) {
      const dir = join(this.root, role);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name);
        if (!statSync(path).isFile()) {
          this.log(`trust: skipping ${role}/${name}: not a file`);
          continue;
        }
        if (!name.endsWith(".pub")) {
          this.log(`trust: skipping ${role}/${name}: not a .pub file`);
          continue;
        }
        const id = name.slice(0, -".pub".length);
        if (!PRINCIPAL_ID.test(id)) {
          this.log(`trust: skipping ${role}/${name}: bad key id`);
          continue;
        }
        if (map.has(id)) throw new Error(`duplicate key id ${id}`);
        let key: KeyObject;
        try {
          key = loadPublicKey(readFileSync(path, "utf8"));
        } catch (e) {
          this.log(`trust: skipping ${role}/${name}: ${(e as Error).message}`);
          continue;
        }
        map.set(id, { id, role, key });
      }
    }
    return map;
  }

  /** Cheap change detector: mtime and size of the role directories and their files. */
  private stamp(): string {
    if (!this.root) return "";
    const lines: string[] = [];
    const note = (p: string) => {
      try {
        const s = statSync(p);
        lines.push(`${p} ${s.mtimeMs} ${s.size} ${s.isDirectory() ? "d" : "f"}`);
      } catch {
        lines.push(`${p} missing`);
      }
    };
    note(this.root);
    for (const role of ROLES) {
      const dir = join(this.root, role);
      note(dir);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir).sort()) note(join(dir, name));
    }
    return lines.join("\n");
  }
}
