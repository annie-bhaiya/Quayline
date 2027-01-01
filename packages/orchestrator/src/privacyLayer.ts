// The team's Python privacy layer (privacy_layer/, PRIVACY_LAYER.md, DECISIONS V-019) in front of the chat window's Cloud planner
// (V-025, V-026). It runs as a sidecar child process of the orchestrator (privacyBridge.ts: JSON lines on stdin/stdout, no port, no
// network, minimal environment, offline flags). Python FINDS (a verdict and the spans it would mask); the Redactor SUBSTITUTES,
// restores and runs the final leak check, in its one placeholder format. Local mode never uses it (nothing leaves the device).
//   QUAYLINE_PRIVACY_LAYER       auto (default: used if it starts; else the Redactor's placeholders only, and the chat window says so)
//                          | required (Cloud sends nothing without it) | off
//   QUAYLINE_PRIVACY_PYTHON      the interpreter (default <repo>/.venv/bin/python, made by scripts/privacy-setup.sh)
//   QUAYLINE_PRIVACY_NER         auto (default: the model when its files are present) | off (never load the model)
//   QUAYLINE_PRIVACY_TIMEOUT_MS  per request to the sidecar (default 15000; a timeout blocks that request)
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SidecarBridge, type FilterState, type ScanResult } from "./privacyBridge.ts";

/** The repository root (privacy_layer/, .venv/ and models/ live there). */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export interface PrivacyLayerConfig { mode: "auto" | "required" | "off"; python: string; ner: "auto" | "off"; timeoutMs: number }

export function privacyConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PrivacyLayerConfig {
  const mode = env.QUAYLINE_PRIVACY_LAYER?.trim() || "auto";
  if (mode !== "auto" && mode !== "required" && mode !== "off") throw new Error("QUAYLINE_PRIVACY_LAYER must be auto, required or off");
  const ner = env.QUAYLINE_PRIVACY_NER?.trim() || "auto";
  if (ner !== "auto" && ner !== "off") throw new Error("QUAYLINE_PRIVACY_NER must be auto or off");
  const t = Number(env.QUAYLINE_PRIVACY_TIMEOUT_MS ?? 15000);
  if (!Number.isInteger(t) || t < 1000 || t > 120_000) throw new Error("QUAYLINE_PRIVACY_TIMEOUT_MS must be 1000..120000");
  const python = env.QUAYLINE_PRIVACY_PYTHON?.trim() || join(REPO_ROOT, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return { mode, python, ner, timeoutMs: t };
}

/** The sidecar for the Cloud planner, or undefined when it is off. Not started here (main.ts starts it in the background). */
export function privacySidecar(cfg: PrivacyLayerConfig, log?: (line: string) => void): SidecarBridge | undefined {
  if (cfg.mode === "off") return undefined;
  return new SidecarBridge({
    mode: cfg.mode, python: cfg.python, script: join(REPO_ROOT, "privacy_layer", "sidecar.py"), cwd: REPO_ROOT,
    args: cfg.ner === "off" ? ["--ner", "off"] : [], timeoutMs: cfg.timeoutMs, ...(log ? { log } : {}),
  });
}

/** One word for the chat window and /api/health (never a reason that could hold user text: the bridge's reasons are fixed strings). */
export function filterStateText(st: FilterState | null): string {
  if (!st) return "off";
  if (st.state === "running") return st.ner ? "running (with the model)" : "running (without the model)";
  if (st.state === "starting") return "starting";
  return st.state === "failed" ? `failed: ${st.reason}` : `not running: ${st.reason}`;
}

/** Fixed words for the kinds a filter verdict names (never a value). */
const KIND_WORDS: Readonly<Record<string, string>> = {
  seed_phrase: "a recovery phrase", seed_fragment: "part of a recovery phrase", private_key_hex: "a private key", extended_private_key: "an extended private key",
  wif_private_key: "a private key", keystore_ciphertext: "a keystore", keystore: "a keystore", pem_private_key: "a private key", signature: "a signature",
  wc_symkey: "a WalletConnect key", bip39_passphrase: "a wallet passphrase", hw_pin: "a PIN", wallet_password: "a password", cex_api_secret: "an exchange API secret",
  backup_codes: "backup codes", hex64_unknown: "a 64-character hex value that could be a private key", secret_hex: "a secret",
  person: "a saved name", wallet_address: "an address", ens_name: "an ENS name", email: "an email address", phone: "a phone number",
  postal_address: "a postal address", social_handle: "a social handle",
};
const kindList = (kinds: readonly string[], fallback: string): string => {
  const ws = [...new Set(kinds.map((k) => KIND_WORDS[k] ?? fallback))];
  return ws.length ? (ws.length === 1 ? ws[0]! : `${ws.slice(0, -1).join(", ")} and ${ws.at(-1)}`) : fallback;
};

/** The reply for a message the filter did not pass. Names the kind only, never the value. */
export function filterRefusal(res: ScanResult, target = "the cloud model"): string {
  if (res.verdict === "REVIEW")
    return `Not sent to ${target}: the privacy filter on this device would hold this message for your review (it contains ${kindList(res.kinds, "something that may be a secret")}). There is no review screen yet, so it was blocked.`;
  if (res.blockedBy === "L0")
    return `Not sent to ${target}: the privacy filter on this device found what looks like ${kindList(res.kinds, "a secret")} in your message. Never type recovery phrases, private keys, passwords or PINs here.`;
  if (res.blockedBy === "L6")
    return `Not sent to ${target}: the privacy filter's last check still found ${kindList(res.kinds, "personal data")} in the masked message.`;
  return `Not sent to ${target}: the privacy filter could not check this message.`;
}
