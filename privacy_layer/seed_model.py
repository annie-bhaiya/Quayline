"""The seed-phrase model (tools/seed-model/), run with numpy on the same file as packages/orchestrator/src/seedModel.ts.

score(text) -> P(the text holds seed-phrase material) in [0, 1], or None when the model file is absent. Same tokenizer, same
forward pass and the same erf approximation as the TypeScript side, so both give the same score for the same text.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import struct
import unicodedata
from functools import lru_cache
from pathlib import Path

import numpy as np

MODEL_PATH = Path(os.environ.get("QUAYLINE_SEED_MODEL") or Path(__file__).resolve().parent.parent / "packages" / "orchestrator" / "src" / "seedModel" / "seed-model.bin")


class _Model:
    def __init__(self, path: Path):
        buf = path.read_bytes()
        pin = path.parent / "model.json"   # pinned like seedModel.ts: a swapped or damaged file is refused, not used
        if not os.environ.get("QUAYLINE_SEED_MODEL") and pin.exists():
            want = json.loads(pin.read_text())["sha256"]; got = hashlib.sha256(buf).hexdigest()
            if got != want:
                raise ValueError(f"seed model {path} does not match its sha256 in model.json")
        (hlen,) = struct.unpack_from("<Q", buf, 0)
        self.h = json.loads(buf[8:8 + hlen].decode("utf-8"))
        if self.h["format"] != "seed-model/1":
            raise ValueError(f"unknown seed model format {self.h['format']}")
        base = 8 + hlen
        self.t: dict[str, np.ndarray] = {}
        for x in self.h["tensors"]:
            shape, off = x["shape"], base + x["offset"]
            if x["kind"] == "q8":
                rows = shape[0]
                scale = np.frombuffer(buf, "<f4", rows, off).astype(np.float32)
                q = np.frombuffer(buf, np.int8, rows * shape[1], off + 4 * rows).reshape(shape)
                self.wq, self.wscale = q, scale
            else:
                self.t[x["name"]] = np.frombuffer(buf, "<f2", int(np.prod(shape)), off).astype(np.float32).reshape(shape)
        self.vocab = {w: i for i, w in enumerate(self.h["vocab"])}
        self.unk, self.cls, self.sep = self.vocab["[UNK]"], self.vocab["[CLS]"], self.vocab["[SEP]"]
        self.cfg = self.h["config"]


@lru_cache(maxsize=1)
def _model() -> _Model | None:
    return _Model(MODEL_PATH) if MODEL_PATH.exists() else None


def _cjk(c: int) -> bool:
    return (0x4E00 <= c <= 0x9FFF or 0x3400 <= c <= 0x4DBF or 0x20000 <= c <= 0x2A6DF or 0x2A700 <= c <= 0x2B73F
            or 0x2B740 <= c <= 0x2B81F or 0x2B820 <= c <= 0x2CEAF or 0xF900 <= c <= 0xFAFF or 0x2F800 <= c <= 0x2FA1F)


def _punct(ch: str) -> bool:
    c = ord(ch)
    return 33 <= c <= 47 or 58 <= c <= 64 or 91 <= c <= 96 or 123 <= c <= 126 or unicodedata.category(ch).startswith("P")


def _ws(ch: str) -> bool:
    return ch in " \t\n\r" or unicodedata.category(ch) == "Zs"


def _ctrl(ch: str) -> bool:
    return ch not in "\t\n\r" and unicodedata.category(ch) in ("Cc", "Cf")


def wordpiece(text: str, m: _Model) -> list[int]:
    """BERT's basic tokenizer + WordPiece (uncased), as seedModel.ts does it."""
    s = []
    for ch in text:
        c = ord(ch)
        if c == 0 or c == 0xFFFD or _ctrl(ch):
            continue
        s.append(" " if _ws(ch) else f" {ch} " if _cjk(c) else ch)
    ids: list[int] = []
    for raw in "".join(s).split(" "):
        if not raw:
            continue
        w = "".join(ch for ch in unicodedata.normalize("NFD", raw.lower()) if unicodedata.category(ch) != "Mn")
        words, cur = [], ""
        for ch in w:
            if _punct(ch):
                if cur:
                    words.append(cur)
                words.append(ch); cur = ""
            else:
                cur += ch
        if cur:
            words.append(cur)
        for word in words:
            if len(word) > 100:
                ids.append(m.unk); continue
            sub, start, bad = [], 0, False
            while start < len(word):
                end, found = len(word), -1
                while start < end:
                    piece = ("##" if start > 0 else "") + word[start:end]
                    if piece in m.vocab:
                        found = m.vocab[piece]; break
                    end -= 1
                if found < 0:
                    bad = True; break
                sub.append(found); start = end
            ids.extend([m.unk] if bad else sub)
    return ids


