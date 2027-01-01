/**
 * `cnoc keygen`. Writes a private key on this machine and prints the public key
 * to commit under `trust/keys/<role>/<id>.pub`. It does not touch the config repo.
 */
import type { KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type Alg, DEFAULT_ALG, generateSigningKey, isAlg, spkiPem } from "./sign";

export function parseAlg(value: string): Alg {
  if (!isAlg(value)) throw new Error("--alg must be ml-dsa-65, ml-dsa-87, ed25519, ecdsa-p384 or ecdsa-p521");
  return value;
}

export function writeKeyPair(opts: { id: string; out: string; alg?: Alg }): { pem: string; key: KeyObject } {
  if (existsSync(opts.out)) throw new Error(`${opts.out} already exists`);
  mkdirSync(dirname(opts.out), { recursive: true });
  const { privateKey } = generateSigningKey(opts.alg ?? DEFAULT_ALG);
  writeFileSync(opts.out, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  chmodSync(opts.out, 0o600);
  return { pem: spkiPem(privateKey), key: privateKey };
}

export function keygenText(id: string, role: string, file: string, pem: string, alg: string): string {
  return [
    `wrote ${file} (mode 0600)`,
    `key id: ${id}`,
    `role: ${role}`,
    `algorithm: ${alg}`,
    "The private key stays on this machine. Do not commit it.",
    `Commit this public key to the cnocma checkout as trust/keys/${role}/${id}.pub:`,
    "",
    pem.trim(),
    "",
    "Point the server's trustDir at that checkout (or at its trust/keys directory), then:",
    JSON.stringify({ url: "http://SERVER:7878", key: file, key_id: id }),
  ].join("\n");
}
