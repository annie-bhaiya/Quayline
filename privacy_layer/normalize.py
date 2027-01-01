"""Text views with offset maps back to the original text.

Each layer scans one or more *views* of the input (NFKC + zero-width stripped + homoglyph-folded,
separator-free, de-obfuscated...) and maps every hit back to original character offsets, so masking
always applies to the text that would actually be sent.
"""
from __future__ import annotations

import base64
import binascii
import re
import unicodedata
from dataclasses import dataclass
from urllib.parse import unquote

ZERO_WIDTH = set("​‌‍‎‏⁠⁡⁢⁣⁤﻿­᠎")

# Confusables that NFKC does not fold (Cyrillic / Greek letters that look Latin).
HOMOGLYPHS = str.maketrans({
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "ј": "j", "ѕ": "s",
    "ԁ": "d", "ӏ": "l", "ԛ": "q", "ԝ": "w", "ɡ": "g", "һ": "h", "ո": "n", "ս": "u",
    "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T",
    "Х": "X", "У": "Y", "І": "I", "Ј": "J", "Ѕ": "S",
    "α": "a", "ε": "e", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x",
    "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K", "Μ": "M", "Ν": "N", "Ο": "O",
    "Ρ": "P", "Τ": "T", "Υ": "Y", "Χ": "X",
})

SEPARATORS = set(" \t\r\n-_.:/|,;()[]{}<>\"'`+*~=#")


@dataclass
class View:
    text: str
    idx: list[int]          # idx[i] = first ORIGINAL offset covered by view char i
    name: str = ""
    eidx: list[int] | None = None   # last ORIGINAL offset covered by view char i (defaults to idx)

    def __post_init__(self):
        if self.eidx is None:
            self.eidx = list(self.idx)

    def span(self, s: int, e: int) -> tuple[int, int]:
        """Map a [s, e) span in this view to the original text."""
        if s >= e or not self.idx:
            return (0, 0)
        return (self.idx[s], self.eidx[min(e, len(self.idx)) - 1] + 1)


def identity(text: str) -> View:
    return View(text, list(range(len(text))), "raw")


def fold(text: str, strip_accents: bool = False) -> View:
    """NFKC per char, drop zero-width chars, fold homoglyphs, optionally strip accents. Keeps offsets."""
    out, idx = [], []
    for i, ch in enumerate(text):
        if ch in ZERO_WIDTH:
            continue
        n = unicodedata.normalize("NFKC", ch).translate(HOMOGLYPHS)
        if strip_accents:
            n = "".join(c for c in unicodedata.normalize("NFKD", n) if not unicodedata.combining(c))
        for c in n:
            out.append(c)
            idx.append(i)
    return View("".join(out), idx, "fold_ascii" if strip_accents else "fold")


def squash(v: View, keep_case: bool = False) -> View:
    """Remove every separator (whitespace, punctuation used as glue). Lowercases unless keep_case."""
    out, idx, eidx = [], [], []
    for c, i, j in zip(v.text, v.idx, v.eidx):
        if c in SEPARATORS:
            continue
        out.append(c if keep_case else c.lower())
        idx.append(i); eidx.append(j)
    return View("".join(out), idx, v.name + "+squash", eidx)


def collapse_ws(v: View) -> View:
    out, idx, eidx, prev_ws = [], [], [], False
    for c, i, j in zip(v.text, v.idx, v.eidx):
        ws = c.isspace()
        if ws and prev_ws:
            continue
        out.append(" " if ws else c)
        idx.append(i); eidx.append(j)
        prev_ws = ws
    return View("".join(out), idx, v.name + "+ws", eidx)


def replace_view(v: View, pattern: re.Pattern, repl) -> View:
    """Regex substitution on a view. repl(m) returns None (keep), a string (chars spread over the match),
    or (string, [(view_start, view_end_inclusive), ...]) giving each output char's source range in the view."""
    out, idx, eidx, pos = [], [], [], 0
    for m in pattern.finditer(v.text):
        out.extend(v.text[pos:m.start()]); idx.extend(v.idx[pos:m.start()]); eidx.extend(v.eidx[pos:m.start()])
        r = repl(m) if callable(repl) else repl
        if r is None:
            out.extend(m.group(0)); idx.extend(v.idx[m.start():m.end()]); eidx.extend(v.eidx[m.start():m.end()])
        elif isinstance(r, tuple):
            chars, srcs = r
            for c, (a_, b_) in zip(chars, srcs):
                out.append(c); idx.append(v.idx[a_]); eidx.append(v.eidx[b_])
        else:
            s0, e0 = v.idx[m.start()], v.eidx[m.end() - 1]
            for k, c in enumerate(r):
                out.append(c); idx.append(s0 if k == 0 else e0); eidx.append(e0 if k == len(r) - 1 else s0)
            if len(r) > 1:   # whole-match spans map exactly; interior chars cover the match
                idx[-len(r):] = [s0] * len(r); eidx[-len(r):] = [e0] * len(r)
        pos = m.end()
    out.extend(v.text[pos:]); idx.extend(v.idx[pos:]); eidx.extend(v.eidx[pos:])
    return View("".join(out), idx, v.name + "+sub", eidx)


