// Session key storage. The private key is generated in-process and lives ONLY in the OS keychain
// (@napi-rs/keyring, service "quayline", account "session-key"). It is never returned over the socket or logged.
// QUAYLINE_KEYCHAIN=file switches to a 0600 file in $QUAYLINE_HOME/keys/ (headless boxes without a secret service); loud warning.
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Entry } from "@napi-rs/keyring";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { alHome } from "./config.ts";

export interface KeyStore {
  readonly backend: "keychain" | "file";
  has(): Promise<boolean>;
  /** creates a key if absent (never rotates silently) and returns only the address */
  create(opts?: { rotate?: boolean }): Promise<Address>;
  address(): Promise<Address | undefined>;
  /** Internal use by the signer only. */
  load(): Promise<Hex | undefined>;
  delete(): Promise<void>;
}

const SERVICE = () => process.env.QUAYLINE_KEYCHAIN_SERVICE ?? "quayline";
const ACCOUNT = "session-key";

export class KeychainStore implements KeyStore {
  readonly backend = "keychain" as const;
  private entry = new Entry(SERVICE(), ACCOUNT);
  private read(): Hex | undefined {
    try { return (this.entry.getPassword() as Hex | null) ?? undefined; } catch { return undefined; }
  }
  async has() { return this.read() !== undefined; }
  async load() { return this.read(); }
  async address() { const k = this.read(); return k ? privateKeyToAccount(k).address : undefined; }
  async create(opts: { rotate?: boolean } = {}) {
    const existing = this.read();
    if (existing && !opts.rotate) return privateKeyToAccount(existing).address;
    const k = generatePrivateKey();
    this.entry.setPassword(k);            // throws if no keychain: caller surfaces the error, never downgrades silently
    return privateKeyToAccount(k).address;
  }
  async delete() { try { this.entry.deletePassword(); } catch { /* absent */ } }
}

export class FileStore implements KeyStore {
  readonly backend = "file" as const;
  private path: string;
  constructor(home = alHome()) {
    this.path = join(home, "keys", "session-key");
    console.error("[session-daemon] WARNING: QUAYLINE_KEYCHAIN=file — session key is stored in a 0600 file, NOT the OS keychain. " +
      "Use only where no keychain exists.");
  }
  private read(): Hex | undefined { return existsSync(this.path) ? (readFileSync(this.path, "utf8").trim() as Hex) : undefined; }
  async has() { return this.read() !== undefined; }
  async load() { return this.read(); }
  async address() { const k = this.read(); return k ? privateKeyToAccount(k).address : undefined; }
  async create(opts: { rotate?: boolean } = {}) {
    const existing = this.read();
    if (existing && !opts.rotate) return privateKeyToAccount(existing).address;
    mkdirSync(join(this.path, ".."), { recursive: true, mode: 0o700 });
    const k = generatePrivateKey();
    writeFileSync(this.path, k, { mode: 0o600 });
    chmodSync(this.path, 0o600);
    return privateKeyToAccount(k).address;
  }
  async delete() { if (existsSync(this.path)) unlinkSync(this.path); }
}

export function defaultKeyStore(home = alHome()): KeyStore {
  return process.env.QUAYLINE_KEYCHAIN === "file" ? new FileStore(home) : new KeychainStore();
}
