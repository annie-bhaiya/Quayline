"""seed_guard: deterministic blocker for wallet secrets (no ML).

Rule: if text contains a seed phrase, private key, extended key or keystore
ciphertext, the request is BLOCKED locally. Nothing is masked and forwarded.

Verdicts: BLOCK (never leaves device), REVIEW (ask the user), PASS.
"""
from __future__ import annotations

import os
import re
import unicodedata
from dataclasses import dataclass, field

import mnemonic

_WL_DIR = os.path.join(os.path.dirname(mnemonic.__file__), "wordlist")
# Latin-script lists are tokenised by letters; CJK lists are handled separately.
_LATIN = ["english", "spanish", "french", "italian", "portuguese", "czech", "turkish"]

WORDS: dict[str, set[str]] = {}
PREFIX4: dict[str, dict[str, str]] = {}
for lang in _LATIN:
    with open(os.path.join(_WL_DIR, f"{lang}.txt"), encoding="utf-8") as f:
        ws = {unicodedata.normalize("NFKD", w.strip()).encode("ascii", "ignore").decode() for w in f if w.strip()}
    WORDS[lang] = ws
    # BIP-39 guarantees the first 4 letters identify a word (English list); use it for typo tolerance.
    PREFIX4[lang] = {w[:4]: w for w in ws if len(w) >= 4}

_MN = mnemonic.Mnemonic("english")

# Tokens that may sit inside a written-out seed without breaking the run ("word 1:", "seed:", "and").
TRANSPARENT = {"word", "words", "seed", "phrase", "mnemonic", "recovery", "backup", "secret",
               "key", "passphrase", "and", "then", "is", "are", "my", "the"}
CONTEXT = re.compile(r"seed|mnemonic|recovery|secret\s*phrase|backup|12[\s-]*words?|24[\s-]*words?|wallet\s*words", re.I)
KEY_CONTEXT = re.compile(r"priv|private|secret|\bpk\b|import|key|signer|keystore", re.I)
TX_CONTEXT = re.compile(r"\btx\b|transaction|hash|etherscan|explorer|receipt", re.I)

ZERO_WIDTH = re.compile(r"[​-‏⁠﻿]")


def normalise(text: str) -> str:
    text = unicodedata.normalize("NFKC", text)
    text = ZERO_WIDTH.sub("", text)
    return text


@dataclass
class Finding:
    kind: str
    span: tuple[int, int]
    detail: str


@dataclass
class Verdict:
    action: str  # BLOCK | REVIEW | PASS
    findings: list[Finding] = field(default_factory=list)


# ------------------------------------------------------------------ seed phrases
_TOKEN = re.compile(r"[A-Za-z]+")


def _match_word(tok: str) -> tuple[str | None, bool]:
    """Return (lang, exact) if tok is a BIP-39 word in any Latin list (typo-tolerant via 4-letter prefix)."""
    t = unicodedata.normalize("NFKD", tok.lower()).encode("ascii", "ignore").decode()
    for lang, ws in WORDS.items():
        if t in ws:
            return lang, True
    if len(t) >= 5 and _near_english(t):
        return "english", False
    return None, False


def _near_english(t: str) -> bool:
    """Edit distance 1 (sub, insert, delete, swap) to an English BIP-39 word."""
    ws = WORDS["english"]
    letters = "abcdefghijklmnopqrstuvwxyz"
    for i in range(len(t) + 1):
        if i < len(t) and t[:i] + t[i + 1:] in ws: return True
        if i < len(t) - 1 and t[:i] + t[i + 1] + t[i] + t[i + 2:] in ws: return True
        for c in letters:
            if t[:i] + c + t[i:] in ws: return True
            if i < len(t) and t[:i] + c + t[i + 1:] in ws: return True
    return False


def find_seed_runs(text: str) -> list[dict]:
    toks = [(m.group(0), m.start(), m.end()) for m in _TOKEN.finditer(text)]
    runs, cur = [], []
    for tok, s, e in toks:
        lang, exact = _match_word(tok)
        if lang:
            cur.append((tok.lower(), s, e, exact))
        elif tok.lower() in TRANSPARENT and cur:
            continue
        else:
            if cur:
                runs.append(cur)
            cur = []
    if cur:
        runs.append(cur)
    out = []
    for r in runs:
        words = [w for w, *_ in r]
        out.append({"words": words, "start": r[0][1], "end": r[-1][2],
                    "typos": sum(1 for *_, ex in r if not ex),
                    "checksum_ok": _any_valid_checksum(words)})
    return out


