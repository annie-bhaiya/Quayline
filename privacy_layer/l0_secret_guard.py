"""L0 secret_guard: BLOCK anything that grants control of funds or accounts. Deterministic, no ML.

Wraps seed_guard.scan (seed phrases, hex keys, xprv, WIF, keystore, PEM) and adds:
  - views: homoglyph-folded, accent-stripped, and decoded (base64 / hex / percent) segments
  - seed fragments (3+ BIP-39 words right after a possessive seed context: "my seed starts with ...")
  - gap tolerance: one unknown token inside a long BIP-39 run counts as a typo (seed_guard splits there)
  - seed forms (seed_forms.py): glued words, leetspeak, reversed / spelled letters, Caesar shifts, 4-letter prefixes, word numbers
    with a valid checksum, CJK wordlists, a seed in pieces
  - other BLOCK types: signatures, WalletConnect symKey, MetaMask vault JSON, BIP-39 passphrase,
    hardware PIN, wallet password, CEX API secret, 2FA backup codes

Findings carry kind + span only, never the value.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

from . import indic_view as IV
from . import key_forms as KF
from . import l0_structured as L0S
from . import seed_model as SM
from . import seed_forms as SF
from . import seed_guard as SG
from .normalize import decoded_segments, fold
from .public_constants import is_public_constant

ORDER = {"BLOCK": 2, "REVIEW": 1, "PASS": 0}


@dataclass
class Finding:
    kind: str
    span: tuple[int, int]
    via: str = "raw"


@dataclass
class Verdict:
    action: str = "PASS"
    findings: list[Finding] = field(default_factory=list)

    def merge(self, other: "Verdict"):
        self.findings += other.findings
        if ORDER[other.action] > ORDER[self.action]:
            self.action = other.action


_I = re.I
EXTRA = [
    ("signature", re.compile(r"(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{130}(?![0-9a-fA-F])")),
    ("signature", re.compile(r'"r"\s*:\s*"0x[0-9a-fA-F]{64}"\s*,\s*"s"\s*:\s*"0x[0-9a-fA-F]{64}"')),
    ("wc_symkey", re.compile(r"symKey=[0-9a-fA-F]{64}")),
    # quotes may be JSON-escaped (\\"data\\") when the vault JSON sits inside another JSON string (MetaMask state log)
    ("keystore", re.compile(r'\\*"data\\*"\s*:\s*\\*"[A-Za-z0-9+/=]{40,}\\*"[^{}]{0,400}\\*"iv\\*"\s*:|\\*"iv\\*"\s*:[^{}]{0,400}\\*"data\\*"\s*:\s*\\*"[A-Za-z0-9+/=]{40,}\\*"')),
    ("keystore", re.compile(r'\\*"(?:ciphertext|encSeed|encryptedSeed)\\*"\s*:\s*\\*"[0-9A-Za-z+/=]{32,}\\*"')),
    ("bip39_passphrase", re.compile(r"\b(?:25th\s+word|bip-?39\s+passphrase|seed\s+passphrase|wallet\s+passphrase|extra\s+word|passphrase)\b\s*(?:is|was|=|:)\s*[\"'“]?[^\s\"'”]{3,}", _I)),
    ("hw_pin", re.compile(r"\b(?:pin|pin\s*code|unlock\s*code)\b\s*(?:is|=|:|-|of)?\s*#?\d{4,8}\b", _I)),
    ("wallet_password", re.compile(r"\b(?:password|passwd|pwd|passcode)\b\s*(?:is|was|=|:|-)\s*[\"'“]?[^\s\"'”]{4,}", _I)),
    # (?<![A-Za-z]) instead of \b: "_" is a word char, so \b missed BYBIT_API_SECRET=... (round-2 fix)
    ("cex_api_secret", re.compile(r"(?<![A-Za-z])(?:api[\s_-]*secret|secret[\s_-]*key|api[\s_-]*secret[\s_-]*key|apiSecret|secret)(?![a-z])\s*(?:is|=|:|-)?\s*[\"']?[A-Za-z0-9+/=_-]{16,}", _I)),
]
BACKUP_CTX = re.compile(r"\b(?:backup|recovery|2fa|two[\s-]?factor|emergency|scratch)\s+codes?\b", _I)
BACKUP_CODE = re.compile(r"\b(?:[a-z0-9]{4,5}[\s-][a-z0-9]{4,5}|\d{6,10}|[a-z0-9]{8,10})\b", _I)
FRAG_CTX = re.compile(
    r"\b(?:my|our|the user'?s|her|his)\s+(?:wallet\s+)?(?:seed|recovery|secret|mnemonic|backup)(?:\s+(?:phrase|words?))?\b"
    r"|\b(?:seed|recovery|mnemonic)\s+(?:phrase\s+)?(?:words?\s+)?(?:is|are|was|were|starts?\s+with|begins?\s+with|ends?\s+with)\b"
    r"|\b(?:first|last|next|remaining|middle)\s+(?:\w+\s+)?words?\b"
    r"|\bwords?\s*#?\d{1,2}\s*(?:-\s*\d{1,2}\s*)?(?:is|are|=|:)", _I)


SEED_MODEL_ORDINARY = 0.1   # same as secretFilter.ts: below this, the seed model is confident the text holds no seed material


_EN_INDEX = {w: i for i, w in enumerate(SF.EN_LIST)}


def _in_list_order(t: str) -> bool:
    """secretFilter.ts inListOrder: most wordlist words follow each other in list order (the public list itself)."""
    idx = [_EN_INDEX[w] for w in re.findall(r"[a-z]+", t.lower()) if w in _EN_INDEX]
    nxt = sum(1 for a, b in zip(idx, idx[1:]) if b == a + 1)
    return len(idx) >= 3 and nxt >= (len(idx) - 1) / 2


def _model_ordinary(t: str) -> bool:
    """secretFilter.ts modelSaysOrdinary: the seed model is confident there is no seed here, judging the whole text AND each run
    of 3+ wordlist words on its own (a seed fragment next to JSON keys or in prose must still be seen); never the list in order."""
    def low(x: str) -> bool:
        s = SM.score(x)
        return s is not None and s < SEED_MODEL_ORDINARY
    if _in_list_order(t) or not low(t):
        return False
    runs, run = [], []
    for tok in re.findall(r"[^\W\d_]+", t):
        if SG._match_word(tok)[0] is not None:
            run.append(tok)
        else:
            if len(run) >= 3: runs.append(" ".join(run))
            run = []
    if len(run) >= 3: runs.append(" ".join(run))
    return all(low(r) for r in runs)


def _model_seed(t: str) -> str | None:
    """The seed model's own finding (secretFilter.ts modelSeedHit): the text, or its Devanagari reading, holds seed material."""
    th = SM.threshold()
    if (SM.score(t) or 0) >= th:
        return "seed_model"
    iv = IV.view(t)
    if iv is not None and (SM.score(iv) or 0) >= th:
        return "seed_model_devanagari"
    return None


