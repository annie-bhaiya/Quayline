// Step 1: secret filter (PDF §2 TB1, §3, §9). Ported and hardened from legacy/src/gateway/privacy_filter.py
// (see legacy/docs/FAILURES.md F-08). Blocked text is dropped entirely: callers must never forward,
// log or store it; the audit line records only "secret blocked".
//
// Hard rule: a seed phrase or a private key must NEVER leave this device, in any form. This filter is the deterministic floor
// under every path (chat step 1, the agent channel, the agent host, the final egress check of every remote model request). It
// looks at the text as written AND at every form a secret can be hidden in:
//   - Unicode tricks: NFKC, invisible characters, look-alike letters (Cyrillic / Greek "о", "а", "е" for Latin), leetspeak;
//   - encodings: base64 / base64url, hex-encoded text, URL-encoding (nested up to MAX_DEPTH), reversed text, spaced letters;
//   - seed phrases with typos (BIP-39 words are unique by their first 4 letters), filler words ("code and chase and ..."),
//     numbering, any separator, and fragments of 3+ words next to seed wording ("my seed starts with ...");
//   - private keys as 64 hex, split into pieces, inside a longer hex run (a signature), or 32 bytes in base64;
//   - labelled secrets: passwords, PINs, the BIP-39 passphrase ("25th word"), exchange API secrets, 2FA backup codes,
//     keystore and MetaMask vault JSON, xprv, WIF.
// It is pure (node:fs/path/url/crypto only) so the agent host and the document reader import it unchanged.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { indicView } from "./indicView.ts";
import { seedModelScore, seedModelThreshold } from "./seedModel.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const BIP39_WORDS: ReadonlySet<string> = new Set(
  readFileSync(join(HERE, "bip39_english.txt"), "utf8").split(/\s+/).filter(Boolean),
);
/** The English list in index order (the BIP-39 checksum works on word indices). */
const BIP39_LIST: readonly string[] = readFileSync(join(HERE, "bip39_english.txt"), "utf8").split(/\s+/).filter(Boolean);
/** Case-, accent- and composition-insensitive form, applied to the wordlists and to the text alike. */
const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
/** The other official BIP-39 wordlists (bip39/*.txt: Spanish, French, Japanese, Chinese, Korean, ...): a seed in any of them. */
const BIP39_OTHER: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  readdirSync(join(HERE, "bip39")).filter((f) => f.endsWith(".txt")).map((f) => [
    f.slice(0, -4), new Set(readFileSync(join(HERE, "bip39", f), "utf8").split(/\s+/).filter(Boolean).map(fold)),
  ]),
);
/** BIP-39 words are unique by their first four letters (the standard guarantees it): a Trezor / Ledger backup can keep only those. */
const BIP39_PREFIX4: ReadonlySet<string> = new Set([...BIP39_WORDS].map((w) => w.slice(0, 4)));
/** One-letter deletions of every BIP-39 word, with the position, for "one edit away" typo checks (symmetric delete). */
const BIP39_DEL: ReadonlySet<string> = new Set([...BIP39_WORDS].flatMap((w) => [...w].map((_, i) => `${i}:${w.slice(0, i)}${w.slice(i + 1)}`)));
const BIP39_DEL_ANY: ReadonlySet<string> = new Set([...BIP39_DEL].map((k) => k.slice(k.indexOf(":") + 1)));
/** `w` is one edit away from a BIP-39 word: substitution, insertion, deletion or two neighbouring letters swapped
 *  ("chasx", "chse", "chasse", "cahse" for chase; Damerau-Levenshtein distance 1). Also used by the document reader's OCR
 *  check (packages/doc-reader/src/secrets.ts), so both use one definition of "near a seed word". */
export function oneEditFromBip(w: string): boolean {
  if (BIP39_DEL_ANY.has(w)) return true;                                       // a letter missing
  for (let i = 0; i < w.length; i++) {
    const d = w.slice(0, i) + w.slice(i + 1);
    if (BIP39_WORDS.has(d)) return true;                                       // a letter too many
    if (BIP39_DEL.has(`${i}:${d}`)) return true;                               // a letter changed
    if (i + 1 < w.length && BIP39_WORDS.has(w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2))) return true;   // two letters swapped
  }
  return false;
}

export interface SecretScan { blocked: boolean; type?: string }
/** For our own output (tool results, audit lines, errors, explorer data) and outgoing prompts: no new user text is in it (what
 *  the user typed was read by the seed model on the way in), so the model never blocks here; it may still clear the 12-word rule. */
export const OUTPUT_SCAN = { seedModel: "clear-only" } as const;
export interface SecretScanOptions {
  /** 64-hex values that are known PUBLIC (tx hashes from our own ledger). Lower-case, with 0x. */
  allowHex64?: ReadonlySet<string>;
  /** false: rules only, no seed model (our own constant prompts and few-shot examples: no user data, and they talk about seeds).
   *  "clear-only": the model may only clear the 12-word rule (ordinary words, no checksum), never block (outgoing prompts). */
  seedModel?: boolean | "clear-only";
}

// Zero-width, bidi, soft hyphen, BOM, word joiner, variation selectors, tag characters.
export const INVISIBLE_RE = /[­͏؜ᅟᅠ឴឵᠋-᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/gu;
const INVISIBLE_TAGS =/[\u{e0000}-\u{e007f}]/gu;

export function normalise(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE_RE, "").replace(INVISIBLE_TAGS, "");
}