def _any_valid_checksum(words: list[str]) -> bool:
    for n in (24, 21, 18, 15, 12):
        for i in range(0, len(words) - n + 1):
            cand = words[i:i + n]
            if all(w in WORDS["english"] for w in cand) and _MN.check(" ".join(cand)):
                return True
    return False


def check_seed(text: str) -> list[Finding]:
    found = []
    has_ctx = bool(CONTEXT.search(text))
    for r in find_seed_runs(text):
        n = len(r["words"]); exact = n - r["typos"]
        if (n >= 12 and exact >= 8) or (exact >= 6 and has_ctx) or r["checksum_ok"]:
            found.append(Finding("seed_phrase", (r["start"], r["end"]),
                                 f"{n} BIP-39 words, checksum={'ok' if r['checksum_ok'] else 'no'}, typos={r['typos']}"))
    return found


# ------------------------------------------------------------------ keys
HEX_CHUNK = re.compile(r"(?:0x)?[0-9a-fA-F]{8,}")
XKEY = re.compile(r"\b[xyzt]prv[1-9A-HJ-NP-Za-km-z]{100,112}\b")
WIF = re.compile(r"\b[5KL][1-9A-HJ-NP-Za-km-z]{50,51}\b")
KEYSTORE = re.compile(r'"ciphertext"\s*:\s*"[0-9a-fA-F]{32,}"')
PEM = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")


def _merge_hex(text: str) -> list[tuple[str, int, int]]:
    """Join hex fragments split by quotes, '+', spaces or short words ("starts with ... the rest is ...")."""
    chunks = [(m.group(0).lower().removeprefix("0x"), m.start(), m.end()) for m in HEX_CHUNK.finditer(text)]
    out, frag = [], []
    for hx, s, e in chunks:
        if len(hx) >= 40:  # a complete value on its own (address, hash, key, calldata)
            if frag:
                out.append(_join(frag)); frag = []
            out.append((hx, s, e))
        elif frag and s - frag[-1][2] <= 30:
            frag.append((hx, s, e))
        else:
            if frag:
                out.append(_join(frag))
            frag = [(hx, s, e)]
    if frag:
        out.append(_join(frag))
    for (h1, s1, e1), (h2, s2, e2) in zip(chunks, chunks[1:]):
        h1, h2 = h1, h2
        if len(h1) + len(h2) == 64 and s2 - e1 <= 30 and len(h1) != 64:
            out.append((h1 + h2, s1, e2))
    return out


def _join(frag):
    return ("".join(h for h, *_ in frag), frag[0][1], frag[-1][2])


def check_keys(text: str) -> tuple[list[Finding], list[Finding]]:
    block, review = [], []
    for rx, kind in ((XKEY, "extended_private_key"), (KEYSTORE, "keystore_ciphertext"), (PEM, "pem_private_key")):
        for m in rx.finditer(text):
            block.append(Finding(kind, m.span(), kind))
    for m in WIF.finditer(text):
        block.append(Finding("wif_private_key", m.span(), "bitcoin WIF"))
    for hx, s, e in _merge_hex(text):
        if len(hx) != 64:
            continue  # addresses (40), calldata, selectors; a split key must re-join to exactly 64
        window = text[max(0, s - 80):e + 10]
        if KEY_CONTEXT.search(window):
            block.append(Finding("private_key_hex", (s, e), f"{len(hx)} hex chars"))
        elif TX_CONTEXT.search(window):
            continue  # tx hash: PII, masked by the redactor, not a secret
        else:
            review.append(Finding("hex64_unknown", (s, e), "64 hex chars, no context: key or tx hash?"))
    return block, review


def scan(text: str) -> Verdict:
    a = _scan_one(ZERO_WIDTH.sub("", unicodedata.normalize("NFKC", text)))
    b = _scan_one(ZERO_WIDTH.sub(" ", unicodedata.normalize("NFKC", text)))  # words glued by zero-width chars
    order = {"BLOCK": 2, "REVIEW": 1, "PASS": 0}
    return a if order[a.action] >= order[b.action] else b


def _scan_one(text: str) -> Verdict:
    block = check_seed(text)
    kb, kr = check_keys(text)
    block += kb
    if block:
        return Verdict("BLOCK", block)
    if kr:
        return Verdict("REVIEW", kr)
    return Verdict("PASS")