class SecretGuard:
    def __init__(self, typo: bool = True, gap: bool = True, fragments: bool = True, decode: bool = True,
                 extra: bool = True, fold_views: bool = True, structured: bool = True, forms: bool = True):
        self.typo, self.gap, self.fragments, self.decode, self.extra, self.fold_views = typo, gap, fragments, decode, extra, fold_views
        self.structured = structured      # round 2: l0_structured detectors
        self.forms = forms                # seed_forms: glued, shifted, numbered, other wordlists, pieces

    # ---- public
    def scan(self, text: str, _depth: int = 0) -> Verdict:
        v = Verdict()
        views = [("raw", text, None)]
        if self.fold_views:
            for fv in (fold(text), fold(text, strip_accents=True)):
                if fv.text != text:
                    views.append((fv.name, fv.text, fv))
        for name, t, fv in views:
            sub = self._scan_text(t)
            for f in sub.findings:
                f.span = fv.span(*f.span) if fv else f.span
                f.via = name
            v.merge(sub)
        if v.action != "BLOCK" and _depth <= 1:   # the text, and text decoded from it (URL-encoding, base64, hex)
            kind = _model_seed(text)
            if kind:
                v.merge(Verdict("BLOCK", [Finding(kind, SM.seed_span(text))]))   # the seed region, not the whole message
        if self.decode and _depth == 0:
            for dec, span, enc in decoded_segments(text):
                sub = self.scan(dec, _depth=1)
                if sub.action != "PASS":
                    for f in sub.findings:
                        f.span, f.via = span, enc
                    v.merge(sub)
        return v

    # ---- internals
    def _is_seed(self, view: str) -> bool:
        """seed_guard's run rule on a transformed view, with the same no-checksum filter as the raw text."""
        res = SG.check_seed(view) if self.typo else [f for f in _scan_no_typo(view).findings if f.kind == "seed_phrase"]
        return any("checksum=ok" in f.detail or _seed_like(view[f.span[0]:f.span[1]]) for f in res)

    def _scan_text(self, t: str) -> Verdict:
        v = Verdict()
        base = SG.scan(t) if self.typo else _scan_no_typo(t)
        for f in base.findings:
            if f.kind == "seed_phrase" and "checksum=no" in f.detail and (not _seed_like(t[f.span[0]:f.span[1]]) or _model_ordinary(t)):
                continue        # repeated JSON keys / prose, or words the seed model reads as ordinary text: not a seed (no checksum)
            if f.kind == "hex64_unknown" and _abi_number(t[f.span[0]:f.span[1]]):
                continue        # ABI-encoded number (16+ leading zeros), not a key or hash
            if f.kind == "hex64_unknown" and is_public_constant(t[f.span[0]:f.span[1]]):
                continue        # pinned public constant (event topic, EIP-712 typehash, empty hash, curve constant)
            if f.kind == "private_key_hex" and _abi_number(t[f.span[0]:f.span[1]]):
                continue
            v.findings.append(Finding(f.kind, f.span))
        v.findings.extend(Finding(kind, span) for kind, span in KF.scan(t))   # private keys in other forms (decimal, base32, ...)
        acts = {("REVIEW" if f.kind == "hex64_unknown" else "BLOCK") for f in v.findings}
        v.action = "BLOCK" if "BLOCK" in acts else ("REVIEW" if acts else "PASS")
        if self.gap and v.action != "BLOCK":
            for s, e in _gap_runs(t, typo=self.typo):
                if _seed_like(t[s:e]) and not _model_ordinary(t):
                    v.merge(Verdict("BLOCK", [Finding("seed_phrase", (s, e), "gap")]))
        if self.forms and v.action != "BLOCK":
            for kind, span in SF.scan_forms(t, self._is_seed):
                v.merge(Verdict("BLOCK", [Finding(kind, span)]))
        if self.fragments:
            for s, e in _fragments(t):
                v.merge(Verdict("BLOCK", [Finding("seed_fragment", (s, e))]))
        if self.extra:
            for kind, rx in EXTRA:
                for m in rx.finditer(t):
                    if kind == "cex_api_secret" and not _looks_secret(m.group(0)):
                        continue
                    if kind in ("wallet_password", "bip39_passphrase") and not _value_is_secret(t, m):
                        continue
                    v.merge(Verdict("BLOCK", [Finding(kind, m.span())]))
            if self.structured:
                for kind, span, act in L0S.scan(t):
                    v.merge(Verdict(act, [Finding(kind, span)]))
            for m in BACKUP_CTX.finditer(t):
                window = t[m.end():m.end() + 240]
                codes = [c for c in BACKUP_CODE.finditer(window) if any(ch.isdigit() for ch in c.group(0))]
                if len(codes) >= 3:
                    v.merge(Verdict("BLOCK", [Finding("backup_codes", (m.start(), m.end() + codes[-1].end()))]))
        return v


