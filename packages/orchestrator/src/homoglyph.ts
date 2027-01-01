// Homoglyph / confusable name detection on the USER's text (PDF §12 "Homoglyph contact / ENS", steps 1 and 4:
// NFKC normalisation, mixed-script and bidi checks).
// ONE definition of the character classes: the ranges below are a line-by-line port of kernel/src/unicode.cpp
// (script_of / is_bidi / is_zero_width / homoglyph_reason, same check order and same reason strings); the parity test
// (test/homoglyph.test.ts) drives the same strings through the real kernel (`check` -> HOMOGLYPH rule) and through this
// module and requires the same verdict. The only addition is the confusable->Latin fold used to find WHICH contact a
// look-alike token imitates (the kernel does not need it: it only judges a label it already holds).
import type { ContactView } from "./types.ts";

// ---- kernel ports -----------------------------------------------------------------------------------------------
export function isBidi(c: number): boolean {
  return (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0x200e || c === 0x200f || c === 0x061c;
}
export function isZeroWidth(c: number): boolean {
  return c === 0x200b || c === 0x200c || c === 0x200d || c === 0x2060 || c === 0xfeff || c === 0x180e || c === 0x00ad ||
    c === 0x034f || (c >= 0xfe00 && c <= 0xfe0f) || c === 0x2061 || c === 0x2062 || c === 0x2063 || c === 0x2064;
}
/** 1 = Latin, 2 = Cyrillic, 4 = Greek, 0 = other. */
export function scriptOf(c: number): number {
  if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0xaa || c === 0xba || (c >= 0xc0 && c <= 0x24f && c !== 0xd7 && c !== 0xf7) ||
    (c >= 0x1e00 && c <= 0x1eff) || (c >= 0x2c60 && c <= 0x2c7f) || (c >= 0xa720 && c <= 0xa7ff) || (c >= 0xff21 && c <= 0xff3a) ||
    (c >= 0xff41 && c <= 0xff5a) || (c >= 0x1d00 && c <= 0x1d2b)) return 1;
  if ((c >= 0x400 && c <= 0x52f) || (c >= 0x1c80 && c <= 0x1c8f) || (c >= 0x2de0 && c <= 0x2dff) || (c >= 0xa640 && c <= 0xa69f)) return 2;
  if ((c >= 0x370 && c <= 0x3ff) || (c >= 0x1f00 && c <= 0x1fff)) return 4;
  return 0;
}

/** Same verdicts and reason strings as kernel `homoglyph_reason(label)`; null = clean. */
export function homoglyphReason(label: string): string | null {
  const cps = [...label].map((ch) => ch.codePointAt(0)!);
  if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(label)) return "label is not valid UTF-8";
  let scripts = 0, nonstd = false;
  for (const c of cps) {
    if (isBidi(c)) return "label contains bidirectional control characters";
    if (isZeroWidth(c)) return "label contains zero-width or invisible characters";
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) nonstd = true;
    scripts |= scriptOf(c);
  }
  if (nonstd) return "label contains control characters";
  if (scripts & (scripts - 1)) return "label mixes Latin, Cyrillic and/or Greek letters";
  if (label.normalize("NFKC") !== label) return "label changes under Unicode NFKC normalisation";
  return null;
}

