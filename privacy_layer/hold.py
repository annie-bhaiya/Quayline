"""HOLD policy (round 2): user-originated text that talks about a secret AND carries a candidate value is held.

Passwords, BIP-39 passphrases, PINs and exchange secrets have no structure, so wording-based regexes keep
missing new phrasings. Instead: if user text mentions a secret (trigger) and contains anything that could be
the value (candidate), the whole text is HELD. It is never sent to any channel; the UI offers the secure
input field (secure_input.py) instead.

Applies only to user-originated content (typed text, files the user uploads or pastes). External content
(web pages, RPC, ENS, explorer, errors, token metadata) is never held by wording; it still gets L0 BLOCK
for real seeds / keys, masking and L6. The caller passes the origin; nothing is guessed from content.

Educational exception (simple rule): a trigger with NO candidate value anywhere in the text is not held,
e.g. "what is a seed phrase?" or "my password is lost, how do I reset it?".

Candidate value = any of (a)(b)(c)(f) anywhere in the text (a value can sit before the trigger, or in a table
under a "password" column), or (d)(e) right after a trigger:
  (a) a token of 4+ chars containing a digit, except ordinals (25th), versions (0.8.24), amounts
      (1,200 / 0.25 / $12M / 5k), years (1990-2039), standard / type names (BIP-39, ERC20, uint256, base58)
      and short hex constants (0x80)
  (b) a token of 6+ chars mixing letters with symbols (Tr0ub4dor&3)
  (c) a quoted string of 3-64 chars
  (d) an assignment within 6 words of the trigger ("pin for the nano is ...", "API_SECRET=...") whose value
      is not an everyday word (required, lost, optional, ...)
  (e) after a seed trigger + assignment, 2+ consecutive BIP-39 words
  (f) 4+ digits written spaced ("3 1 4 3 5 8")
Trigger words match inside identifiers too (BYBIT_API_SECRET, PRIVATE_KEY), not only as whole words.

Not candidates (tightened after the round-2 false-HOLD review; FAQ / template / config text):
  - placeholders: <...>, your_..., ..._here, xxx, ..., null / none / true / false / undefined, empty KEY=
  - code identifiers and env names (process.env.PRIVATE_KEY): underscore and dot are not "symbols" for (b)
  - hashtags / channels / handles (#report-scams, @team) and paths (~/.foundry/keystores, /etc/...)
  - a quoted string with no digit, symbol or inner capital ('validate', "dark", `cast wallet new`), unless it
    sits right after the trigger with only punctuation between (passphrase (25th word): 'velvet moon river')
  - cipher / KDF names (aes-128-ctr, pbkdf2-sha256) and a sign before a hex constant (+0x01)
  - numbers under public field names (chainId: 11155111, "n": 262144, nonce, gas, index, decimals, ...)
  - for (d): the value may not be another trigger word ("passphrase: PIN unlocks ..."), must be on the same line, and the gap between trigger and "is" may not start a new
    clause (which / that / vs / and / or ...): "passphrase changes which wallet is derived" is not an assignment
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

from rapidfuzz.distance import OSA

from . import seed_guard as SG

_I = re.I
_L, _R = r"(?<![A-Za-z])", r"(?![a-z])"          # identifier-friendly: BYBIT_API_SECRET, PRIVATE_KEY, apiSecret
TRIGGERS = [
    ("password", re.compile(_L + r"(?:pass(?:word|wd|code)s?|pwd|pw|login\s+pass)" + _R + r"|\bpass\s*(?=[:=]|is\b|was\b)", _I)),
    ("pin", re.compile(_L + r"(?:pin(?:\s*code)?|unlock\s+code)" + _R, _I)),
    ("passphrase", re.compile(_L + r"(?:pass\s*phrase|passphrase|25th\s+word|13th\s+word|extra\s+word|custom\s+words|seed\s+extension|hidden\s+wallet)" + _R, _I)),
    ("2fa", re.compile(_L + r"(?:2fa|two[\s-]?factor|otp|totp|authenticator|backup\s+codes?|recovery\s+codes?|verification\s+code)" + _R, _I)),
    ("api_secret", re.compile(_L + r"(?:api[\s_-]*(?:secret|key)|apikey|apisecret|secret[\s_-]*key|access[\s_-]*token|auth[\s_-]*token|bearer)" + _R, _I)),
    ("private_key", re.compile(_L + r"(?:private[\s_-]*key|priv[\s_-]*key|privkey|pk|sk)" + _R, _I)),
    # seed only in its wallet senses (not "seed round", "db:seed", "random seed"): phrase / words / mnemonic /
    # "my seed" / "seed is|:|="
    ("seed", re.compile(_L + r"(?:seed\s*(?:phrase|words?)|seedphrase|mnemonic|recovery\s+(?:phrase|words?|seed)|secret\s+(?:recovery\s+)?phrase)" + _R
                        + r"|\b(?:my|wallet|ledger|trezor|metamask)\s+seed\b|\bseed\s*(?=[:=]|is\b|was\b)", _I)),
    ("keystore", re.compile(_L + r"(?:keystore|key\s*store|xprv|wif)" + _R, _I)),
]
_TYPO_TARGETS = {"password": "password", "passwrd": "password", "passphrase": "passphrase", "mnemonic": "seed",
                 "keystore": "keystore", "private": "private_key", "recovery": "seed", "passcode": "password"}
_EDU = {
    "a", "an", "the", "it", "this", "that", "my", "your", "not", "never", "now", "still", "also", "just", "only",
    "required", "optional", "needed", "important", "lost", "forgotten", "forgot", "missing", "gone", "wrong", "incorrect",
    "invalid", "correct", "right", "safe", "unsafe", "secure", "insecure", "strong", "weak", "long", "short", "empty",
    "blank", "set", "changed", "reset", "expired", "locked", "stored", "saved", "encrypted", "hidden", "used", "different",
    "same", "separate", "case-sensitive", "sensitive", "what", "how", "where", "why", "when", "which", "who", "like",
    "used", "for", "of", "in", "on", "to", "and", "or", "but", "so", "because", "if", "is", "was", "are", "be", "been",
    "written", "somewhere", "on", "paper", "twelve", "24", "12", "words", "word", "something", "anything", "nothing",
    "same", "too", "very", "really", "supposed", "meant", "stolen", "leaked", "compromised", "known", "unknown",
    "null", "none", "true", "false", "undefined",
}
_ASSIGN = re.compile(r"\s*(?:[:=]|\bis\b|\bwas\b|\bare\b|\bwere\b|\b(?:starts?|begins?|ends?)\s+with\b|\b-\s)\s*[\"'“]?", _I)
_AMOUNT = re.compile(r"^\d{1,3}(?:,\d{3})+(?:\.\d+)?$|^\d+\.\d+$")
_TOKEN = re.compile(r"[^\s,;()\[\]{}<>]+")
_QUOTED = re.compile(r"[\"'“‘`]([^\"'”’`\n]{3,64})[\"'”’`]")
_SYM = re.compile(r"[!@#$%^&*+=?~|\\]")           # not "_" or ".": identifiers / env names are not passwords
_PLACEHOLDER = re.compile(r"(?i)^(?:<.*|.*>|.*\byour[_\s-].*|your[A-Z_].*|.*_here|x{3,}|\.{2,}|…|\*{3,}|null|none|nil|true|false|undefined|n/?a|tbd|todo|redacted|placeholder|example)$")
_INNER_CAP = re.compile(r"[a-z][A-Z]")
_PUBLIC_FIELD = re.compile(r"(?i)[\"']?\b(?:chain[_-]?id|n|r|p|dklen|nonce|gas(?:[_-]?(?:limit|price|used))?|index|version|amount|value|"
                           r"decimals|block(?:[_-]?number)?|blockno|timestamp|unixtimestamp|id|port|count|limit|offset|page|"
                           r"log[_-]?index|transaction[_-]?index|status|type|v)\b[\"']?\s*[:=]\s*[\"']?[0-9][0-9a-fx_.]*[\"']?")
_QUOTE_AFTER = re.compile(r"[^\w\n]{0,4}[\"'“‘]([^\"'”’\n\s:,][^\"'”’\n]{2,63})[\"'”’]")
_CLAUSE = re.compile(r"(?i)\b(?:which|that|who|whom|whose|vs|versus|while|whereas|and|or|but|because|if|when|than)\b")


def _value_like(s: str) -> bool:
    """A quoted string that could be a secret value: has a digit, a symbol or an inner capital, and is not a
    placeholder / version / standard name."""
    s = s.strip()
    if not s or _PLACEHOLDER.match(s) or _NOT_VALUE.match(s):
        return False
    return any(c.isdigit() for c in s) or bool(_SYM.search(s)) or bool(_INNER_CAP.search(s))


@dataclass
class HoldResult:
    held: bool = False
    triggers: list[str] = field(default_factory=list)
    candidates: list[str] = field(default_factory=list)      # candidate KINDS (a..e), never values
    educational: bool = False


def _triggers(text: str):
    out = []
    for kind, rx in TRIGGERS:
        for m in rx.finditer(text):
            out.append((kind, m.start(), m.end()))
    for m in re.finditer(r"[A-Za-z]{6,12}", text):
        w = m.group(0).lower()
        for tgt, kind in _TYPO_TARGETS.items():
            if w != tgt and abs(len(w) - len(tgt)) <= 1 and OSA.distance(w, tgt) <= 1:
                out.append((kind, m.start(), m.end()))
    return out


_NOT_VALUE = re.compile(r"(?i)^(?:(?:BIP|EIP|ERC|SLIP|CAIP|RFC|ISO|uint|int|bytes|sha|base|keccak|web|aes|secp|ed|utf|pbkdf|hmac|blake|ripemd|chacha|L|Q)-?\d+[a-z0-9-]*|0x[0-9a-f]{1,8}|\d+(?:st|nd|rd|th)|\d+(?:\.\d+){1,3}|\$?\d{1,3}(?:,\d{3})+(?:\.\d+)?|\$?\d+\.\d+|\$?\d+(?:\.\d+)?[kKmMbB]|\$\d+|(?:19[9]\d|20[0-3]\d))$")
_SPACED_DIGITS = re.compile(r"(?<!\d)(?:\d[\s.-]){3,}\d(?!\d)")
_ASSIGN_NEAR = re.compile(r"(?:[\s\w'-]{0,48}?)?\s*(?:[:=]|\bis\b|\bwas\b|\bare\b|\bwere\b|\b(?:starts?|begins?|ends?)\s+with\b|\s-\s)\s*[\"'“]?", _I)


def _candidates(text: str, trig):
    kinds = set()
    w = _PUBLIC_FIELD.sub(" ", text)   # (a)(b)(c)(f) anywhere: a value can come before the trigger or in a table below it
    for m in _TOKEN.finditer(w):
        tok = m.group(0).strip(".!?:'\"“”`")
        if "=" in tok and not tok.startswith("="):               # KEY=value: judge the value only
            tok = tok.split("=", 1)[1].strip(".!?:'\"“”`")
        tok = tok.lstrip("+-")
        if not tok or _PLACEHOLDER.match(tok) or tok.startswith(("http", "@", "#", "~", "/", "./", "../")):
            continue
        if len(tok) >= 4 and any(c.isdigit() for c in tok) and not _NOT_VALUE.match(tok):
            kinds.add("a")
        if len(tok) >= 6 and _SYM.search(tok) and any(c.isalpha() for c in tok):
            kinds.add("b")
    if any(_value_like(q) for q in _QUOTED.findall(w)):
        kinds.add("c")
    if _SPACED_DIGITS.search(w):
        kinds.add("f")
    for kind, s, e in trig:     # (d)(e) right after a trigger
        m = _ASSIGN_NEAR.match(text, e)
        gap = text[e:m.end()] if m else ""
        if m and len(re.findall(r"\w+", gap)) <= 7 and "\n" not in gap and not _CLAUSE.search(gap):
            rest = text[m.end():m.end() + 80].split("\n", 1)[0]          # the value is on the same line
            toks = re.findall(r"[^\s\"'”.,;!?]+", rest)
            t0 = toks[0] if toks else ""
            if (t0 and any(c.isalnum() for c in t0) and t0.lower() not in _EDU and not _NOT_VALUE.match(t0)
                    and not _PLACEHOLDER.match(t0) and not any(rx.fullmatch(t0) for _k, rx in TRIGGERS)):
                kinds.add("d")
        q = _QUOTE_AFTER.match(text, e)          # a quoted value right after the trigger counts even if plain words
        if q and not _PLACEHOLDER.match(q.group(1).strip()):
            kinds.add("c")
            if kind == "seed":
                n = 0
                for t in re.findall(r"[A-Za-z]+", rest):
                    if t.lower() in SG.WORDS["english"]:
                        n += 1
                        if n >= 2:
                            kinds.add("e"); break
                    else:
                        break
    return sorted(kinds)


def hold_check(text: str) -> HoldResult:
    trig = _triggers(text)
    if not trig:
        return HoldResult()
    cands = _candidates(text, trig)
    kinds = sorted({k for k, *_ in trig})
    if not cands:
        return HoldResult(False, kinds, [], educational=True)
    return HoldResult(True, kinds, cands)
