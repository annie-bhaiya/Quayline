// Seed words written in Devanagari ("अफोर्ड ऑल्टर स्पाइक" = afford alter spike), read back into BIP-39 English words for the
// seed model. Two general steps, nothing per word: the script's standard romanisation (inherent "a" after a consonant unless a
// vowel sign or virama follows, dropped at the end of a word as Hindi pronounces it), then each word matched by SOUND to the
// closest BIP-39 word. The seed model still decides whether the words form a seed. Mirrors privacy_layer/indic_view.py.

const VOWEL: Record<string, string> = { "अ": "a", "आ": "aa", "इ": "i", "ई": "ii", "उ": "u", "ऊ": "uu", "ऋ": "ri", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऑ": "o", "ऍ": "e", "ॲ": "a" };
const SIGN: Record<string, string> = { "ा": "aa", "ि": "i", "ी": "ii", "ु": "u", "ू": "uu", "ृ": "ri", "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ॉ": "o", "ॅ": "e" };
const CONS: Record<string, string> = { "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "n", "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "n", "ट": "t",
  "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n", "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n", "प": "p", "फ": "ph", "ब": "b",
  "भ": "bh", "म": "m", "य": "y", "र": "r", "ल": "l", "व": "v", "श": "sh", "ष": "sh", "स": "s", "ह": "h", "ळ": "l" };
const NUKTA: Record<string, string> = { "क": "q", "ख": "kh", "ग": "g", "ज": "z", "ड": "r", "ढ": "rh", "फ": "f", "य": "y" };
const VIRAMA = "्", NUKTA_SIGN = "़", NASAL: Record<string, string> = { "ं": "n", "ँ": "n" };
const DEVANAGARI = /[ऀ-ॿ]+/g;

export function romanise(word: string): string {
  const out: string[] = [], c = [...word];
  for (let i = 0; i < c.length;) {
    const ch = c[i]!;
    if (CONS[ch] !== undefined) {
      let nxt = c[i + 1] ?? "", base = CONS[ch]!;
      if (nxt === NUKTA_SIGN) { base = NUKTA[ch] ?? base; i++; nxt = c[i + 1] ?? ""; }
      out.push(base);
      if (nxt === VIRAMA) { i += 2; continue; }
      if (SIGN[nxt] !== undefined) { out.push(SIGN[nxt]!); i += 2; continue; }
      if (i + 1 < c.length) out.push("a");   // inherent vowel inside the word; dropped at its end (schwa deletion)
      i++; continue;
    }
    if (VOWEL[ch] !== undefined) out.push(VOWEL[ch]!);
    else if (SIGN[ch] !== undefined) out.push(SIGN[ch]!);
    else if (NASAL[ch] !== undefined) out.push(NASAL[ch]!);
    else if (ch === "ः") out.push("h");
    i++;
  }
  return out.join("");
}

const PAIRS: [string, string][] = [["chh", "c"], ["ch", "c"], ["sh", "s"], ["ph", "f"], ["bh", "b"], ["kh", "k"], ["gh", "g"], ["th", "t"],
  ["dh", "d"], ["jh", "j"], ["ck", "k"], ["qu", "kw"], ["x", "ks"], ["wh", "w"], ["w", "v"], ["q", "k"], ["z", "j"]];
/** A small phonetic key: the consonant sounds, spelled one way (English spelling and romanised Hindi meet here). */
export function phoneticKey(word: string): string {
  let w = word.toLowerCase();
  for (const [a, b] of PAIRS) w = w.split(a).join(b);
  w = w.replace(/c(?=[eiy])/g, "s").replace(/c/g, "k").replace(/(.)\1+/g, "$1");
  return w ? w[0] + w.slice(1).replace(/[aeiouy]/g, "") : w;
}
function ed(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur.push(Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    prev = cur;
  }
  return prev[b.length]!;
}

/** How close a sound match must be to count (phonetic-key edits + a fraction of spelling edits). Looser, and ordinary Hindi words
 *  start turning into BIP-39 words too (2.3% of real Hindi sentences then read as a seed, against 0.5% at this value). */
const MATCH = 1.0;
/** The BIP-39 word that sounds closest to a romanised word, if one is close enough (else null). */
const keyed = new WeakMap<readonly string[], [string, string][]>();
/** Each word with its phonetic key, computed once per wordlist. */
function keysOf(words: readonly string[]): [string, string][] {
  let k = keyed.get(words);
  if (!k) { k = words.map((w) => [w, phoneticKey(w)]); keyed.set(words, k); }
  return k;
}
export function nearestBip(rom: string, words: readonly string[]): string | null {
  const k = phoneticKey(rom);
  if (k.length < 2) return null;
  let best: string | null = null, bd = 99;
  for (const [w, kw] of keysOf(words)) {
    if (Math.abs(kw.length - k.length) > 1) continue;
    const d = ed(k, kw) + (0.3 * ed(rom, w)) / Math.max(w.length, 1);
    if (d < bd) { best = w; bd = d; }
  }
  return best !== null && bd <= MATCH ? best : null;
}

/** The text with each Devanagari word replaced by its BIP-39 reading (or its romanisation); null if there is no Devanagari. */
export function indicView(text: string, words: readonly string[]): string | null {
  if (!/[ऀ-ॿ]/.test(text)) return null;
  return text.replace(DEVANAGARI, (m) => { const r = romanise(m); return nearestBip(r, words) ?? r; });
}
