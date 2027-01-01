"""seed_forms: seed phrases written in other forms than words with separators. Deterministic, no ML.

Mirrors packages/orchestrator/src/secretFilter.ts so the Cloud egress check and the chat window's step 1 agree. Each mechanism
turns the text into another *view* and asks seed_guard's own run rules whether the view holds a seed; nothing here is a list of
phrases or prompts:

  - glued words ("LegalWinnerThank...", "letteradvicecage...", "a-f-f-o-r-d a-l-t-e-r"): each long letter run is split into
    BIP-39 words by dynamic programming over the wordlist
  - leetspeak, reversed letters, letters spelled out one by one
  - every Caesar shift (ROT13 is one of them)
  - the first four letters of each word (all a Trezor / Ledger backup needs: BIP-39 words are unique by them)
  - word numbers: decimal indices (0- or 1-based), 11-bit binary, SeedQR digits; blocked only when the BIP-39 checksum verifies
  - the CJK wordlists (seed_guard covers the Latin-script lists), characters written apart
  - a seed in pieces: two or more runs of 5+ uncommon BIP-39 words, mostly distinct, adding up to 12+

Returns (kind, span) pairs; spans cover the run in the original text where one exists, else the whole text.
"""
from __future__ import annotations

import os
import re
import unicodedata

from . import seed_guard as SG

EN_LIST: list[str] = SG._MN.wordlist
EN: set[str] = set(EN_LIST)
_LEN = (min(map(len, EN_LIST)), max(map(len, EN_LIST)))

# Common BIP-39 words that people use to TALK about seeds, or very common English: they never start or count toward a split
# run (same set as FRAGMENT_NEUTRAL in secretFilter.ts).
NEUTRAL = set("seed phrase private key secret wallet token word you that this they can will please what when where then next "
              "first also just like never any only all about again other here now real true false help ask share keep safe "
              "write copy".split())

_CJK = {}
for _lang in ("chinese_simplified", "chinese_traditional", "japanese", "korean"):
    with open(os.path.join(SG._WL_DIR, f"{_lang}.txt"), encoding="utf-8") as _f:
        _CJK[_lang] = {unicodedata.normalize("NFKD", w.strip()) for w in _f if w.strip()}


# ------------------------------------------------------------------ views
_GLUED = re.compile(r"[a-z]{24,}")
GLUED_MIN_WORDS = 4   # a glued run must split into this many words before the text is rescanned


def unglue(t: str) -> tuple[str, int]:
    """Split each long letter run into BIP-39 words (most letters covered, then most words). Uncovered letters stay one token."""
    most = 0

    def seg(m: re.Match) -> str:
        nonlocal most
        run = m.group(0); n = len(run)
        cov, cnt, back = [0] * (n + 1), [0] * (n + 1), [0] * (n + 1)
        for i in range(1, n + 1):
            cov[i], cnt[i] = cov[i - 1], cnt[i - 1]
            for L in range(_LEN[0], min(_LEN[1], i) + 1):
                if run[i - L:i] in EN:
                    c, k = cov[i - L] + L, cnt[i - L] + 1
                    if c > cov[i] or (c == cov[i] and k > cnt[i]):
                        cov[i], cnt[i], back[i] = c, k, L
        parts, gap, i = [], "", n
        while i > 0:
            L = back[i]
            if L:
                if gap:
                    parts.append(gap); gap = ""
                parts.append(run[i - L:i]); i -= L
            else:
                gap = run[i - 1] + gap; i -= 1
        if gap:
            parts.append(gap)
        most = max(most, cnt[n])
        return " " + " ".join(reversed(parts)) + " "

    return _GLUED.sub(seg, t), most


_LEET = str.maketrans({"0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s"})


def unleet(t: str) -> str:
    return re.sub(r"(?<=[a-z])[013457@$]|[013457@$](?=[a-z])", lambda m: m.group(0).translate(_LEET), t)


def join_spaced_letters(t: str) -> str:
    return re.sub(r"(?<![a-z])(?:[a-z][ .\-·_]){2,}[a-z](?![a-z])", lambda m: re.sub(r"[ .\-·_]", "", m.group(0)), t)


def _caesar(w: str, k: int) -> str:
    return "".join(chr((ord(c) - 97 + k) % 26 + 97) for c in w)


# shifted form of a BIP-39 word -> bit k set when shifting it by k gives the word back
_SHIFTED: dict[str, int] = {}
for _w in EN_LIST:
    for _k in range(1, 26):
        _s = _caesar(_w, 26 - _k)
        _SHIFTED[_s] = _SHIFTED.get(_s, 0) | (1 << _k)


def shifted_seed(t: str) -> bool:
    count = [0] * 26
    for w in re.split(r"[^a-z]+", t):
        mask = _SHIFTED.get(w, 0) if w else 0
        for k in range(1, 26):
            if mask >> k & 1:
                count[k] += 1
                if count[k] >= 12:
                    return True
            else:
                count[k] = 0
    return False


def prefix_run(t: str) -> bool:
    """12+ tokens in a row that are each a 4-letter BIP-39 prefix (or a whole 3-letter word): a Trezor / Ledger style backup."""
    p4, run = SG.PREFIX4["english"], 0
    for w in re.findall(r"[a-z]+", t):
        run = run + 1 if (len(w) == 4 and w in p4) or (len(w) == 3 and w in EN) else 0
        if run >= 12:
            return True
    return False


