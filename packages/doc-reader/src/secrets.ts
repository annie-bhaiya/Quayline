// Secret detection. Reuses the orchestrator's scanner (64-hex keys, 12+ BIP-39 word runs, xprv, WIF,
// keystore JSON, "seed phrase: ..." labels). That module imports only node:fs/path/url, so importing it
// pulls none of the orchestrator's runtime dependencies. Images get one extra, OCR-specific check on top.
import { BIP39_WORDS, oneEditFromBip, scanSecret } from "../../orchestrator/src/secretFilter.ts";

/** Longest text we scan; longer input is refused by the caller before any parsing (scan cost stays bounded). */
export const MAX_SCAN_CHARS = 65_536;

export function containsSecret(text: string): boolean {
  return scanSecret(text).blocked;
}

/**
 * OCR-only: a screenshot of a recovery phrase where OCR garbled one or two words breaks the exact
 * 12-word run. Accept a run of >= 12 words in which every word is either a BIP-39 word or one edit
 * away from one (length >= 4), with at least 9 exact. Ordinary invoice prose does not produce 12
 * consecutive (near-)BIP-39 words.
 */
export function ocrMnemonicLike(text: string): boolean {
  const words = text.toLowerCase().replace(/[^a-z]+/g, " ").split(" ").filter(Boolean);
  let run = 0;
  let exact = 0;
  for (const w of words) {
    if (BIP39_WORDS.has(w)) { run++; exact++; }
    else if (w.length >= 4 && oneEditFromBip(w)) run++;
    else { run = 0; exact = 0; }
    if (run >= 12 && exact >= 9) return true;
  }
  return false;
}

/** OCR-only: a long hex run that is not an address (a private key with one misread character). */
export function ocrLongHex(text: string): boolean {
  return /[0-9a-fA-F]{50,}/.test(text.replace(/0x/gi, " "));
}
