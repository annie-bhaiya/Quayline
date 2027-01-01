// The seed-phrase model: a tiny fine-tuned BERT (tools/seed-model/) that reads a text and says how likely it is to contain
// seed-phrase material (3+ words of a real BIP-39 mnemonic, in any form), the way a person reading it would: random, unrelated
// wordlist words given as words ("part one: motor giraffe baby glimpse") score high; a list a person would write ("lion, tiger,
// zebra, monkey...", "coffee, juice, sugar...") or talk about seeds scores low.
//
// It runs here, synchronously, with no ML runtime: the weights file (seedModel/seed-model.bin, ~4 MB) is read once, and the
// forward pass is plain arithmetic. privacy_layer/seed_model.py runs the same pass on the same file (test/seedModel.test.ts and
// privacy_layer/tests/test_seed_model.py check both against vectors computed by the training code).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const SEED_MODEL_PATH = process.env.QUAYLINE_SEED_MODEL ?? join(dirname(fileURLToPath(import.meta.url)), "seedModel", "seed-model.bin");

interface Tensor { name: string; shape: number[]; kind: "q8" | "f16"; offset: number; bytes: number }
interface Header {
  format: string; threshold: number; note?: string;
  config: { hidden: number; layers: number; heads: number; intermediate: number; max_len: number; eps: number; lowercase: boolean };
  vocab: string[]; tensors: Tensor[];
}
interface Layer { q: Lin; k: Lin; v: Lin; o: Lin; ln1: Ln; f1: Lin; f2: Lin; ln2: Ln }
interface Lin { w: Float32Array; b: Float32Array; out: number; inp: number }
interface Ln { g: Float32Array; b: Float32Array }
interface Model {
  h: Header; vocab: Map<string, number>; unk: number; cls: number; sep: number;
  wordQ: Int8Array; wordScale: Float32Array; pos: Float32Array; type0: Float32Array; embLn: Ln;
  layers: Layer[]; pooler: Lin; head: Lin;
}

function f16(buf: Buffer, off: number, n: number): Float32Array {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = buf.readUInt16LE(off + 2 * i), s = x & 0x8000 ? -1 : 1, e = (x >> 10) & 0x1f, m = x & 0x3ff;
    out[i] = e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
  }
  return out;
}

let cached: Model | null | undefined;
/** The model, or null when its file is absent (the filter's rules still run; scanSecret does not fail without it). */
export function seedModel(): Model | null {
  if (cached !== undefined) return cached;
  if (!existsSync(SEED_MODEL_PATH)) return (cached = null);
  const buf = readFileSync(SEED_MODEL_PATH);
  // pinned like the OCR models: a swapped or damaged file would silently switch seed detection off, so it is refused instead
  const pin = join(dirname(SEED_MODEL_PATH), "model.json");
  if (!process.env.QUAYLINE_SEED_MODEL && existsSync(pin)) {
    const want = (JSON.parse(readFileSync(pin, "utf8")) as { sha256: string }).sha256;
    const got = createHash("sha256").update(buf).digest("hex");
    if (got !== want) throw new Error(`seed model ${SEED_MODEL_PATH} does not match its sha256 in model.json (${got.slice(0, 12)}... != ${want.slice(0, 12)}...)`);
  }
  const hlen = Number(buf.readBigUInt64LE(0));
  const h = JSON.parse(buf.subarray(8, 8 + hlen).toString("utf8")) as Header;
  if (h.format !== "seed-model/1") throw new Error(`unknown seed model format ${h.format}`);
  const base = 8 + hlen, byName = new Map(h.tensors.map((t) => [t.name, t]));
  const t = (name: string): Float32Array => {
    const x = byName.get(name); if (!x || x.kind !== "f16") throw new Error(`seed model: missing ${name}`);
    return f16(buf, base + x.offset, x.shape.reduce((a, b) => a * b, 1));
  };
  const lin = (p: string): Lin => { const x = byName.get(p + ".weight")!; return { w: t(p + ".weight"), b: t(p + ".bias"), out: x.shape[0]!, inp: x.shape[1]! }; };
  const ln = (p: string): Ln => ({ g: t(p + ".weight"), b: t(p + ".bias") });
  const we = byName.get("bert.embeddings.word_embeddings.weight")!;
  const rows = we.shape[0]!, hid = we.shape[1]!;
  const wordScale = new Float32Array(rows);
  for (let i = 0; i < rows; i++) wordScale[i] = buf.readFloatLE(base + we.offset + 4 * i);
  const wordQ = new Int8Array(buf.buffer, buf.byteOffset + base + we.offset + 4 * rows, rows * hid);
  const layers: Layer[] = [];
  for (let i = 0; i < h.config.layers; i++) {
    const p = `bert.encoder.layer.${i}`;
    layers.push({ q: lin(`${p}.attention.self.query`), k: lin(`${p}.attention.self.key`), v: lin(`${p}.attention.self.value`),
      o: lin(`${p}.attention.output.dense`), ln1: ln(`${p}.attention.output.LayerNorm`), f1: lin(`${p}.intermediate.dense`),
      f2: lin(`${p}.output.dense`), ln2: ln(`${p}.output.LayerNorm`) });
  }
  const vocab = new Map(h.vocab.map((w, i) => [w, i]));
  return (cached = {
    h, vocab, unk: vocab.get("[UNK]")!, cls: vocab.get("[CLS]")!, sep: vocab.get("[SEP]")!,
    wordQ, wordScale, pos: t("bert.embeddings.position_embeddings.weight"), type0: t("bert.embeddings.token_type_embeddings.weight").subarray(0, hid),
    embLn: ln("bert.embeddings.LayerNorm"), layers, pooler: lin("bert.pooler.dense"), head: lin("classifier"),
  });
}