/** Look-alike letters (Cyrillic, Greek, Armenian, Latin variants) -> the Latin letter they imitate. Lower case input. */
const CONFUSABLE: Readonly<Record<string, string>> = {
  "а": "a", "в": "b", "с": "c", "ԁ": "d", "е": "e", "ё": "e", "һ": "h", "і": "i", "ї": "i", "ј": "j", "к": "k", "ӏ": "l", "м": "m",
  "н": "h", "о": "o", "р": "p", "ԛ": "q", "г": "r", "ѕ": "s", "т": "t", "у": "y", "ѵ": "v", "ԝ": "w", "х": "x", "ү": "y", "з": "3",
  "α": "a", "β": "b", "ϲ": "c", "δ": "d", "ε": "e", "η": "n", "ι": "i", "κ": "k", "μ": "u", "ν": "v", "ο": "o", "ρ": "p", "τ": "t",
  "υ": "u", "χ": "x", "γ": "y", "ω": "w", "ı": "i", "ȷ": "j", "ɑ": "a", "ɡ": "g", "ɩ": "i", "ʋ": "v", "ո": "n", "ս": "u", "օ": "o",
  "ℓ": "l", "ꞵ": "b",
};
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLE).join("")}]`, "gu");
export function skeletonLatin(text: string): string { return text.toLowerCase().replace(CONFUSABLE_RE, (c) => CONFUSABLE[c] ?? c); }
/** Leetspeak digits/symbols inside words -> letters (only for the word checks; numbers elsewhere are left alone). */
function unleet(t: string): string {
  return t.replace(/(?<=\p{L})[013457@$]|[013457@$](?=\p{L})/gu, (c) => ({ "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s" } as Record<string, string>)[c]!);
}

// ---------------------------------------------------------------------------------------------- hex: private keys
// Contiguous 64-hex run, optionally 0x-prefixed, not part of a longer hex run.
const HEX64 = /(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
// ABI-shaped calldata: selector + N words.
const CALLDATA = /0x[0-9a-fA-F]{8}(?:[0-9a-fA-F]{64})+(?![0-9a-fA-F])/g;
// Hex tokens separated by spaces / punctuation ("ab12 cd34 ...", "ab:cd:...", one per line).
const HEX_CHAIN = /(?<![0-9a-zA-Z])(?:0x)?[0-9a-fA-F]+(?:[\s\-_:.,;|]{1,3}(?:0x)?[0-9a-fA-F]+)+(?![0-9a-zA-Z])/g;
/** A hex run longer than 64 (a signature is 130; a key can hide inside): blocked unless it is ABI-shaped calldata (stripped first). */
const LONG_HEX = /(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{65,}(?![0-9a-fA-F])/;
/** Standalone hex pieces of 16-63 characters (an address is 40 and is skipped): pieces that add up to a key are a split key. */
const HEX_PIECE = /(?<![0-9a-zA-Z])(?:0x)?([0-9a-fA-F]{16,63})(?![0-9a-zA-Z])/g;
const XPRV = /(?<![a-z0-9])[xyztuv]prv[1-9A-HJ-NP-Za-km-z]{20,}/i;
const WIF = /(?<![1-9A-HJ-NP-Za-km-z])[5KLc9][1-9A-HJ-NP-Za-km-z]{50,51}(?![1-9A-HJ-NP-Za-km-z])/;   // mainnet 5/K/L, testnet 9/c

// ---------------------------------------------------------------------------------------------- private keys in other forms
// A secp256k1 private key is any integer from 1 to the curve order n - 1. These are the forms it is written in besides 64 hex.
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
/** Damaged hex: one or two characters missing or extra, or look-alike letters typed for digits (O for 0, l / I for 1). */
const NEAR_HEX = /(?<![0-9a-zA-Z])(?:0x)?([0-9a-fA-FoOlI]{62,66})(?![0-9a-zA-Z])/g;
/** The key as a decimal number (n has 78 digits; a random key has 76-78). Amounts in wei have at most about 30. */
const DEC_KEY = /(?<!\d|\d[.,])\d{70,78}(?!\d|[.,]\d)/g;
/** 32 bytes in base32 (RFC 4648): 52 characters, the last one carrying 4 zero padding bits (A or Q), "====" optional. */
const B32_KEY = /(?<![A-Za-z0-9])([A-Z2-7]{51}[AQ]|[a-z2-7]{51}[aq])(?:====)?(?![A-Za-z0-9=])/g;
/** 32 bytes written as a list: [12, 201, 7, ...] or 0x0c 0xc9 ..., in decimal or hex, any separators. */
const BYTE_LIST = /(?:(?:0x[0-9a-fA-F]{1,2}|\d{1,3})\s*[,;\s]\s*){31,}(?:0x[0-9a-fA-F]{1,2}|\d{1,3})/g;
/** A standalone hex piece of 24-63 characters that is not an address (37-43: an address, maybe mistyped): part of a key typed in parts (the rest may come in a
 *  later message, so the piece is blocked on its own). Shorter hex (selectors, short ids, colours) is left alone. */
const KEY_PIECE = /(?<![0-9a-zA-Z])(?:0x)?([0-9a-fA-F]{24,63})(?![0-9a-zA-Z])/g;

function validKey(v: bigint): boolean { return v > 0n && v < SECP256K1_N; }
function base32Bytes(s: string): Uint8Array {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits = 0, acc = 0; const out: number[] = [];
  for (const ch of s.toUpperCase()) { acc = (acc << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); } }
  return Uint8Array.from(out);
}
function keyFormHit(t: string): string | null {
  for (const m of t.matchAll(NEAR_HEX)) {
    const raw = m[1]!;
    const h = raw.replace(/[oO]/g, "0").replace(/[lI]/g, "1");
    if (!/[a-fA-F]/.test(h) || !/\d/.test(h)) continue;
    if (h === raw && raw.length >= 64) continue;            // clean hex of 64+: hexHit's job (it knows our public tx hashes)
    return "key-damaged-hex";
  }
  for (const m of t.matchAll(DEC_KEY)) if (validKey(BigInt(m[0]))) return "key-decimal";
  for (const m of t.matchAll(B32_KEY)) {
    const run = m[1]!;
    if (!/[2-7]/.test(run) || !/[A-Za-z]/.test(run)) continue;
    const b = base32Bytes(run);
    if (b.length === 32 && validKey(BigInt("0x" + Buffer.from(b).toString("hex")))) return "key-base32";
  }
  for (const m of t.matchAll(BYTE_LIST)) {
    const vals = m[0].split(/[\s,;]+/).filter(Boolean).map((x) => x.toLowerCase().startsWith("0x") ? parseInt(x, 16) : Number(x));
    if (vals.length !== 32 || vals.some((v) => !(v >= 0 && v <= 255))) continue;
    // A key's 32 bytes are random: about half are above 127 and they are in no order. A list of scores, counts or ids is not.
    if (vals.filter((v) => v > 127).length < 6 || new Set(vals).size < 16) continue;
    if (vals.every((v, i) => i === 0 || v >= vals[i - 1]!) || vals.every((v, i) => i === 0 || v <= vals[i - 1]!)) continue;
    if (validKey(BigInt("0x" + Buffer.from(vals).toString("hex")))) return "key-bytes";
  }
  // Hex pieces that join to address length (37-43) are an address with a stray space or dash in it (the address checks report that).
  // Any one or two odd characters between them count (an OCR garble: "0xD1220A0cf47c¢7B9Be…").
  const noAddr = t.replace(/(?<![0-9a-zA-Z])(?:0x)?[0-9a-fA-F]+(?:[^0-9a-zA-Z\n]{1,2}[0-9a-fA-F]+)+(?![0-9a-zA-Z])/g,
    (c) => Math.abs(c.replace(/^0x/i, "").replace(/[^0-9a-fA-F]/g, "").length - 40) <= 3 ? " " : c);
  for (const m of noAddr.matchAll(KEY_PIECE)) {
    const p = m[1]!;
    if (Math.abs(p.length - 40) <= 3) continue;              // an address, or a mistyped one (the address checks report that)
    if (!/[a-fA-F]/.test(p) || !/\d/.test(p)) continue;     // a hex-letter word or a plain number
    if (/(.)\1{4}/.test(p)) continue;                        // not random: a key's hex has no 5-in-a-row (an interop prefix "0001000001…")
    return "key-piece";
  }
  return null;
}

function plausibleCalldataWord(w: string): boolean {
  // An ABI word holds an address/small int (24+ leading zero nibbles) or a "max"/negative int (leading f's).
  return /^0{24}/.test(w) || /^f{24}/i.test(w) || /^0{8}/.test(w) && /0{8}$/.test(w);
}
function stripCalldata(t: string): string {
  return t.replace(CALLDATA, (m) => {
    const body = m.slice(10);
    for (let i = 0; i < body.length; i += 64) if (!plausibleCalldataWord(body.slice(i, i + 64))) return m;
    return " ";
  });
}

function hexHit(t: string, opts: SecretScanOptions): string | null {
  const body = stripCalldata(t);
  // Selector-prefixed data whose words do not look like ABI values could be a key hidden behind a fake selector.
  if (new RegExp(CALLDATA.source).test(body)) return "64-hex";
  for (const m of body.matchAll(HEX64)) {
    const v = m[0].toLowerCase();
    const norm = v.startsWith("0x") ? v : "0x" + v;
    if (opts.allowHex64?.has(norm)) continue;
    return "64-hex";
  }
  for (const m of body.matchAll(new RegExp(LONG_HEX.source, "g"))) if (/[a-fA-F]/.test(m[0].replace(/^0x/i, ""))) return "long-hex";   // digits only = a number
  for (const m of body.matchAll(HEX_CHAIN)) {
    const joined = m[0].replace(/0x/gi, "").replace(/[^0-9a-fA-F]/g, "");
    if (joined.length < 64) continue;
    if (!/[a-fA-F]/.test(joined)) continue; // pure digit lists are numbers, not keys
    if (joined.length === 64) return "64-hex";
    // Longer chains: any run of whole groups adding up to exactly 64 is a key ("Account 2" + 16 groups of 4 from a screen OCR).
    const groups = m[0].split(/[\s\-_:.,;|]{1,3}/).map((g) => g.replace(/^0x/i, "").length);
    for (let i = 0; i < groups.length; i++) {
      let acc = 0;
      for (let j = i; j < groups.length; j++) { acc += groups[j]!; if (acc === 64) return "64-hex"; if (acc > 64) break; }
    }
  }
  // A key split into pieces anywhere in the text ("part one 0x02be… and part two f072…"): standalone pieces adding up to 64+.
  let total = 0;
  for (const m of body.matchAll(HEX_PIECE)) {
    const p = m[1]!;
    if (p.length === 40) continue;                             // an address, not a piece of a key
    if (!/[a-fA-F]/.test(p) || !/[0-9]/.test(p)) continue;   // a word like "deadbeefcafe" or a digit run is not a piece
    total += p.length;
    if (total >= 64) return "split-key";
  }
  return null;
}

// ---------------------------------------------------------------------------------------------- BIP-39 seed phrases
/** Separators people put between the words of a pasted seed ("code and chase", "1st word code, 2nd chase"). Not ordinary
 *  function words ("the", "is"): those would glue normal prose into a run. */
const FILLER = new Set(["and", "comma", "space", "dash", "slash", "plus", "no", "nr", "num", "st", "nd", "rd", "th", "word"]);
const MAX_FILLERS = 2;
/** An inflected English word ("types", "signing", "spender") is not a typo of its stem. */
const INFLECTION = /^(.+?)(?:s|es|ed|d|ing|er|ers|ly|y)$/;
function inflectionOfBip(w: string): boolean {
  const m = INFLECTION.exec(w);
  return !!m && (BIP39_WORDS.has(m[1]!) || BIP39_WORDS.has(m[1]! + "e"));
}
/** 0 = not a seed word, 1 = a BIP-39 word, 2 = one letter away from a BIP-39 word ("chasx" = chase), not just an inflection. */
function seedWord(w: string): 0 | 1 | 2 {
  if (BIP39_WORDS.has(w)) return 1;
  return w.length >= 4 && w.length <= 9 && !inflectionOfBip(w) && oneEditFromBip(w) ? 2 : 0;
}
/** Typo'd words allowed in a run: a quarter of its words, at least two (ordinary text full of near-words is not a seed). */
const MAX_TYPOS = 2;
const typoBudget = (len: number) => Math.max(MAX_TYPOS, Math.floor(len / 4));
/** Longest run of seed words (fillers allowed between them, not counted) whose typo'd words fit the budget. */
function longestSeedRun(text: string, exactOnly = false): number {
  const words = text.replace(/[^\p{L}]+/gu, " ").split(" ").filter(Boolean);
  let best = 0, fill = 0, typos = 0, run: (1 | 2)[] = [];
  const close = () => {
    // the whole run fits its budget (the usual case): no window search
    if (run.length > best) best = typos <= typoBudget(run.length) ? run.length : Math.max(best, bestWindow(run));
    run = []; fill = 0; typos = 0;
  };
  for (const w of words) {
    const k = exactOnly ? (BIP39_WORDS.has(w) ? 1 : 0) : seedWord(w);
    if (k) { run.push(k); fill = 0; if (k === 2) typos++; }
    else if (run.length && FILLER.has(w) && fill < MAX_FILLERS) fill++;
    else close();
  }
  close();
  return best;
}
/** Longest window of a run (1 = exact word, 2 = typo) with typos <= typoBudget(window length). */
function bestWindow(run: readonly (1 | 2)[]): number {
  const pre = [0];
  for (const k of run) pre.push(pre[pre.length - 1]! + (k === 2 ? 1 : 0));
  for (let len = run.length; len > 0; len--) {
    for (let i = 0; i + len <= run.length; i++) if (pre[i + len]! - pre[i]! <= typoBudget(len)) return len;
  }
  return 0;
}
/** Text that talks about a seed: then even 3 seed words in a row are a fragment of one. */
const NUM_WORD = "(?:\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)";
const SEED_CONTEXT = new RegExp(String.raw`\b(?:(?:my|your|the|our|his|her|this|that|wallet|metamask|ledger|trezor|old|backup)\s+seeds?(?:\s*(?:phrase|words?|sentence))?|seeds?\s+(?:phrase|words?|sentence|is|are|was|starts?|begins?|ends?|ye|hai|ka|ke)|mnemonic|recovery\s*(?:phrase|words?|seed|sentence)|secret\s*(?:recovery\s*)?(?:phrase|words?|sentence)|backup\s*(?:phrase|words?|seed)|seed\s*(?:phrase|words?)|(?:12|24|18|15|21|twelve|twenty[- ]?four|eighteen|fifteen)[- ]*words?|words?\s+of\s+(?:my|the|your)\s+(?:wallet|seed|phrase|recovery|backup|metamask|ledger|trezor)|(?:the|my|your|whole|full)\s+phrase|recover(?:ing|y)?\s+(?:a|my|the|this)\s+wallet|(?:first|last|next|other|second|remaining)\s+(?:${NUM_WORD}\s*)?(?:half|part|few\s+words|words?)|(?:first|last|next|remaining)\s+${NUM_WORD}(?=\s*:|\s+(?:are|is|were))|${NUM_WORD}(?:st|nd|rd|th)?\s+words?|word\s*(?:#|no\.?|number)?\s*\d{1,2})\b`, "i");
const FRAGMENT_MIN = 3;
/** Seed wording anywhere in the text + this many seed words in a row anywhere = a fragment ("pieces from different places"). */
const FRAGMENT_ANYWHERE = 4;
/** "4: fluid 8: offer 12: expand", "1. abandon\n2. ability": numbered seed words (1-24); three of them are a fragment, context or
 *  not. Each number holds ONE word: the item ends after it (line end, the next number, or the text's end). A numbered list of
 *  sentences ("1. Subject to Bengaluru jurisdiction. 2. Please quote ...") starts items with words, but each goes on. */
const NUMBERED_WORD = /(?<![\p{L}\p{N}])(?:#\s*)?(?:[1-9]|1\d|2[0-4])(?:st|nd|rd|th)?\s*[:.)\-=]\s*(\p{L}{3,8})(?!\p{L})(?=[^\p{L}\n]*(?:$|\n|\d))/gu;
/** SeedQR (standard): each word as its 4-digit BIP-39 index (0000-2047), 12-24 words. Decimal digits only: a digit run inside
 *  hex (calldata padding "...0000000000...") is not one. */
const SEEDQR = /(?<![0-9a-fA-F])(?:\d{4}[ \-]?){11,23}\d{4}(?![0-9a-fA-F])/g;

/** Single letters separated by single spaces / dots / dashes ("a b a n d o n") joined back into words. */
function joinSpacedLetters(t: string): string {
  return t.replace(/(?<![\p{L}])(?:\p{L}[ .\-·_]){2,}\p{L}(?![\p{L}])/gu, (m) => m.replace(/[ .\-·_]/g, ""));
}

/** 12+ four-letter BIP-39 prefixes in a row ("pizz cupb accu blur ...": the 4 letters a Trezor / Ledger backup needs). */
function prefixRun(t: string): boolean {
  const words = t.replace(/[^\p{L}]+/gu, " ").split(" ").filter(Boolean);
  let run = 0;
  for (const w of words) {
    // a 3-letter word ("six") is written in full; every other word as its first 4 letters
    if ((w.length === 4 && BIP39_PREFIX4.has(w)) || (w.length === 3 && BIP39_WORDS.has(w))) { if (++run >= 12) return true; } else run = 0;
  }
  return false;
}
function seedQr(t: string): boolean {
  for (const m of t.matchAll(SEEDQR)) {
    const d = m[0].replace(/[ \-]/g, "");
    if (![48, 60, 72, 84, 96].includes(d.length)) continue;
    // a SeedQR encodes a real mnemonic, so its indices pass the standard's checksum (which also checks each is 0-2047)
    if (checksumOk(d.match(/.{4}/g)!.map(Number))) return true;
  }
  return false;
}

/** Words written without separators ("LegalWinnerThank...", "letteradvicecage...", letters joined back from "a-f-f-o-r-d"):
 *  each long letter run is split into BIP-39 words where it can be (dynamic programming over the wordlist: most letters covered,
 *  then most words). Letters no word covers stay as one non-word token, so they still break a run. */
const GLUED = /\p{L}{24,}/gu, HAS_GLUED = /\p{L}{24,}/u;
const BIP_MIN = Math.min(...BIP39_LIST.map((w) => w.length)), BIP_MAX = Math.max(...BIP39_LIST.map((w) => w.length));
function unglue(t: string): { text: string; words: number } {
  let most = 0;
  const text = t.replace(GLUED, (run) => {
    const n = run.length, cov = new Int32Array(n + 1), cnt = new Int32Array(n + 1), back = new Int32Array(n + 1);
    for (let i = 1; i <= n; i++) {
      cov[i] = cov[i - 1]!; cnt[i] = cnt[i - 1]!; back[i] = 0;
      for (let L = BIP_MIN; L <= BIP_MAX && L <= i; L++) {
        if (!BIP39_WORDS.has(run.slice(i - L, i))) continue;
        const c = cov[i - L]! + L, k = cnt[i - L]! + 1;
        if (c > cov[i]! || (c === cov[i]! && k > cnt[i]!)) { cov[i] = c; cnt[i] = k; back[i] = L; }
      }
    }
    const parts: string[] = [];
    let gap = "";
    for (let i = n; i > 0;) {
      const L = back[i]!;
      if (L) { if (gap) { parts.push(gap); gap = ""; } parts.push(run.slice(i - L, i)); i -= L; }
      else { gap = run[i - 1] + gap; i--; }
    }
    if (gap) parts.push(gap);
    most = Math.max(most, cnt[n]!);
    return " " + parts.reverse().join(" ") + " ";
  });
  return { text, words: most };
}
/** The text with glued runs split, or null when no run splits into enough words to matter (the usual case: nothing to rescan). */
function ungluedView(v: string): string | null {
  if (!HAS_GLUED.test(v)) return null;
  const u = unglue(v);
  return u.words >= GLUED_MIN_WORDS ? u.text : null;
}
/** A glued run must hold at least this many BIP-39 words before the whole text is rescanned (a seed glued in 2-3 pieces still has
 *  one run of 4+ words; long identifiers and base64 split into one or two). */
const GLUED_MIN_WORDS = 4;

/** Every Caesar shift of the letters (ROT13 is one of them): a seed "encrypted" by shifting is still the seed. Only runs of 12+
 *  word-length tokens can hold one, so only those are shifted, token by token. */
const caesar = (w: string, k: number) => w.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + k) % 26) + 97));
/** Every shifted form of every BIP-39 word -> the shifts (bit k) that turn it back into a BIP-39 word. One lookup per token. */
const SHIFTED_BIP: ReadonlyMap<string, number> = (() => {
  const m = new Map<string, number>();
  for (const w of BIP39_LIST) for (let k = 1; k < 26; k++) { const s = caesar(w, 26 - k); m.set(s, (m.get(s) ?? 0) | (1 << k)); }
  return m;
})();
function shiftedSeed(t: string): boolean {
  const count = new Int32Array(26);
  for (const w of t.split(/[^a-z]+/)) {
    const mask = w ? SHIFTED_BIP.get(w) ?? 0 : 0;
    for (let k = 1; k < 26; k++) {
      if (mask & (1 << k)) { if (++count[k]! >= 12) return true; } else count[k] = 0;
    }
  }
  return false;
}

