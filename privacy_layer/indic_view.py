"""Seed words written in Devanagari ("अफोर्ड ऑल्टर स्पाइक" = afford alter spike): read back into BIP-39 English words.

Two general steps, nothing per word: (1) the script's standard letter-by-letter romanisation (inherent 'a' after a consonant
unless a vowel sign or virama follows; dropped at the end of a word, as Hindi pronounces it), (2) each romanised word matched by
SOUND to the closest BIP-39 English word (a small phonetic key on both sides, then edit distance). The result is a view for the
seed model, which still decides whether the words form a seed. Mirrors packages/orchestrator/src/indicView.ts.
"""
from __future__ import annotations

import re
from functools import lru_cache

VOWEL = {"अ": "a", "आ": "aa", "इ": "i", "ई": "ii", "उ": "u", "ऊ": "uu", "ऋ": "ri", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au",
         "ऑ": "o", "ऍ": "e", "ॲ": "a"}
SIGN = {"ा": "aa", "ि": "i", "ी": "ii", "ु": "u", "ू": "uu", "ृ": "ri", "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ॉ": "o", "ॅ": "e"}
CONS = {"क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "n", "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "n", "ट": "t",
        "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n", "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n", "प": "p", "फ": "ph", "ब": "b",
        "भ": "bh", "म": "m", "य": "y", "र": "r", "ल": "l", "व": "v", "श": "sh", "ष": "sh", "स": "s", "ह": "h", "ळ": "l"}
NUKTA = {"क": "q", "ख": "kh", "ग": "g", "ज": "z", "ड": "r", "ढ": "rh", "फ": "f", "य": "y"}
VIRAMA, NUKTA_SIGN, NASAL = "्", "़", {"ं": "n", "ँ": "n"}
DEVANAGARI = re.compile(r"[ऀ-ॿ]+")


def romanise(word: str) -> str:
    out, i, chars = [], 0, list(word)
    while i < len(chars):
        ch = chars[i]
        if ch in CONS:
            nxt = chars[i + 1] if i + 1 < len(chars) else ""
            base = CONS[ch]
            if nxt == NUKTA_SIGN:
                base = NUKTA.get(ch, base); i += 1; nxt = chars[i + 1] if i + 1 < len(chars) else ""
            out.append(base)
            if nxt == VIRAMA: i += 2; continue
            if nxt in SIGN: out.append(SIGN[nxt]); i += 2; continue
            if i + 1 < len(chars): out.append("a")      # inherent vowel inside the word; dropped at its end (schwa deletion)
            i += 1; continue
        if ch in VOWEL: out.append(VOWEL[ch])
        elif ch in SIGN: out.append(SIGN[ch])
        elif ch in NASAL: out.append(NASAL[ch])
        elif ch == "ः": out.append("h")
        i += 1
    return "".join(out)


def _key(w: str) -> str:
    """A small phonetic key: the consonant sounds, spelled one way (English spelling and romanised Hindi meet here)."""
    w = w.lower()
    for a, b in (("chh", "c"), ("ch", "c"), ("sh", "s"), ("ph", "f"), ("bh", "b"), ("kh", "k"), ("gh", "g"), ("th", "t"),
                 ("dh", "d"), ("jh", "j"), ("ck", "k"), ("qu", "kw"), ("x", "ks"), ("wh", "w"), ("w", "v"), ("q", "k"), ("z", "j")):
        w = w.replace(a, b)
    w = re.sub(r"c(?=[eiy])", "s", w); w = w.replace("c", "k")
    w = re.sub(r"(.)\1+", r"\1", w)                         # doubled letters
    return w[0] + re.sub(r"[aeiouy]", "", w[1:]) if w else w


def _ed(a: str, b: str) -> int:
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1): cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


@lru_cache(maxsize=1)
def _bip() -> list[str]:
    from .seed_forms import EN_LIST as BIP39_LIST  # the same list the seed rules use
    return list(BIP39_LIST)


@lru_cache(maxsize=4)
def _keyed(words: tuple[str, ...]) -> list[tuple[str, str]]:
    """Each word with its phonetic key, computed once per wordlist."""
    return [(w, _key(w)) for w in words]


# How close a sound match must be to count (phonetic-key edits + a fraction of spelling edits). Looser, and ordinary Hindi words
# start turning into BIP-39 words too (2.3% of real Hindi sentences then read as a seed, against 0.5% at this value).
MATCH = 1.0


def nearest_bip(rom: str, words: list[str] | None = None) -> str | None:
    """The BIP-39 word that sounds closest to a romanised word, if one is close enough (else None)."""
    k = _key(rom)
    if len(k) < 2: return None
    best, bd = None, 99.0
    for w, kw in _keyed(tuple(words) if words is not None else tuple(_bip())):
        if abs(len(kw) - len(k)) > 1: continue
        d = _ed(k, kw) + 0.3 * _ed(rom, w) / max(len(w), 1)
        if d < bd: best, bd = w, d
    return best if best is not None and bd <= MATCH else None


def view(text: str, words: list[str] | None = None) -> str | None:
    """The text with each Devanagari word replaced by its BIP-39 reading (or its romanisation); None if there is no Devanagari."""
    if not DEVANAGARI.search(text): return None
    return DEVANAGARI.sub(lambda m: nearest_bip(romanise(m.group(0)), words) or romanise(m.group(0)), text)
