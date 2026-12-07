/** A trust directory for servers under test, with one admin key, and the signed headers to use it. */
import { type KeyObject, createPrivateKey } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { specTempDir } from "../scripts/testkit";
import { newKeyPair, signHeaders } from "../src/signing";

export interface TestKey {
  id: string;
  key: KeyObject;
  /** The private key on disk, for a CLI started as its own process. */
  file: string;
  /** Signed headers for one request to `url`. */
  sign(method: string, url: string, body?: string, now?: number): Record<string, string>;
}

export interface TestTrust {
  dir: string;
  admin: TestKey;
  /** Writes a new key under keys/<role>/<id>.pub. `listed: false` makes one the server does not know. */
  add(role: string, id: string, listed?: boolean): TestKey;
  remove(role: string, id: string): void;
  /** CLI environment that signs as `k`. */
  env(k?: TestKey): { CNOC_KEY: string; CNOC_KEY_ID: string };
}

export function testTrust(): TestTrust {
  const dir = specTempDir("cnoc-trust-");
  const add = (role: string, id: string, listed = true): TestKey => {
    const { privatePem, publicPem } = newKeyPair();
    const file = join(dir, `${role}-${id}.key`);
    writeFileSync(file, privatePem, { mode: 0o600 });
    if (listed) {
      mkdirSync(join(dir, "keys", role), { recursive: true });
      writeFileSync(join(dir, "keys", role, `${id}.pub`), publicPem);
    }
    const key = createPrivateKey(privatePem);
    return {
      id,
      key,
      file,
      sign: (method, url, body = "", now = Date.now()) => {
        const u = new URL(url);
        return signHeaders(key, id, method, u.pathname + u.search, body, now);
      },
    };
  };
  const admin = add("admin", "test-admin");
  return {
    dir,
    admin,
    add,
    remove: (role, id) => rmSync(join(dir, "keys", role, `${id}.pub`)),
    env: (k = admin) => ({ CNOC_KEY: k.file, CNOC_KEY_ID: k.id }),
  };
}