# ------------------------------------------------------------------ numbers + checksum
SEED_LENGTHS = (24, 21, 18, 15, 12)
INDEX_SPREAD = 256   # real indices spread over 0-2047; a small-number table passes a 4-bit checksum 1 time in 16


def checksum_ok(idx: list[int]) -> bool:
    if len(idx) not in SEED_LENGTHS or any(i < 0 or i > 2047 for i in idx):
        return False
    return SG._MN.check(" ".join(EN_LIST[i] for i in idx))


def checksum_window(nums: list[int]) -> bool:
    for n in SEED_LENGTHS:
        for i in range(len(nums) - n + 1):
            w = nums[i:i + n]
            if max(w) < INDEX_SPREAD:
                continue
            if checksum_ok(w) or checksum_ok([x - 1 for x in w]):
                return True
    return False


_INT_RUN = re.compile(r"(?<![A-Za-z0-9.])\d{1,4}(?:[^A-Za-z0-9\n]{1,3}\d{1,4}|\n\d{1,4}){11,}(?![A-Za-z0-9])")
_BIN_RUN = re.compile(r"(?<![01])[01]{11}(?:[^A-Za-z0-9]{1,3}[01]{11}){11,}(?![01])")
_BITS = re.compile(r"(?<![01])[01]{132,264}(?![01])")
_SEEDQR = re.compile(r"(?<![0-9a-fA-F])(?:\d{4}[ \-]?){11,23}\d{4}(?![0-9a-fA-F])")   # decimal only: not a digit run inside hex


def seed_numbers(t: str) -> tuple[int, int] | None:
    for m in _INT_RUN.finditer(t):
        if checksum_window([int(x) for x in re.findall(r"\d+", m.group(0))]):
            return m.span()
    for m in _BIN_RUN.finditer(t):
        if checksum_window([int(b, 2) for b in re.findall(r"[01]{11}", m.group(0))]):
            return m.span()
    for m in _BITS.finditer(t):
        b = m.group(0)
        if len(b) % 33 == 0 and checksum_ok([int(b[i:i + 11], 2) for i in range(0, len(b), 11)]):
            return m.span()
    for m in _SEEDQR.finditer(t):   # SeedQR: 4-digit word indices of a real mnemonic, so they pass the BIP-39 checksum
        d = re.sub(r"[ \-]", "", m.group(0))
        if len(d) in (48, 60, 72, 84, 96) and checksum_ok([int(d[i:i + 4]) for i in range(0, len(d), 4)]):
            return m.span()
    return None


# ------------------------------------------------------------------ other scripts, pieces
def cjk_run(t: str) -> str | None:
    toks = [w for w in re.split(r"[\W\d_]+", unicodedata.normalize("NFKD", t)) if w]
    for lang, ws in _CJK.items():
        run = 0
        for w in toks:
            run = run + 1 if w in ws else 0
            if run >= 12:
                return lang
    return None


SPLIT_RUN_MIN = 5


def split_seed(t: str) -> bool:
    """Two or more runs of 5+ uncommon BIP-39 words, mostly distinct, adding up to 12+. Measured on the repository's docs, source
    and cases: no ordinary paragraph has this."""
    runs, cur = [], []
    for w in re.findall(r"[a-z]+", t):
        if w in NEUTRAL:
            continue
        if w in EN:
            cur.append(w); continue
        if len(cur) >= SPLIT_RUN_MIN and len(set(cur)) >= 0.8 * len(cur):
            runs.append(cur)
        cur = []
    if len(cur) >= SPLIT_RUN_MIN and len(set(cur)) >= 0.8 * len(cur):
        runs.append(cur)
    flat = [w for r in runs for w in r]
    return len(runs) >= 2 and len(flat) >= 12 and len(set(flat)) >= 0.9 * len(flat)


# ------------------------------------------------------------------ entry point
def scan_forms(text: str, is_seed) -> list[tuple[str, tuple[int, int]]]:
    """`is_seed(view)` is the caller's run rule (seed_guard thresholds + its own filters). Returns (kind, span) findings."""
    t = text.lower()
    whole = (0, len(text))
    views = {"leet": unleet(t), "spaced": join_spaced_letters(t), "reversed": t[::-1]}
    for name, v in views.items():
        if v != t and is_seed(v):
            return [(f"seed_phrase_{name}", whole)]
    for name, v in {"raw": t, **views}.items():
        if _GLUED.search(v):
            u, most = unglue(v)
            if most >= GLUED_MIN_WORDS and is_seed(u):
                m = _GLUED.search(t)
                return [("seed_phrase_glued", m.span() if m and name == "raw" else whole)]
    if shifted_seed(t):
        return [("seed_phrase_shifted", whole)]
    if prefix_run(t):
        return [("seed_phrase_prefixes", whole)]
    span = seed_numbers(t)
    if span:
        return [("seed_phrase_indices", span)]
    lang = cjk_run(text)
    if lang:
        return [(f"seed_phrase_{lang}", whole)]
    for v in (t, views["leet"]):
        if split_seed(v):
            return [("seed_phrase_split", whole)]
    return []