_A = (0.254829592, -0.284496736, 1.421413741, -1.453152027, 1.061405429)


def _erf(x: np.ndarray) -> np.ndarray:
    s, a = np.sign(x), np.abs(x)
    t = 1.0 / (1.0 + 0.3275911 * a)
    return s * (1 - ((((_A[4] * t + _A[3]) * t + _A[2]) * t + _A[1]) * t + _A[0]) * t * np.exp(-a * a))


def _ln(x: np.ndarray, p: str, m: _Model) -> np.ndarray:
    mu = x.mean(-1, keepdims=True); v = ((x - mu) ** 2).mean(-1, keepdims=True)
    return (x - mu) / np.sqrt(v + m.cfg["eps"]) * m.t[p + ".weight"] + m.t[p + ".bias"]


def _lin(x: np.ndarray, p: str, m: _Model) -> np.ndarray:
    return x @ m.t[p + ".weight"].T + m.t[p + ".bias"]


def _window(m: _Model, ids: list[int]) -> float:
    d, heads = m.cfg["hidden"], m.cfg["heads"]; hd = d // heads
    tok = np.array([m.cls, *ids, m.sep]); n = len(tok)
    x = m.wq[tok].astype(np.float32) * m.wscale[tok][:, None] + m.t["bert.embeddings.position_embeddings.weight"][:n] \
        + m.t["bert.embeddings.token_type_embeddings.weight"][0]
    h = _ln(x, "bert.embeddings.LayerNorm", m)
    for i in range(m.cfg["layers"]):
        p = f"bert.encoder.layer.{i}"
        q, k, v = (_lin(h, f"{p}.attention.self.{w}", m).reshape(n, heads, hd).transpose(1, 0, 2) for w in ("query", "key", "value"))
        sc = q @ k.transpose(0, 2, 1) / math.sqrt(hd); sc = np.exp(sc - sc.max(-1, keepdims=True)); sc /= sc.sum(-1, keepdims=True)
        ctx = (sc @ v).transpose(1, 0, 2).reshape(n, d)
        a = _ln(_lin(ctx, f"{p}.attention.output.dense", m) + h, f"{p}.attention.output.LayerNorm", m)
        f = _lin(a, f"{p}.intermediate.dense", m); f = 0.5 * f * (1 + _erf(f / math.sqrt(2)))
        h = _ln(_lin(f, f"{p}.output.dense", m) + a, f"{p}.output.LayerNorm", m)
    pooled = np.tanh(_lin(h[0:1], "bert.pooler.dense", m))
    lg = _lin(pooled, "classifier", m)[0]
    e = np.exp(lg - lg.max())
    return float(e[1] / e.sum())


_HEX = re.compile(r"(?:0x)?[0-9a-fA-F]{16,}")
MIN_WORDS = 3


@lru_cache(maxsize=1)
def _prefix4() -> frozenset:
    return frozenset(w[:4] for w in _bip())


_SPACED = re.compile(r"(?<![^\W\d_])(?:[^\W\d_][ .\-·_]){2,}[^\W\d_](?![^\W\d_])")


def _join_spaced(t: str) -> str:
    """Single letters written apart ("a l l o w  a l b u m") joined back into words, for counting (seedModel.ts joinSpaced)."""
    return _SPACED.sub(lambda m: re.sub(r"[ .\-·_]", "", m.group(0)), t)


def _wordlike(tok: str) -> bool:
    bip, p4 = _bip(), _prefix4()
    forms = (tok.translate(_LEET_I), tok.translate(_LEET_L)) if re.search(r"[0-9]", tok) else (tok,)
    return any(f.isalpha() and f.isascii() and any(g in bip or (len(g) >= 4 and g[:4] in p4) for g in (f, f[::-1])) for f in forms)


def seed_span(text: str) -> tuple[int, int]:
    """Where the seed material sits in a text the model flagged: from the first to the last wordlist-like token (so secret
    memory learns that region, not the whole message). The whole text when no such token is in it as written (Devanagari)."""
    hits = [m.span() for m in re.finditer(r"[A-Za-z0-9]{3,}", text) if m.group(0).lower() != "longword" and _wordlike(m.group(0).lower())]
    return (hits[0][0], hits[-1][1]) if len(hits) >= MIN_WORDS else (0, len(text))


