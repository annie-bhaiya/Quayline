import { Entry } from "@napi-rs/keyring";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SERVICE = "quayline";
export const VAULT_KEY_ACCOUNT = "vault-key";
export const SESSION_KEY_ACCOUNT = "session-key";
/** V-050: a cloud model set up in the chat window (provider, model, base URL, API key). Delete-all removes it whatever loaded it. */
export const CLOUD_MODEL_ACCOUNT = "cloud_model";

export function alHome(): string {
  return process.env.QUAYLINE_HOME ?? join(homedir(), ".quayline");
}

const fileMode = () => process.env.QUAYLINE_KEYCHAIN === "file";
const keyFile = (account: string) => join(alHome(), "keys", account);
let warned = false;

function warnFallback(): void {
  if (warned) return;
  warned = true;
  console.error(
    "[quayline] WARNING: QUAYLINE_KEYCHAIN=file is set. Secrets are stored in 0600 files under " +
      `${join(alHome(), "keys")} INSTEAD OF the OS keychain. Development/test use only.`,
  );
}

export function getSecret(account: string): string | null {
  if (fileMode()) {
    warnFallback();
    const f = keyFile(account);
    return existsSync(f) ? readFileSync(f, "utf8") : null;
  }
  try {
    return new Entry(SERVICE, account).getPassword() ?? null;
  } catch (e) {
    throw keychainError(e);
  }
}

export function setSecret(account: string, value: string): void {
  if (fileMode()) {
    warnFallback();
    mkdirSync(join(alHome(), "keys"), { recursive: true, mode: 0o700 });
    const f = keyFile(account);
    writeFileSync(f, value, { mode: 0o600 });
    chmodSync(f, 0o600);
    return;
  }
  try {
    new Entry(SERVICE, account).setPassword(value);
  } catch (e) {
    throw keychainError(e);
  }
}

export function deleteSecret(account: string): void {
  if (fileMode()) {
    rmSync(keyFile(account), { force: true });
    return;
  }
  try {
    new Entry(SERVICE, account).deletePassword();
  } catch (e) {
    throw keychainError(e);
  }
}

function keychainError(e: unknown): Error {
  return new Error(
    `OS keychain unavailable (${(e as Error).message}). Install/start a Secret Service provider ` +
      "(gnome-keyring/KWallet) or, for development only, set QUAYLINE_KEYCHAIN=file.",
  );
}

/** Vault key: 32 random bytes hex, created on first open. */
export function getOrCreateVaultKey(): string {
  const existing = getSecret(VAULT_KEY_ACCOUNT);
  if (existing) return existing;
  const k = randomBytes(32).toString("hex");
  setSecret(VAULT_KEY_ACCOUNT, k);
  return k;
}

/** Probe the real OS keychain regardless of QUAYLINE_KEYCHAIN. */
export function probeRealKeychain(): { ok: boolean; error?: string } {
  try {
    const e = new Entry(SERVICE, "probe-" + randomBytes(4).toString("hex"));
    e.setPassword("x");
    const ok = e.getPassword() === "x";
    e.deletePassword();
    return { ok };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