# ---------------------------------------------------------------- obfuscation normalisers

_AT_DOT = [
    (re.compile(r"\s*[\[\(\{<]\s*(?:at|@)\s*[\]\)\}>]\s*", re.I), "@"),
    (re.compile(r"\s*[\[\(\{<]\s*(?:dot|\.)\s*[\]\)\}>]\s*", re.I), "."),
    (re.compile(r"(?<=\w)\s+at\s+(?=[\w-]+(?:\s*(?:dot|\.)\s*(?!eth\b)\w+))", re.I), "@"),
    (re.compile(r"(?<=\w)\s+dot\s+(?=\w)", re.I), "."),
]

_DIGIT_WORDS = {
    "zero": "0", "oh": "0", "shunya": "0", "one": "1", "ek": "1", "two": "2", "do": "2", "three": "3", "teen": "3",
    "four": "4", "char": "4", "chaar": "4", "five": "5", "paanch": "5", "panch": "5", "six": "6", "chhe": "6", "che": "6",
    "seven": "7", "saat": "7", "eight": "8", "aath": "8", "nine": "9", "nau": "9",
}
_DW = "|".join(sorted(_DIGIT_WORDS, key=len, reverse=True))
# A run of >= 4 digit words (or digits) separated by spaces / commas / dashes.
# a spelled digit may end the run at punctuation too ("... two seven seven."): round-2 fix, the last word was dropped
_DIGIT_RUN = re.compile(rf"\b(?:(?:{_DW}|\d)(?:[\s,–-]+|$|(?=[.;:!?)\]\"']))){{4,}}", re.I)
_SPACED = re.compile(r"\b(?:[A-Za-z0-9][ \-.]){3,}[A-Za-z0-9]\b")   # "A B C P S 1 2 3 4 K"


def deobfuscate(text: str) -> View:
    """'name at example dot com' -> email, spelled-out digits -> digits, spaced letters -> joined."""
    v = fold(text)
    for rx, r in _AT_DOT:
        v = replace_view(v, rx, r)

    def digits(m):
        toks = list(re.finditer(rf"{_DW}|\d", m.group(0), re.I))
        if all(t.group(0).isdigit() for t in toks):
            return None
        chars, srcs = [], []
        for t in toks:
            chars.append(_DIGIT_WORDS.get(t.group(0).lower(), t.group(0)))
            srcs.append((m.start() + t.start(), m.start() + t.end() - 1))
        chars.append(" "); srcs.append((m.end() - 1, m.end() - 1))
        return "".join(chars), srcs
    v = replace_view(v, _DIGIT_RUN, digits)
    v = replace_view(v, _SPACED, lambda m: re.sub(r"[ \-.]", "", m.group(0)))
    v.name = "deobf"
    return v


# ---------------------------------------------------------------- decoded content

_B64 = re.compile(r"(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/_-]{20,}={0,2}(?![A-Za-z0-9+/=_-])")
_HEXRUN = re.compile(r"(?<![0-9a-fA-F])(?:0x)?(?:[0-9a-fA-F]{2}){12,}(?![0-9a-fA-F])")
_PCT = re.compile(r"(?:%[0-9A-Fa-f]{2}){2,}")


def _printable(b: bytes) -> str | None:
    try:
        s = b.decode("utf-8")
    except UnicodeDecodeError:
        return None
    if len(s) < 8 or sum(c.isprintable() or c in "\n\t" for c in s) < 0.95 * len(s):
        return None
    if sum(c.isalpha() for c in s) < 0.4 * len(s):
        return None
    return s


def decoded_segments(text: str) -> list[tuple[str, tuple[int, int], str]]:
    """Return (decoded_text, original_span, encoding) for base64 / hex / percent-encoded segments
    that decode to readable text. Used by L0 / L1 / L6 to catch encoded secrets and vault values."""
    out = []
    for m in _B64.finditer(text):
        s = m.group(0)
        for cand in (s, s.replace("-", "+").replace("_", "/")):
            try:
                b = base64.b64decode(cand + "=" * (-len(cand) % 4), validate=True)
            except (binascii.Error, ValueError):
                continue
            d = _printable(b)
            if d:
                out.append((d, m.span(), "base64"))
                break
    for m in _HEXRUN.finditer(text):
        h = m.group(0)[2:] if m.group(0).startswith("0x") else m.group(0)
        d = _printable(bytes.fromhex(h))
        if d:
            out.append((d, m.span(), "hex"))
    if "%" in text:
        for m in _PCT.finditer(text):
            d = unquote(m.group(0))
            if d != m.group(0):
                out.append((d, m.span(), "percent"))
        u = unquote(text)
        if u != text and len(u) < len(text):
            out.append((u, (0, len(text)), "percent_full"))
    return out