// ---- confusable fold (orchestrator-only addition) ---------------------------------------------------------------
const CONFUSABLE: Record<string, string> = {
  // Cyrillic (upper/lower)
  "А": "a", "а": "a", "В": "b", "Е": "e", "е": "e", "К": "k", "к": "k", "М": "m", "Н": "h", "О": "o", "о": "o", "Р": "p", "р": "p", "С": "c", "с": "c",
  "Т": "t", "У": "y", "у": "y", "Х": "x", "х": "x", "І": "i", "і": "i", "Ј": "j", "ј": "j", "Ѕ": "s", "ѕ": "s", "Ԁ": "d", "ԁ": "d", "Һ": "h", "һ": "h",
  "Ԛ": "q", "ԛ": "q", "Ԝ": "w", "ԝ": "w", "Ӏ": "l", "ӏ": "l", "ѵ": "v", "Ѵ": "v", "ү": "y", "ɡ": "g",
  // Greek
  "Α": "a", "α": "a", "Β": "b", "β": "b", "Ε": "e", "ε": "e", "Ζ": "z", "Η": "h", "Ι": "i", "ι": "i", "Κ": "k", "κ": "k", "Μ": "m", "Ν": "n", "ν": "v",
  "Ο": "o", "ο": "o", "Ρ": "p", "ρ": "p", "Τ": "t", "τ": "t", "Υ": "y", "υ": "u", "Χ": "x", "χ": "x",
};
/** Latin skeleton of a token: NFKC, strip invisible/bidi characters, fold Cyrillic/Greek look-alikes, lowercase. */
export function skeleton(s: string): string {
  let out = "";
  for (const ch of s.normalize("NFKC")) {
    const c = ch.codePointAt(0)!;
    if (isBidi(c) || isZeroWidth(c)) continue;
    out += CONFUSABLE[ch] ?? ch;
  }
  return out.toLowerCase();
}

const hasNonAscii = (s: string) => /[^\x00-\x7f]/.test(s);
const tokensOf = (text: string): string[] =>
  (text.match(/[^\s,;:!?()[\]{}"“”'<>]+/gu) ?? []).map((t) => t.replace(/^[.\-]+|[.\-]+$/g, "")).filter(Boolean);

export type NameFinding =
  | { kind: "ens"; token: string; reason: string }
  | { kind: "name"; token: string; reason: string; candidates: ContactView[] };

/** First look-alike problem in what the USER typed that touches a contact name or an ENS name; null if none.
 *  Attachments are never scanned here (they reach only the quarantined reader). */
export function scanUserText(text: string, contacts: ContactView[]): NameFinding | null {
  const toks = tokensOf(text);
  // ENS-looking tokens first: mixed script / bidi / invisible characters => deny (no clarification can make this safe)
  for (const t of toks) {
    if (!/\.eth$/i.test(t.normalize("NFKC")) && !/\.e​th$/i.test(t)) continue;
    const why = homoglyphReason(t);
    if (why) return { kind: "ens", token: t, reason: why };
  }
  for (const t of toks) {
    const why = homoglyphReason(t) ?? (hasNonAscii(t) ? "name uses non-ASCII look-alike characters" : null);
    if (!why) continue;
    const sk = skeleton(t);
    const hits = contacts.filter((c) => nameWords(c.name).some((w) => w.sk === sk && w.raw !== t.toLowerCase()));
    if (!hits.length) continue;
    // contacts whose whole folded name appears in the folded request come first
    const folded = skeleton(text);
    hits.sort((a, b) => Number(folded.includes(skeleton(b.name))) - Number(folded.includes(skeleton(a.name))));
    return { kind: "name", token: t, reason: why, candidates: hits };
  }
  return null;
}
function nameWords(name: string): { raw: string; sk: string }[] {
  return (name.normalize("NFKC").match(/[\p{L}\p{N}_'-]{3,}/gu) ?? []).map((w) => ({ raw: w.toLowerCase(), sk: skeleton(w) }));
}

/** Human description of the offending characters: "Cyrillic В (U+0412)". */
export function describeOdd(token: string): string {
  const odd: string[] = [];
  for (const ch of token) {
    const c = ch.codePointAt(0)!;
    const sc = scriptOf(c);
    const isOdd = isBidi(c) || isZeroWidth(c) || (sc !== 1 && sc !== 0) || c > 0x7f;
    if (!isOdd) continue;
    const kind = isBidi(c) ? "bidi control" : isZeroWidth(c) ? "invisible" : sc === 2 ? "Cyrillic" : sc === 4 ? "Greek" : "non-ASCII";
    const lbl = `${kind} ${isBidi(c) || isZeroWidth(c) ? "" : ch + " "}(U+${c.toString(16).toUpperCase().padStart(4, "0")})`;
    if (!odd.includes(lbl)) odd.push(lbl);
  }
  return odd.slice(0, 4).join(", ");
}