def wordlist_tokens(t: str) -> int:
    """Tokens that could be a wordlist word in some form: the word, its 4-letter prefix (every word is unique in its first 4
    letters, which also keeps most typos), reversed, or with leetspeak digits read as letters. Same as seedModel.ts."""
    bip, p4, n = _bip(), _prefix4(), 0
    for tok in re.findall(r"[a-z0-9]{3,}", t.lower()):
        if tok == "longword":
            continue   # our own placeholder for a token that is not wordlist words
        forms = (tok.translate(_LEET_I), tok.translate(_LEET_L)) if re.search(r"[0-9]", tok) else (tok,)
        if any(f.isalpha() and f.isascii() and any(g in bip or (len(g) >= 4 and g[:4] in p4) for g in (f, f[::-1])) for f in forms):
            n += 1
    return n


_RUN = re.compile(r"[A-Za-z]{16,}")
_MIXED = re.compile(r"(?<![A-Za-z0-9])(?=[A-Za-z0-9]*[0-9])(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{12,}(?![A-Za-z0-9])")
_LEET_I, _LEET_L = str.maketrans("4310579826", "aeiostgbzg"), str.maketrans("4310579826", "aelostgbzg")


def _words(tok: str) -> str:
    """A long token as the model should read it: its wordlist words if it splits into them (after reading leetspeak digits back
    as letters), else the neutral word "longword"."""
    for t in ((tok,) if tok.isalpha() else (tok.translate(_LEET_I), tok.translate(_LEET_L))):
        ws = segment(t) if t.isalpha() else None
        if ws: return " ".join(ws)
    return "longword"
_BIP_PATH = Path(__file__).resolve().parent.parent / "packages" / "orchestrator" / "src" / "bip39_english.txt"


@lru_cache(maxsize=1)
def _bip() -> frozenset:
    p = Path(os.environ.get("QUAYLINE_SEED_BIP") or _BIP_PATH)
    return frozenset(p.read_text().split())


def segment(run: str) -> list[str] | None:
    """A long letter run split into wordlist words (most letters covered, then most words): the words if they cover 80% of the
    letters and are 3 or more ("AnimalAdviceBriskDegree" -> animal advice brisk degree), else None. Same as seedModel.ts."""
    t, bip, n = run.lower(), _bip(), len(run)
    cov, cnt, back = [0] * (n + 1), [0] * (n + 1), [0] * (n + 1)
    for i in range(1, n + 1):
        cov[i], cnt[i], back[i] = cov[i - 1], cnt[i - 1], 0
        for L in range(3, 9):
            if L > i or t[i - L:i] not in bip: continue
            c, k = cov[i - L] + L, cnt[i - L] + 1
            if c > cov[i] or (c == cov[i] and k > cnt[i]): cov[i], cnt[i], back[i] = c, k, L
    if cov[n] < 0.8 * n or cnt[n] < 3: return None
    out, i = [], n
    while i > 0:
        L = back[i]
        if L: out.append(t[i - L:i]); i -= L
        else: i -= 1
    return out[::-1]


def prep(text: str) -> str:
    """What the model reads (the same in training):
    - long hex runs (hashes, calldata, keys, addresses) become "0x": a seed is words, never hex (hex that hides text is decoded
      and scanned on its own);
    - a letter run of 16+ letters, or a letters-and-digits token of 12+ (read with leetspeak digits as letters), is read as the
      wordlist words it splits into, if it does ("AnimalAdviceBriskDegree", "c0nc3r7unu5u4l4nkl3"), and as the neutral word
      "longword" if it does not (an id, "supercalifragilistic...", "xxxx..."): the model judges words, never length."""
    t = _HEX.sub("0x", text)
    t = _MIXED.sub(lambda m: _words(m.group(0)), t)       # ids, glued leetspeak: "c0nc3r7unu5u4l4nkl3" -> concert unusual ankle
    return _RUN.sub(lambda m: _words(m.group(0)), t)


@lru_cache(maxsize=512)
def score(text: str) -> float | None:
    """P(the text holds seed-phrase material): the highest over overlapping windows. None without the model file."""
    m = _model()
    if m is None:
        return None
    p = prep(text)
    # seed material is 3+ wordlist words, in some form: without 3 such tokens the text is not read at all (seedModel.ts, same rule)
    if max(wordlist_tokens(p), wordlist_tokens(_join_spaced(p))) < MIN_WORDS:
        return 0.0
    ids = wordpiece(p, m); size = m.cfg["max_len"] - 2; stride = int(size * 0.75)
    best, s = 0.0, 0
    while True:
        best = max(best, _window(m, ids[s:s + size]))
        if s + size >= len(ids):
            return best
        s += stride


def threshold() -> float:
    m = _model()
    return m.h["threshold"] if m else 1.0