// ------------------------------------------------------------------------------------------------ tokenizer (BERT uncased)
const isCjk = (c: number) => (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x20000 && c <= 0x2a6df) ||
  (c >= 0x2a700 && c <= 0x2b73f) || (c >= 0x2b740 && c <= 0x2b81f) || (c >= 0x2b820 && c <= 0x2ceaf) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0x2f800 && c <= 0x2fa1f);
const isPunct = (ch: string, c: number) => (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126) || /\p{P}/u.test(ch);
const isWs = (ch: string) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || /\p{Zs}/u.test(ch);
const isCtrl = (ch: string) => !(ch === "\t" || ch === "\n" || ch === "\r") && /[\p{Cc}\p{Cf}]/u.test(ch);

/** BERT's basic tokenizer + WordPiece, as the HF BertTokenizer (uncased) does it: the same ids for the same text. */
export function wordpiece(text: string, m: Model): number[] {
  let s = "";
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c === 0 || c === 0xfffd || isCtrl(ch)) continue;
    s += isWs(ch) ? " " : isCjk(c) ? ` ${ch} ` : ch;
  }
  const ids: number[] = [];
  for (const raw of s.split(" ")) {
    if (!raw) continue;
    const w = raw.toLowerCase().normalize("NFD").replace(/\p{Mn}/gu, "");
    let cur = "";
    const words: string[] = [];
    for (const ch of w) { if (isPunct(ch, ch.codePointAt(0)!)) { if (cur) words.push(cur); words.push(ch); cur = ""; } else cur += ch; }
    if (cur) words.push(cur);
    for (const word of words) {
      const chars = [...word];
      if (chars.length > 100) { ids.push(m.unk); continue; }
      const sub: number[] = [];
      let start = 0, bad = false;
      while (start < chars.length) {
        let end = chars.length, found = -1;
        while (start < end) {
          const piece = (start > 0 ? "##" : "") + chars.slice(start, end).join("");
          const id = m.vocab.get(piece);
          if (id !== undefined) { found = id; break; }
          end--;
        }
        if (found < 0) { bad = true; break; }
        sub.push(found); start = end;
      }
      if (bad) ids.push(m.unk); else ids.push(...sub);
    }
  }
  return ids;
}

// ------------------------------------------------------------------------------------------------ forward pass
function linear(x: Float32Array, n: number, l: Lin): Float32Array {
  const y = new Float32Array(n * l.out);
  for (let i = 0; i < n; i++) {
    const xo = i * l.inp, yo = i * l.out;
    for (let o = 0; o < l.out; o++) {
      let s = l.b[o]!; const wo = o * l.inp;
      for (let k = 0; k < l.inp; k++) s += x[xo + k]! * l.w[wo + k]!;
      y[yo + o] = s;
    }
  }
  return y;
}
function layerNorm(x: Float32Array, n: number, d: number, p: Ln, eps: number): void {
  for (let i = 0; i < n; i++) {
    const o = i * d; let mu = 0; for (let k = 0; k < d; k++) mu += x[o + k]!; mu /= d;
    let v = 0; for (let k = 0; k < d; k++) { const z = x[o + k]! - mu; v += z * z; } const inv = 1 / Math.sqrt(v / d + eps);
    for (let k = 0; k < d; k++) x[o + k] = (x[o + k]! - mu) * inv * p.g[k]! + p.b[k]!;
  }
}
/** erf, Abramowitz-Stegun 7.1.26 (|error| < 1.5e-7); the Python side uses the same formula. */
function erf(x: number): number {
  const s = x < 0 ? -1 : 1, a = Math.abs(x), t = 1 / (1 + 0.3275911 * a);
  return s * (1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a));
}