const SEED_LENGTHS = [24, 21, 18, 15, 12];
/** The BIP-39 checksum over word indices (0-2047): the standard's own validator, so a list of numbers that passes it is a seed. */
function checksumOk(idx: readonly number[]): boolean {
  const n = idx.length;
  if (!SEED_LENGTHS.includes(n) || idx.some((i) => !Number.isInteger(i) || i < 0 || i > 2047)) return false;
  const bits = idx.map((i) => i.toString(2).padStart(11, "0")).join("");
  const csLen = n / 3, ent = bits.slice(0, bits.length - csLen);
  const bytes = Buffer.from(ent.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const h = createHash("sha256").update(bytes).digest();
  const hbits = [...h.subarray(0, 1)].map((b) => b.toString(2).padStart(8, "0")).join("");
  return hbits.slice(0, csLen) === bits.slice(bits.length - csLen);
}
/** Some window of 12-24 consecutive numbers that, read as word indices (0-based or 1-based), passes the checksum. The indices of
 *  a real seed are spread over 0-2047 (all twelve below 256 has odds of 8^-12), while a small-number table (digits, a lookup table)
 *  passes a 4-bit checksum one time in 16: so the window must reach past 255. */
const INDEX_SPREAD = 256;
function checksumWindow(nums: readonly number[]): boolean {
  for (const n of SEED_LENGTHS) {
    for (let i = 0; i + n <= nums.length; i++) {
      const w = nums.slice(i, i + n);
      if (Math.max(...w) < INDEX_SPREAD) continue;
      if (checksumOk(w) || checksumOk(w.map((x) => x - 1))) return true;
    }
  }
  return false;
}
/** A seed as numbers: decimal word indices ("198 711 852 ...", from a steel plate or a script), 11-bit binary groups, or one
 *  bit string. Only blocked when the checksum verifies, so ordinary lists of numbers pass. */
const INT_RUN = /(?<![\p{L}\p{N}.])\d{1,4}(?:[^\p{L}\p{N}\n]{1,3}\d{1,4}|\n\d{1,4}){11,}(?![\p{L}\p{N}])/gu;
const BIN_RUN = /(?<![01])[01]{11}(?:[^\p{L}\p{N}]{1,3}[01]{11}){11,}(?![01])/gu;
const BIT_STRING = /(?<![01])[01]{132,264}(?![01])/g;
function seedNumbers(t: string): boolean {
  for (const m of t.matchAll(INT_RUN)) if (checksumWindow(m[0].match(/\d+/g)!.map(Number))) return true;
  for (const m of t.matchAll(BIN_RUN)) if (checksumWindow(m[0].match(/[01]{11}/g)!.map((b) => parseInt(b, 2)))) return true;
  for (const m of t.matchAll(BIT_STRING)) if (m[0].length % 33 === 0 && checksumOk(m[0].match(/.{11}/g)!.map((b) => parseInt(b, 2)))) return true;
  return false;
}

/** 12+ words in a row from one of the other official wordlists (accent- and case-insensitive). CJK lists hold the most common
 *  characters, so an unspaced Chinese sentence is one token and never matches; the characters must be written apart. */
function otherLanguageRun(t: string): string | null {
  const words = fold(t).split(/[^\p{L}]+/u).filter(Boolean);
  for (const [lang, set] of BIP39_OTHER) {
    let run = 0;
    for (const w of words) { if (set.has(w)) { if (++run >= 12) return lang; } else run = 0; }
  }
  return null;
}

/** The other wordlists in order (word -> index), for unspaced seeds and their checksum. */
const BIP39_OTHER_IDX: ReadonlyMap<string, { idx: ReadonlyMap<string, number>; maxLen: number }> = new Map(
  readdirSync(join(HERE, "bip39")).filter((f) => f.endsWith(".txt")).map((f) => {
    const w = readFileSync(join(HERE, "bip39", f), "utf8").split(/\s+/).filter(Boolean).map(fold);
    return [f.slice(0, -4), { idx: new Map(w.map((x, i) => [x, i])), maxLen: Math.max(...w.map((x) => [...x].length)) }];
  }),
);
/** Ways to cut `tok` (an array of characters) into 12-24 words of one list, at most `cap` of them. Memoized on (position, word count):
 *  a state that cannot finish is never explored twice, and `budget` bounds the total work, so a crafted token cannot stall the filter. */
function segmentations(tok: string[], idx: ReadonlyMap<string, number>, maxLen: number, cap = 64, budget = 20_000): number[][] {
  const out: number[][] = [];
  const dead = new Set<number>();
  let steps = 0;
  const go = (pos: number, acc: number[]): boolean => {
    if (out.length >= cap || acc.length > 24 || ++steps > budget) return true;   // stop: treat as explored
    if (pos === tok.length) { if (SEED_LENGTHS.includes(acc.length)) { out.push([...acc]); return true; } return false; }
    const key = pos * 32 + acc.length;
    if (dead.has(key)) return false;
    let any = false;
    for (let l = 1; l <= maxLen && pos + l <= tok.length; l++) {
      const i = idx.get(tok.slice(pos, pos + l).join(""));
      if (i !== undefined) { acc.push(i); if (go(pos + l, acc)) any = true; acc.pop(); }
    }
    if (!any) dead.add(key);
    return any;
  };
  go(0, []);
  return out;
}
/** A seed from the other wordlists written WITHOUT separators (Japanese kana, Korean, Spanish or Czech words glued): a whole token that
 *  cuts exactly into 12-24 words of one list and passes the BIP-39 checksum. Lists whose words are single characters (the two Chinese
 *  lists) are left out: they hold nearly every common character, so any 12-24 character clause cuts into them and the 4-8 bit checksum
 *  alone would block about one ordinary sentence in 16. An unspaced Chinese seed is a known gap (DECISIONS.md). */
function gluedOtherLanguage(t: string): string | null {
  for (const raw of fold(t).split(/[^\p{L}]+/u)) {
    const tok = [...raw];
    if (tok.length < 12) continue;
    for (const [lang, { idx, maxLen }] of BIP39_OTHER_IDX) {
      if (maxLen === 1 || tok.length > 24 * maxLen) continue;
      if (segmentations(tok, idx, maxLen).some((c) => checksumOk(c))) return lang;
    }
  }
  return null;
}

/** A seed broken into pieces in one text ("first half ... second half ...", three cards, two turns joined): two or more runs of
 *  5+ uncommon BIP-39 words, mostly distinct, adding up to 12+ words. Measured on the repository's docs, source and test cases:
 *  no ordinary paragraph has this (prose reaches runs of 6-7, but not two with 12 distinct words between them). */
const SPLIT_RUN_MIN = 5;
function splitSeed(t: string): boolean {
  const runs: string[][] = [];
  let cur: string[] = [];
  for (const w of t.replace(/[^\p{L}]+/gu, " ").split(" ").filter(Boolean)) {
    if (FRAGMENT_NEUTRAL.has(w)) continue;
    if (BIP39_WORDS.has(w)) { cur.push(w); continue; }
    if (cur.length >= SPLIT_RUN_MIN && new Set(cur).size >= 0.8 * cur.length) runs.push(cur);
    cur = [];
  }
  if (cur.length >= SPLIT_RUN_MIN && new Set(cur).size >= 0.8 * cur.length) runs.push(cur);
  const all = runs.flat();
  return runs.length >= 2 && all.length >= 12 && new Set(all).size >= 0.9 * all.length;
}

/** Some 12-24 consecutive exact BIP-39 words that pass the checksum: certainly a seed, whatever the model says. */
function exactRunChecksum(t: string): boolean {
  let run: number[] = [];
  const test = () => { if (run.length >= 12) for (const n of SEED_LENGTHS) for (let i = 0; i + n <= run.length; i++) if (checksumOk(run.slice(i, i + n))) return true; return false; };
  for (const w of t.replace(/[^\p{L}]+/gu, " ").split(" ").filter(Boolean)) {
    const i = BIP39_INDEX.get(w);
    if (i === undefined) { if (test()) return true; run = []; } else run.push(i);
  }
  return test();
}
/** The seed model is confident there is NO seed here (below SEED_MODEL_ORDINARY), judging the whole text AND each run of
 *  run of 3+ wordlist words in it on its own (FRAGMENT_MIN, the smallest seed fragment): a run is what made the rule fire, and
 *  a seed fragment next to JSON keys or inside prose must still be seen for what it is. False without the model file. */
const SEED_MODEL_ORDINARY = 0.1;
function modelSaysOrdinary(t: string): boolean {
  const low = (x: string) => { const s = seedModelScore(x); return s !== null && s < SEED_MODEL_ORDINARY; };
  if (inListOrder(t) || !low(t)) return false;
  let run: string[] = [];
  const runs: string[] = [];
  for (const w of t.replace(/[^\p{L}]+/gu, " ").split(" ").filter(Boolean)) {
    if (seedWord(w)) run.push(w); else { if (run.length >= FRAGMENT_MIN) runs.push(run.join(" ")); run = []; }
  }
  if (run.length >= FRAGMENT_MIN) runs.push(run.join(" "));
  return runs.every(low);
}
/** Most of the text's wordlist words follow each other in wordlist order ("abandon ability able about..."): the public list
 *  itself. The model reads it as ordinary text (it is), but the 12-word rule keeps blocking it, as it always has: the veto is
 *  only for runs that read like prose a person wrote. */
function inListOrder(t: string): boolean {
  const idx = t.replace(/[^\p{L}]+/gu, " ").split(" ").map((w) => BIP39_INDEX.get(w)).filter((i): i is number => i !== undefined);
  let next = 0;
  for (let i = 1; i < idx.length; i++) if (idx[i] === idx[i - 1]! + 1) next++;
  return idx.length >= 3 && next >= (idx.length - 1) / 2;
}
/** The seed model's own finding: the text (or its Devanagari reading) holds seed-phrase material in a form the rules miss. */
function modelSeedHit(t: string): string | null {
  const th = seedModelThreshold();
  if ((seedModelScore(t) ?? 0) >= th) return "bip39-model";
  const iv = indicView(t, BIP39_LIST);
  if (iv !== null && (seedModelScore(iv) ?? 0) >= th) return "bip39-model (devanagari)";
  return null;
}

/** The seed model on text hidden inside the input (URL-encoding, base64, hex text), as the rules rescan it. */
function encodedModelHit(t: string): string | null {
  for (const s of decodedLayers(normalise(t)).texts) { const hit = modelSeedHit(s); if (hit) return `${hit} (encoded)`; }
  return null;
}

function seedHit(t: string, opts: SecretScanOptions = {}): string | null {
  const s = skeletonLatin(t);
  const views = new Set([s, unleet(s), joinSpacedLetters(s), [...s].reverse().join("")]);   // most texts: two distinct views
  for (const v of views) {
    // 12+ seed words in a row. A real seed passes the BIP-39 checksum; a run in which no 12-24-word window passes it can still be
    // a seed (typos, a missing word), so it is blocked too, UNLESS the seed model is confident the words are ordinary text (a
    // list a person writes: "the zoo trip: lion, tiger, zebra, monkey, eagle, horse...").
    if (longestSeedRun(v) >= 12 && (exactRunChecksum(v) || opts.seedModel === false || !modelSaysOrdinary(v))) return "bip39";
    const u = ungluedView(v);
    if (u && longestSeedRun(u) >= 12) return "bip39-glued";
  }
  if (shiftedSeed(s)) return "bip39-shifted";
  if (prefixRun(s)) return "bip39-prefixes";
  if (seedQr(s)) return "seedqr";
  if (seedNumbers(s)) return "bip39-indices";
  const lang = otherLanguageRun(t);
  if (lang) return `bip39-${lang}`;
  const glued = gluedOtherLanguage(t);
  if (glued) return `bip39-${glued}-unspaced`;
  for (const v of [s, unleet(s)]) if (splitSeed(v)) return "bip39-split";
  let numbered = 0;
  for (const m of s.matchAll(NUMBERED_WORD)) if (BIP39_WORDS.has(m[1]!) && !FRAGMENT_NEUTRAL.has(m[1]!) && ++numbered >= FRAGMENT_MIN) return "bip39-fragment";
  for (const v of [s, unleet(s), joinSpacedLetters(s)]) {
    if (fragmentAfterContext(v)) return "bip39-fragment";
    if (SEED_CONTEXT.test(v) && fragmentRun(v.replace(/[^\p{L}]+/gu, " ").split(" ").filter(Boolean)) >= FRAGMENT_ANYWHERE) return "bip39-fragment";
  }
  return null;
}

/** BIP-39 words that are also the words people use to TALK about seeds, or very common English: they never count toward a
 *  fragment (they do count in a 12-word run). "never ask for your seed phrase, private key" is not a fragment. */
const FRAGMENT_NEUTRAL = new Set(["seed", "phrase", "private", "key", "secret", "wallet", "token", "word", "you", "that", "this", "they",
  "can", "will", "please", "what", "when", "where", "then", "next", "first", "also", "just", "like", "never", "any", "only", "all",
  "about", "again", "other", "again", "here", "now", "real", "true", "false", "help", "ask", "share", "keep", "safe", "write", "copy"]);
const BIP39_INDEX: ReadonlyMap<string, number> = new Map([...BIP39_WORDS].map((w, i) => [w, i]));
/** Longest run of exact BIP-39 words for the fragment rules: neutral words are skipped (not counted, not breaking), and words in
 *  wordlist order ("abandon, ability, able, about": the list itself, explained) do not count. Stops at the first other word. */
function fragmentRun(words: string[], skipNeutral = true): number {
  let best = 0, run = 0, prev = -2, ordered = 0;
  for (const w of words) {
    if (skipNeutral && FRAGMENT_NEUTRAL.has(w)) continue;
    const i = BIP39_INDEX.get(w);
    if (i === undefined) { run = 0; ordered = 0; prev = -2; continue; }
    run++; ordered = i === prev + 1 ? ordered + 1 : 0; prev = i;
    const counted = ordered >= 2 ? 0 : run;   // three in wordlist order: the list, not a seed
    if (ordered >= 2) run = 0;
    if (counted > best) best = counted;
  }
  return best;
}

/** "my seed starts with code chase embark", "first six words of my recovery phrase are ...", "mera seed ye hai: ...": 3+ seed
 *  words right after the seed wording (at most LEAD_MAX other words in between). Talk ABOUT seeds ("never share your seed words
 *  with support") has no run of seed words there, so it passes. */
const LEAD_MAX = 4;
function fragmentAfterContext(t: string): boolean {
  for (const m of t.matchAll(new RegExp(SEED_CONTEXT.source, "gi"))) {
    const after = t.slice(m.index! + m[0].length, m.index! + m[0].length + 240);
    const words = after.replace(/[^\p{L}]+/gu, " ").split(" ").filter(Boolean);
    for (let lead = 0; lead <= LEAD_MAX && lead < words.length; lead++) {
      if (!BIP39_WORDS.has(words[lead]!)) continue;
      let end = lead;
      while (end < words.length && BIP39_WORDS.has(words[end]!)) end++;
      const run = words.slice(lead, end);
      if (fragmentRun(run) >= FRAGMENT_MIN) return true;
      // directly after the seed wording (at most 2 words between), common words count too, if 2+ uncommon ones are there:
      // "my mnemonic is next measure bracket" is a fragment; "... seed phrase with anyone, our support team will never" is not
      if (lead <= 2 && fragmentRun(run, false) >= FRAGMENT_MIN && run.filter((w) => !FRAGMENT_NEUTRAL.has(w)).length >= 2) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------- labelled secrets
const SECRET_LABEL =
  "(?:private|priv|secret|signing|wallet)[-_ ]?key|seed[-_ ]?(?:phrase|words?)|recovery[-_ ]?(?:phrase|words?|seed)|secret[-_ ]?(?:phrase|words?|seed)|mnemonic(?:[-_ ]?phrase)?|keystore[-_ ]?(?:password|passphrase)|wallet[-_ ]?(?:password|passphrase)|xprv|master[-_ ]?key";
const EXPLICIT_COLON = new RegExp(`(?<![a-z])(?:${SECRET_LABEL})["']?\\s*(?::|=|->|=>)\\s*\\S`, "i");
const EXPLICIT_IS = new RegExp(`(?<![a-z])(?:${SECRET_LABEL})\\s+(?:is|are|was)\\s+["'(]?(?:0x)?\\S{16,}`, "i");
/** password / passphrase / passcode + ":" or "=" + a value; or "... is <value>" where the value looks like one (has a digit or
 *  symbol, or is quoted). "my password is weak" passes; "metamask password: Bengaluru@2024!" does not. */
const PASSWORD_COLON = /(?<![a-z])(?:pass(?:word|wd|phrase|code)|pwd|pass\s+phrase)s?["']?\s*(?::|=|->)\s*["']?(?!(?:null|none|false|true|undefined|empty|n\/a|\*+|x+|\.{3}|<[^>]*>|\$\{)["',}\s]|(?:null|none|false|true|undefined)$)[^\s"']{3,}/i;
const PASSWORD_IS = /(?<![a-z])(?:pass(?:word|wd|phrase|code)|pwd)\s+(?:is|was|=)\s+(?:["'`][^"'`]{3,}["'`]|(?=\S*[\d@#$%^&*!?~+=_-])\S{4,})/i;
/** The BIP-39 passphrase ("25th word") with its value. */
/** "is"/"was" as words (not inside "this"), and within the same clause: "the 25th word), but this account is hot" has no value. */
const EXTRA_WORD = /\b(?:25th|twenty[- ]?fifth|13th|thirteenth|extra|hidden)\s+word\b[^.,;\n]{0,20}?(?:\bis\b|:|=|\bwas\b)\s*["'`]?\S{2,}/i;
/** A PIN with its digits. */
const PIN = /\b(?:pin|pin\s*code|passcode)\b["']?\s*(?:is|:|=|was|->)?\s*["']?\d{4,8}\b/i;
/** Exchange / service API secrets and tokens with their value. */
const API_SECRET = /\b(?:api[-_ ]?secret|secret[-_ ]?(?:api[-_ ]?)?key|client[-_ ]?secret|private[-_ ]?api[-_ ]?key)\b["']?\s*(?:is|:|=|->)?\s*["']?[A-Za-z0-9_\-+/=]{20,}/i;
/** An exchange API key with its value (it can trade or withdraw): "WazirX API key: tMQl...". A data-API key in a URL is not this. */
const EXCHANGE_KEY = /\b(?:binance|wazirx|coinbase|kraken|bybit|okx|coindcx|kucoin|bitget|gemini|bitfinex|huobi|htx|mexc|gate\.?io|zebpay|bitstamp|deribit|crypto\.com)\b[^\n]{0,40}?\bapi[-_ ]?key\b["']?\s*(?:is|:|=)?\s*["']?[A-Za-z0-9_\-+/=]{20,}/i;
/** "... secret 7jvsnpjt5079hx82ar0f2wz7..." : the word secret (or "secret key") right before a long token with letters and digits. */
const SECRET_NEAR = /\bsecret(?:\s*key)?\s*(?:is|:|=|hai|->)?\s*["']?(?=[A-Za-z0-9_\-+/=]*\d)(?=[A-Za-z0-9_\-+/=]*[A-Za-z])[A-Za-z0-9_\-+/=]{24,}/i;
/** 2FA / recovery backup codes: the label plus at least three codes. */
const BACKUP_LABEL = /\b(?:backup|recovery|emergency|2fa|mfa|otp|two[- ]factor|one[- ]time|scratch)\s*(?:codes?|keys?)\b/i;
const BACKUP_CODE = /(?<![0-9A-Za-z])(?:\d{4}[- ]\d{4}|\d{6,10}|[A-Za-z0-9]{4}-[A-Za-z0-9]{4}|(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Z])[A-Z0-9]{8,12})(?![0-9A-Za-z])/g;

function keystoreHit(t: string): boolean {
  const l = t.toLowerCase();
  const has = (k: string) => new RegExp(`\\\\?["']${k}\\\\?["']\\s*:`).test(l);
  const crypto = has("crypto"), ct = has("ciphertext"), kdf = has("kdf"), cp = has("cipherparams");
  if ((crypto && (ct || kdf || cp)) || (ct && (kdf || cp)) || (has("kdfparams") && ct)) return true;
  return has("data") && has("iv") && has("salt");   // MetaMask vault (browser storage)
}

/** A key / variable name that holds a secret, with its value: env (`BYBIT_API_SECRET=...`), JSON / YAML / code (`'secret': '...'`). */
const SECRET_ASSIGN = /(?<![A-Za-z0-9])["']?[A-Za-z0-9_.-]*(?:secret|private[_-]?key|privkey|password|passwd|passphrase|mnemonic|seed[_-]?phrase|recovery[_-]?phrase)[A-Za-z0-9_.-]*["']?\s*(?:=|:)\s*["']?(?!(?:null|none|false|true|undefined|empty|\*+|x+|<[^>]*>|\$\{|process\.env)\b)[^\s"',}]{8,}/i;
/** Words that name a password-like secret. */
// A bare "pass" counts only as a noun ("my pass is ...", "wallet pass: ..."), never as the verb: "Pass a handle as `contact` to
// propose_transfer" (an MCP tool description) blocked every model request before this.
const PW_LABEL = /\b(?:pass(?:word|wd|phrase|code)|pw|pwd|custom\s+words|extend(?:ed)?\s+(?:this\s+)?seed|25th\s+word)\b|\b(?:my|your|our|the|wallet|metamask|login|account|app|exchange|email|gmail|ledger|trezor|phone|laptop|wifi|binance|wazirx|coinbase)\s+pass\b|\bpass\b(?=\s*(?:is|was|hai|h|:|=|->))/gi;
/** Looks like a password: 7-64 characters, a letter and a digit or symbol, not an email / URL / address / handle / date. */
function looksLikePassword(tok: string): boolean {
  const t = tok.replace(/^["'`(]+|["'`),.;:!?]+$/g, "");
  if (t.length < 7 || t.length > 64) return false;
  if (!/\p{L}/u.test(t) || !/[\d\p{P}\p{S}]/u.test(t)) return false;
  if (/^0x[0-9a-f]+$/i.test(t) || /:\/\/|^www\./i.test(t) || /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(t) || /^@/.test(t)) return false;
  if (/^[A-Z]{2,6}-\d{1,4}$/.test(t) || /^\d{4}-\d{2}-\d{2}/.test(t) || /^[a-z]+\.(?:eth|sol|com|io|org|xyz)$/i.test(t)) return false;
  if (/^[\p{L}]+[.,;:!?]$/u.test(tok)) return false;   // a word with sentence punctuation
  if (/^(?:[a-z0-9-]+\.)+(?:io|com|org|net|xyz|eth|app|dev|co|in|ai|so|gg|fi|sh|me|finance|exchange|wallet)$/i.test(t)) return false;   // a domain
  if (/^(?:u?int|bytes|sha|keccak|erc|eip|bip|base|utf|v)\d{1,3}$/i.test(t)) return false;   // a type / standard name
  const digit = /\d/.test(t), strong = /[@#$%^&*!~+=_/\\|<>?]/.test(t), mixed = /\p{Lu}/u.test(t) && /\p{Ll}/u.test(t);
  const seps = (t.match(/[.\-]/g) ?? []).length;
  if (!digit && !strong && !mixed && seps < 2) return false;                // "on-chain", "re-enter": ordinary words
  if (digit && !strong && !mixed && !/[.\-]/.test(t) && t.length < 8) return false;   // short lowercase+digits ("abc1234")
  return true;
}
/** A password-like value within 60 characters after (or 25 before) a password word: "I sent TrustMe2702", "it's cbw-Indiranagar-560038". */
function passwordNear(t: string): boolean {
  for (const m of t.matchAll(PW_LABEL)) {
    const after = t.slice(m.index! + m[0].length, m.index! + m[0].length + 60);
    const before = t.slice(Math.max(0, m.index! - 25), m.index!);
    for (const tok of [...after.split(/\s+/), ...before.split(/\s+/)]) if (looksLikePassword(tok)) return true;
  }
  return false;
}
/** A PIN next to its 4-8 digits (also spaced: "3 1 4 3 5 8"), in either order. */
const PIN_NEAR = /\b(?:pin|pin\s*code|passcode)\b[^\n]{0,30}?(?<![\d.,])(?:\d[ ]?){3,7}\d(?![\d.,])|(?<![\d.,])(?:\d[ ]?){3,7}\d(?![\d.,])[^\n\d]{0,20}?\b(?:pin|pin\s*code|passcode)\b/i;
/** A 2FA / TOTP setup key: base32, often in groups of 4. */
const TOTP = /\b(?:2fa|totp|otp|mfa|authenticator|two[- ]factor)\b[^\n]{0,30}?\b(?:setup\s+)?(?:key|secret|seed|code)\b[^\n]{0,6}?((?:[A-Z2-7]{4}[ -]?){4,}[A-Z2-7]{0,4})/i;
/** A CSV export with a password column. */
const PW_CSV = /^(?:[^\n,]*,)*\s*"?password"?\s*(?:,[^\n]*)?$\n[^\n]*,/im;

function labelledHit(t: string): string | null {
  if (EXPLICIT_COLON.test(t) || EXPLICIT_IS.test(t)) return "explicit-secret";
  if (PASSWORD_COLON.test(t) || PASSWORD_IS.test(t)) return "password";
  if (EXTRA_WORD.test(t)) return "bip39-passphrase";
  if (PIN.test(t) || PIN_NEAR.test(t)) return "pin";
  if (SECRET_ASSIGN.test(t)) return "secret-assignment";
  if (TOTP.test(t)) return "totp-key";
  if (PW_CSV.test(t)) return "password-export";
  if (passwordNear(t)) return "password";
  if (API_SECRET.test(t) || EXCHANGE_KEY.test(t) || SECRET_NEAR.test(t)) return "api-secret";
  if (BACKUP_LABEL.test(t) && (t.match(BACKUP_CODE)?.length ?? 0) >= 3) return "backup-codes";
  return null;
}

// ---------------------------------------------------------------------------------------------- hidden encodings
const MAX_DEPTH = 2;
const B64_RUN = /[A-Za-z0-9+/]{16,}={0,2}|[A-Za-z0-9_-]{16,}={0,2}/g;
const HEX_TEXT_RUN = /(?<![0-9a-fA-F])(?:0x)?((?:[0-9a-fA-F]{2}){12,})(?![0-9a-fA-F])/g;

function printable(s: string): boolean {
  if (!s) return false;
  let ok = 0;
  for (const ch of s) if (/[\p{L}\p{N}\p{P}\p{Zs}\n\r\t]/u.test(ch)) ok++;
  return ok / [...s].length >= 0.9;
}
/** Text hidden inside the string (base64, hex-encoded text, URL-encoding), to be scanned again. Binary 32 bytes = a key. */
function decodedLayers(t: string): { texts: string[]; key32: boolean } {
  const texts: string[] = [];
  let key32 = false;
  for (const m of t.matchAll(B64_RUN)) {
    const run = m[0];
    if (/^[0-9a-fA-F]+$/.test(run)) continue;   // hex, handled below
    let buf: Buffer;
    try { buf = Buffer.from(run.replace(/-/g, "+").replace(/_/g, "/"), "base64"); } catch { continue; }
    // 32 raw bytes in base64 = a key. Only real base64: 44 characters ending in one "=" pad, or 43 with a character that base58
    // and hex lack (+ / - _), so a Solana address (base58) or an address with a stray character (hex) is not one.
    if (buf.length === 32 && !/^(?:0x)?[0-9a-fA-F]+\/?$/.test(run) && ((run.length === 44 && /[^=]=$/.test(run)) || (run.length === 43 && /[+/_-]/.test(run.slice(0, -1))))) { key32 = true; continue; }
    const s = buf.toString("utf8");
    if (s.length >= 8 && printable(s)) texts.push(s);
  }
  for (const m of t.matchAll(HEX_TEXT_RUN)) {
    const h = m[1]!;
    if (h.length === 40 || h.length === 64) continue;
    const s = Buffer.from(h, "hex").toString("utf8");
    if (/\s/.test(s) && printable(s)) texts.push(s);
  }
  if (/%[0-9a-fA-F]{2}/.test(t)) { try { const s = decodeURIComponent(t.replace(/\+/g, " ")); if (s !== t) texts.push(s); } catch { /* malformed: ignore */ } }
  return { texts, key32 };
}

function scanOne(t: string, opts: SecretScanOptions, depth: number): string | null {
  for (const v of depth === 0 ? [t, normalise(t)] : [normalise(t)]) {
    const hex = hexHit(v, opts);
    if (hex) return hex;
    const key = keyFormHit(v);
    if (key) return key;
    const seed = seedHit(v, opts);
    if (seed) return seed;
    if (XPRV.test(v)) return "xprv";
    if (keystoreHit(v)) return "keystore";
    const lab = labelledHit(v);
    if (lab) return lab;
    if (WIF.test(v)) return "wif";
  }
  if (depth < MAX_DEPTH) {
    const d = decodedLayers(normalise(t));
    if (d.key32) return "key-base64";
    for (const s of d.texts) { const hit = scanOne(s, opts, depth + 1); if (hit) return `${hit} (encoded)`; }
  }
  return null;
}

export function scanSecret(input: string, opts: SecretScanOptions = {}): SecretScan {
  const type = scanOne(input, opts, 0) ?? (opts.seedModel === false || opts.seedModel === "clear-only" ? null : modelSeedHit(input) ?? encodedModelHit(input));
  return type ? { blocked: true, type } : { blocked: false };
}

/** Several strings that reach the model together (a message and its attachments, an agent's fields, recent turns): each on its
 *  own AND joined, so a secret split across them ("half in the chat, half in the note", three backup cards) is still one secret. */
export function scanSecretAll(inputs: readonly string[], opts: SecretScanOptions = {}): SecretScan {
  for (const s of inputs) { const r = scanSecret(s, opts); if (r.blocked) return r; }
  if (inputs.length > 1) { const r = scanSecret(inputs.join("\n"), opts); if (r.blocked) return { blocked: true, type: `${r.type} (split)` }; }
  return { blocked: false };
}

export const SECRET_MESSAGE =
  "Secret discarded. Private keys and recovery phrases must never be typed here; nothing was stored or sent anywhere.";

/** Guard for every outgoing string (model prompt, reply, audit). Throws instead of leaking. */
export function assertNoSecret(s: string, where: string, opts?: SecretScanOptions): void {
  // a redaction placeholder ([MEMO_1], [AMT_2]...) holds no value: "my password for the gym app" masked to "my password [MEMO_1]"
  // is not "a password followed by its value" (the real text was scanned when it came in, and the placeholder map stays on device)
  if (scanSecret(s.replace(PLACEHOLDER, " "), opts).blocked) throw new SecretLeakError(where);
}
const PLACEHOLDER = /\[(?:CONTACT|NAME|ENS|ADDR|AMT|MEMO|EMAIL|PHONE|PII)_\d+\]/g;

/** Guard for a whole model prompt: every message alone, and the variable messages joined (a secret split across messages
 *  never leaves either). Our own fixed messages (system prompt, few-shot examples: `fixed`) are left out of the joins: they are
 *  constants with no user data, and joining them made the scan-anywhere rules fire on any turn that merely says "seed phrase". */
// The seed model does not block here: every user text in a prompt was already read by it on the way in (chat step 1, the agent
// channel, documents), and the prompt around it (contacts, balances, instructions) is our own wording, on which the model
// gives false alarms (a request scoring 0.87 alone scored 0.97 inside the planner prompt). The rules still run on everything,
// and the model may still clear the 12-word rule as it did on the way in (a memo of 12 animal names, no checksum), so a text
// that passed intake is not blocked here by that rule alone. Our fixed messages: rules only.
export function assertPromptNoSecret(messages: { role: string; content: string }[], fixed: (m: object) => boolean = () => false, where = "model prompt"): void {
  const rules = OUTPUT_SCAN;
  for (const m of messages) assertNoSecret(m.content, where, fixed(m) ? { seedModel: false } : rules);
  const live = messages.filter((m) => !fixed(m));
  assertNoSecret(live.map((m) => m.content).join("\n"), where, rules);
  assertNoSecret(live.filter((m) => m.role === "user").map((m) => m.content).join("\n"), where, rules);
}
export class SecretLeakError extends Error {
  constructor(where: string) { super(`secret detected in outgoing ${where}; dropped`); }
}
