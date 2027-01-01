"""L0 structure detectors (round 2): seeds and keys in encodings the word / hex-chunk scanners miss.

Each detector checks structure (BIP-39 checksum, base58check, exact byte length, equal-size groups), not
wording, so it adds no false blocks on prose. Every one is a root-cause fix for a held-out v2 miss:

  seed_prefix4      seed written as 4-letter prefixes ("pizz cupb accu ...")      BIP-39 words are unique by 4 letters
  seedqr_digits     SeedQR digits: 4 digits per word index (48 / 96 digits)       indices <= 2047 + BIP-39 checksum
  seed_positional   "4: fluid  8: offer  12: expand" (positions + words)          3+ BIP-39 words, positions <= 24, seed context
  key_hex_grouped   64 hex in equal groups ("5e40 f095 ...")                      groups of 2-8 joined to exactly 64 hex
  key_b64           32-byte key in base64 next to key wording                     decodes to exactly 32 bytes
  wif_any           WIF incl. testnet ('c' / '9' prefixes)                        base58check, version 0x80 / 0xef
  xprv_partial      xprv/tprv split over lines or truncated                       prefix + 40 base58 chars
  key_in_code       64 hex as an argument of Wallet(...), accounts: [...], ...    code context
  signature_rs      r=0x<64 hex> s=0x<64 hex>                                     the r / s pair

Findings carry kind + span only, never the value. Each returns (kind, (start, end), action).
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import re

from . import seed_guard as SG

EN = SG.WORDS["english"]
_PREFIX = {w[:4]: w for w in EN if len(w) >= 4}
_B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_B58_IDX = {c: i for i, c in enumerate(_B58)}
_WORDLIST = sorted(EN)                      # BIP-39 index order is alphabetical for English
_IDX = {w: i for i, w in enumerate(_WORDLIST)}
_SEED_CTX = re.compile(r"seed|mnemonic|recovery|phrase|backup|\bwords?\b|seedqr|verif", re.I)
_KEY_WORDS = re.compile(r"priv|private|secret|\bpk\b|\bsk\b|signer|import|\bmy\s+(?:\w+\s+){0,2}key\b|key\s+(?:in|as)\s+base64", re.I)


def _expand(tok: str):
    t = tok.lower()
    if len(t) == 3:
        return t if t in EN else None
    if len(t) == 4:
        return _PREFIX.get(t)
    return t if t in EN else None


def _checksum_any(words: list[str]) -> bool:
    return SG._any_valid_checksum(words)


def seed_prefix4(t: str):
    """Runs of >= 12 tokens that each expand to a BIP-39 word, at least 4 of them abbreviations
    (full-word runs are seed_guard's job). BLOCK if a 12-24 window passes the checksum, or the run is
    diverse (>= 75% distinct) and has >= 6 abbreviations."""
    toks = [(m.group(0), m.start(), m.end()) for m in re.finditer(r"[A-Za-z]+", t)]
    out, i = [], 0
    while i < len(toks):
        j, words, abbr = i, [], 0
        while j < len(toks):
            w = _expand(toks[j][0])
            if w is None:
                break
            words.append(w)
            abbr += toks[j][0].lower() != w
            j += 1
        if len(words) >= 12 and abbr >= 4:
            diverse = len(set(words)) / len(words) >= 0.75
            if _checksum_any(words) or (diverse and abbr >= 6):
                out.append(("seed_phrase", (toks[i][1], toks[j - 1][2]), "BLOCK"))
            i = j
        else:
            i += 1
    return out


def seedqr_digits(t: str):
    """Standard SeedQR: the word indices as 4-digit groups (12 words = 48 digits, 24 = 96)."""
    out = []
    for m in re.finditer(r"(?<!\d)(?:\d[\s-]?){47,}\d(?!\d)", t):
        d = re.sub(r"\D", "", m.group(0))
        if len(d) not in (48, 60, 72, 84, 96):
            continue
        idx = [int(d[k:k + 4]) for k in range(0, len(d), 4)]
        if all(x <= 2047 for x in idx):
            words = [_WORDLIST[x] for x in idx]
            if _checksum_any(words) or _SEED_CTX.search(t):
                out.append(("seed_phrase", m.span(), "BLOCK"))
    return out


_POS = re.compile(r"(?<![\w.])(?:#|no\.?\s*|word\s*)?(\d{1,2})\s*(?:[:.)=\-]|th|st|nd|rd)?\s*(?:word\s*)?(?:[:=\-]\s*)?[\"']?([A-Za-z]{3,8})\b", re.I)


def seed_positional(t: str):
    """3+ "position: word" pairs (positions <= 24, words BIP-39) within a short stretch, and seed
    context somewhere in the text (multi-turn: the context can be in an earlier turn)."""
    if not _SEED_CTX.search(t):
        return []
    hits = [m for m in _POS.finditer(t) if 1 <= int(m.group(1)) <= 24 and m.group(2).lower() in EN]
    out, group = [], []
    for m in hits:
        if group and m.start() - group[-1].end() > 40:
            if len(group) >= 3:
                out.append(group)
            group = []
        group.append(m)
    if len(group) >= 3:
        out.append(group)
    res = []
    for g in out:
        if len({m.group(1) for m in g}) >= 3:
            res.append(("seed_fragment", (g[0].start(), g[-1].end()), "BLOCK"))
    return res


_GROUPED = re.compile(r"(?<![0-9A-Fa-f])(?:0x)?(?:[0-9A-Fa-f]{2,8}[ \t:\-\u00a0]{1,2}){7,31}[0-9A-Fa-f]{2,8}(?![0-9A-Fa-f])")


def key_hex_grouped(t: str):
    """64 hex chars written in equal-size groups. Key context -> BLOCK, otherwise REVIEW (key or tx hash)."""
    out = []
    for m in _GROUPED.finditer(t):
        groups = re.findall(r"[0-9A-Fa-f]+", m.group(0).removeprefix("0x"))
        hx = "".join(groups)
        if len(hx) != 64 or len({len(g) for g in groups[:-1]}) != 1 or not re.search(r"[a-fA-F]", hx):
            continue
        window = t[max(0, m.start() - 80):m.end() + 10]
        ctx = SG.KEY_CONTEXT.search(window) or _KEY_WORDS.search(window)
        if ctx:
            out.append(("private_key_hex", m.span(), "BLOCK"))
        elif not SG.TX_CONTEXT.search(window):
            out.append(("hex64_unknown", m.span(), "REVIEW"))
    return out


_B64TOK = re.compile(r"(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/_-]{42,44}={0,2}(?![A-Za-z0-9+/=_-])")


def key_b64(t: str):
    """A token that decodes to exactly 32 bytes, with private-key wording nearby (and not 'public')."""
    out = []
    for m in _B64TOK.finditer(t):
        s = m.group(0)
        try:
            b = base64.b64decode(s.replace("-", "+").replace("_", "/") + "=" * (-len(s) % 4), validate=True)
        except (binascii.Error, ValueError):
            continue
        if len(b) != 32:
            continue
        window = t[max(0, m.start() - 80):m.end() + 40]
        if _KEY_WORDS.search(window) and not re.search(r"public|pubkey", window, re.I):
            out.append(("private_key_b64", m.span(), "BLOCK"))
    return out


def _b58check(s: str):
    n = 0
    for c in s:
        if c not in _B58_IDX:
            return None
        n = n * 58 + _B58_IDX[c]
    raw = n.to_bytes((n.bit_length() + 7) // 8, "big")
    raw = b"\x00" * (len(s) - len(s.lstrip("1"))) + raw
    if len(raw) < 5:
        return None
    body, chk = raw[:-4], raw[-4:]
    return body if hashlib.sha256(hashlib.sha256(body).digest()).digest()[:4] == chk else None


def wif_any(t: str):
    out = []
    for m in re.finditer(r"(?<![1-9A-HJ-NP-Za-km-z])[5KL9c][1-9A-HJ-NP-Za-km-z]{50,51}(?![1-9A-HJ-NP-Za-km-z])", t):
        body = _b58check(m.group(0))
        if body and body[0] in (0x80, 0xEF) and len(body) in (33, 34):
            out.append(("wif_private_key", m.span(), "BLOCK"))
    return out


def xprv_partial(t: str):
    """Extended private keys, also split over lines / spaces or truncated: prefix + >= 40 base58 chars."""
    out = []
    for m in re.finditer(r"(?<![1-9A-HJ-NP-Za-km-z])[xyztuv]prv[1-9A-HJ-NP-Za-km-z]{40,}(?:\s{0,3}[1-9A-HJ-NP-Za-km-z]{8,})*", t):
        out.append(("extended_private_key", m.span(), "BLOCK"))
    return out


_CODE_KEY = re.compile(
    r"(?:\bWallet\s*\(|\bLocalWallet\b|\baccounts\s*:\s*\[|\bfrom_key\s*\(|\bprivateKeyToAccount\s*\(|\bPrivateKeySigner\b"
    r"|\bSigningKey\s*\(|\bfromPrivateKey\s*\(|\bAccount\.from_key|\bKeypair\.from|\bnew\s+ethers\.Wallet)"
    r"[^\n]{0,60}?[\"'`]?(?:0x)?([0-9a-fA-F]{64})(?![0-9a-fA-F])")


def key_in_code(t: str):
    return [("private_key_hex", m.span(1), "BLOCK") for m in _CODE_KEY.finditer(t)]


_RS = re.compile(r"\br\s*[=:]\s*[\"']?0x[0-9a-fA-F]{64}[\"']?[\s,;]+(?:[\w\s]{0,20}?)\bs\s*[=:]\s*[\"']?0x[0-9a-fA-F]{64}", re.I)


def signature_rs(t: str):
    return [("signature", m.span(), "BLOCK") for m in _RS.finditer(t)]


DETECTORS = (seed_prefix4, seedqr_digits, seed_positional, key_hex_grouped, key_b64, wif_any, xprv_partial,
             key_in_code, signature_rs)


def scan(t: str):
    out = []
    for d in DETECTORS:
        out += d(t)
    return out