def _seed_like(span: str) -> bool:
    """A BIP-39 run without a valid checksum is treated as a seed only if its words are diverse
    (real seeds rarely repeat; JSON keys and prose do)."""
    words = [w.lower() for w in re.findall(r"[A-Za-z]+", span) if w.lower() not in SG.TRANSPARENT]
    return len(words) >= 3 and len(set(words)) / len(words) >= 0.75


def _abi_number(span: str) -> bool:
    h = span.lower().removeprefix("0x")
    return len(h) == 64 and h.startswith("0" * 16)


def _looks_secret(s: str) -> bool:
    val = re.split(r"[\s:=\"']+", s.strip())[-1]
    return len(val) >= 16 and any(c.isdigit() for c in val) and any(c.isalpha() for c in val)


_POSSESSIVE = re.compile(r"\b(?:my|our|her|his|the user'?s)\b", re.I)
_COMMON = {"required", "optional", "needed", "empty", "blank", "wrong", "incorrect", "invalid", "correct", "missing",
           "strong", "weak", "case-sensitive", "hidden", "encrypted", "stored", "never", "not", "only", "used",
           "different", "separate", "the", "your", "a", "an", "set", "lost", "forgotten", "known", "same"}


def _value_is_secret(t: str, m: re.Match) -> bool:
    """Password / passphrase: the labelled value must look like a secret, not prose ("passphrase is optional")."""
    val = re.split(r"[\s:=\-\"'“]+", m.group(0).strip())[-1].strip("\"'”.,;")
    if val.lower() in _COMMON:
        return False
    if any(not c.isalpha() for c in val):
        return True
    quoted = re.search(r"[\"'“]\s*$", t[max(0, m.start()):m.end() - len(val)])
    return bool(quoted or _POSSESSIVE.search(t[max(0, m.start() - 40):m.start() + 20]))