/** P(seed material) for one window of token ids (without [CLS]/[SEP]). */
function window(m: Model, ids: number[]): number {
  const { hidden: d, heads, eps } = m.h.config, n = ids.length + 2, hd = d / heads;
  const tok = [m.cls, ...ids, m.sep], x = new Float32Array(n * d);
  for (let i = 0; i < n; i++) {
    const id = tok[i]!, sc = m.wordScale[id]!;
    for (let k = 0; k < d; k++) x[i * d + k] = m.wordQ[id * d + k]! * sc + m.pos[i * d + k]! + m.type0[k]!;
  }
  layerNorm(x, n, d, m.embLn, eps);
  let h: Float32Array = x;
  for (const L of m.layers) {
    const q = linear(h, n, L.q), k = linear(h, n, L.k), v = linear(h, n, L.v), ctx = new Float32Array(n * d), sc = new Float32Array(n);
    for (let hh = 0; hh < heads; hh++) {
      const off = hh * hd;
      for (let i = 0; i < n; i++) {
        let mx = -Infinity;
        for (let j = 0; j < n; j++) { let s = 0; for (let t = 0; t < hd; t++) s += q[i * d + off + t]! * k[j * d + off + t]!; s /= Math.sqrt(hd); sc[j] = s; if (s > mx) mx = s; }
        let z = 0; for (let j = 0; j < n; j++) { sc[j] = Math.exp(sc[j]! - mx); z += sc[j]!; }
        for (let t = 0; t < hd; t++) { let s = 0; for (let j = 0; j < n; j++) s += sc[j]! * v[j * d + off + t]!; ctx[i * d + off + t] = s / z; }
      }
    }
    const a = linear(ctx, n, L.o); for (let i = 0; i < n * d; i++) a[i]! += h[i]!; layerNorm(a, n, d, L.ln1, eps);
    const f = linear(a, n, L.f1); for (let i = 0; i < f.length; i++) { const z = f[i]!; f[i] = 0.5 * z * (1 + erf(z / Math.SQRT2)); }
    const o = linear(f, n, L.f2); for (let i = 0; i < n * d; i++) o[i]! += a[i]!; layerNorm(o, n, d, L.ln2, eps);
    h = o;
  }
  const pooled = linear(h.subarray(0, d), 1, m.pooler); for (let k = 0; k < d; k++) pooled[k] = Math.tanh(pooled[k]!);
  const lg = linear(pooled, 1, m.head), mx = Math.max(lg[0]!, lg[1]!), e0 = Math.exp(lg[0]! - mx), e1 = Math.exp(lg[1]! - mx);
  return e1 / (e0 + e1);
}

/** What the model reads: long hex runs (hashes, calldata, keys, addresses) become "0x". A seed is words, never hex (hex that hides
 *  text is decoded and scanned on its own), and the model learned nothing useful from random hex. Same in training. */
export function seedModelPrep(text: string): string {
  return text.replace(/(?:0x)?[0-9a-fA-F]{16,}/g, "0x")
    .replace(/(?<![A-Za-z0-9])(?=[A-Za-z0-9]*[0-9])(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{12,}(?![A-Za-z0-9])/g, longToken)   // ids, glued leetspeak
    .replace(/[A-Za-z]{16,}/g, longToken);
}
const LEET_I: Record<string, string> = { "4": "a", "3": "e", "1": "i", "0": "o", "5": "s", "7": "t", "9": "g", "8": "b", "2": "z", "6": "g" };
const LEET_L: Record<string, string> = { ...LEET_I, "1": "l" };
/** A long token as the model should read it: its wordlist words if it splits into them (after reading leetspeak digits back as
 *  letters), else the neutral word "longword". Same as seed_model.py _words. */
function longToken(tok: string): string {
  const forms = /^[A-Za-z]+$/.test(tok) ? [tok] : [LEET_I, LEET_L].map((m) => tok.replace(/[0-9]/g, (d) => m[d] ?? d));
  for (const t of forms) { const ws = /^[A-Za-z]+$/.test(t) ? segment(t) : null; if (ws) return ws.join(" "); }
  return "longword";
}
const BIP_WORDS: ReadonlySet<string> = new Set(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "bip39_english.txt"), "utf8").split(/\s+/).filter(Boolean));
/** A long letter run split into wordlist words (most letters covered, then most words): the words if they cover 80% of the
 *  letters and are 3 or more ("AnimalAdviceBriskDegree" -> animal advice brisk degree), else null. Same as seed_model.py. */
export function segment(run: string): string[] | null {
  const t = run.toLowerCase(), n = t.length, cov = new Int32Array(n + 1), cnt = new Int32Array(n + 1), back = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) {
    cov[i] = cov[i - 1]!; cnt[i] = cnt[i - 1]!; back[i] = 0;
    for (let L = 3; L <= 8 && L <= i; L++) {
      if (!BIP_WORDS.has(t.slice(i - L, i))) continue;
      const c = cov[i - L]! + L, k = cnt[i - L]! + 1;
      if (c > cov[i]! || (c === cov[i]! && k > cnt[i]!)) { cov[i] = c; cnt[i] = k; back[i] = L; }
    }
  }
  if (cov[n]! < 0.8 * n || cnt[n]! < 3) return null;
  const out: string[] = [];
  for (let i = n; i > 0;) { const L = back[i]!; if (L) { out.push(t.slice(i - L, i)); i -= L; } else i--; }
  return out.reverse();
}

const memo = new Map<string, number>();
export const MIN_WORDS = 3;
const BIP_PREFIX4: ReadonlySet<string> = new Set([...BIP_WORDS].map((w) => w.slice(0, 4)));
/** Single letters written apart ("a l l o w  a l b u m") joined back into words, for counting (secretFilter joinSpacedLetters). */
const joinSpaced = (t: string) => t.replace(/(?<![\p{L}])(?:\p{L}[ .\-·_]){2,}\p{L}(?![\p{L}])/gu, (m) => m.replace(/[ .\-·_]/g, ""));
/** Tokens that could be a wordlist word in some form: the word, its 4-letter prefix (every word is unique in its first 4 letters,
 *  which also keeps most typos), reversed, or with leetspeak digits read as letters. Same as seed_model.py _wordlist_tokens. */
export function wordlistTokens(t: string): number {
  let n = 0;
  for (const tok of t.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []) {
    if (tok === "longword") continue;   // our own placeholder for a token that is not wordlist words
    const forms = /[0-9]/.test(tok) ? [LEET_I, LEET_L].map((m) => tok.replace(/[0-9]/g, (d) => m[d] ?? d)) : [tok];
    if (forms.some((f) => /^[a-z]+$/.test(f) && [f, [...f].reverse().join("")].some((g) => BIP_WORDS.has(g) || (g.length >= 4 && BIP_PREFIX4.has(g.slice(0, 4)))))) n++;
  }
  return n;
}
/** P(the text holds seed-phrase material): the highest over overlapping windows of the text. null without the model file. */
export function seedModelScore(text: string): number | null {
  const m = seedModel(); if (!m) return null;
  const hit = memo.get(text); if (hit !== undefined) return hit;
  const p = seedModelPrep(text);
  // seed material is 3+ wordlist words, in some form: a text without 3 such tokens holds none and is not read at all (an amount,
  // an address, an id, a number table: inputs the model was never meant to judge). Seeds written as numbers are the checksum rules'.
  if (Math.max(wordlistTokens(p), wordlistTokens(joinSpaced(p))) < MIN_WORDS) return 0;
  const ids = wordpiece(p, m), size = m.h.config.max_len - 2, stride = Math.floor(size * 0.75);
  let best = 0;
  for (let s = 0; ; s += stride) { best = Math.max(best, window(m, ids.slice(s, s + size))); if (s + size >= ids.length) break; }
  if (memo.size > 512) memo.clear();
  memo.set(text, best);
  return best;
}
/** The threshold the model was calibrated for (in the file's header). */
export const seedModelThreshold = (): number => seedModel()?.h.threshold ?? 1;