def _scan_no_typo(t: str):
    """seed_guard with typo tolerance off (exact BIP-39 words only)."""
    orig = SG._near_english
    SG._near_english = lambda _t: False
    try:
        return SG.scan(t)
    finally:
        SG._near_english = orig


def _word_ok(tok: str, typo: bool) -> bool:
    lang, _exact = SG._match_word(tok) if typo else (_exact_lang(tok), True)
    return lang is not None


def _exact_lang(tok: str):
    t = tok.lower()
    for lang, ws in SG.WORDS.items():
        if t in ws:
            return lang
    return None


_TOK = re.compile(r"[A-Za-z]+|\d+")


# Known words (exact or a typo seed_guard already accepts) a gap run needs; with three typos in twelve, ten remain.
MIN_GOOD = 10


def _gap_runs(t: str, typo: bool, max_gap_frac: float = 0.25):
    """BIP-39 runs that tolerate unknown tokens (heavy typos, numbering already handled by seed_guard).
    A run of >= 12 tokens where the unknown ones are each one edit from a BIP-39 word and at most a quarter of the run (at least 2)."""
    toks = [(m.group(0), m.start(), m.end()) for m in _TOK.finditer(t)]
    out, i = [], 0
    while i < len(toks):
        j, good, bad, last_good = i, 0, 0, None
        while j < len(toks):
            tok = toks[j][0]
            if tok.isdigit() and len(tok) <= 2:
                j += 1; continue                                   # numbering "1)" "2."
            if tok.lower() in SG.TRANSPARENT:
                j += 1; continue
            if _word_ok(tok, typo):
                good += 1; last_good = j
            elif tok.isalpha() and 4 <= len(tok) <= 9 and _near2(tok):
                bad += 1
            else:
                break
            j += 1
        # typo budget on the finished run (as secretFilter.ts): a quarter of its words, at least two
        if good >= MIN_GOOD and good + bad >= 12 and bad <= max(2, int(max_gap_frac * (good + bad))) and last_good is not None:
            out.append((toks[i][1], toks[last_good][2]))
            i = last_good + 1
        else:
            i += 1
    return out


_EN = sorted(SG.WORDS["english"])


def _near2(tok: str) -> bool:
    """One edit from an English BIP-39 word, a swap of two neighbouring letters included (optimal string alignment distance 1;
    a typo seed_guard misses, e.g. 4-letter words)."""
    from rapidfuzz import process
    from rapidfuzz.distance import OSA
    return process.extractOne(tok.lower(), _EN, scorer=OSA.distance, score_cutoff=1) is not None


def _fragments(t: str):
    out = []
    for m in FRAG_CTX.finditer(t):
        window = t[m.end():m.end() + 140]
        words = []
        for w in _TOK.finditer(window):
            tok = w.group(0)
            if tok.isdigit() and len(tok) <= 2:
                continue
            if tok.lower() in SG.TRANSPARENT or tok.lower() in {"with", "starts", "start", "begins", "ends", "it", "its", "are", "were", "was", "is"}:
                if words:
                    continue
                else:
                    continue
            if _exact_lang(tok) == "english":
                words.append(w)
            else:
                break
        if len(words) >= 3:
            out.append((m.start(), m.end() + words[-1].end()))
    return out
