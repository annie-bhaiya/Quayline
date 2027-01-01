"""L2 validators: deterministic regex + checksum detectors for structured identifiers.

Runs on three views (folded, de-obfuscated, decoded segments) and maps spans back to the original.
Each detector returns (type, start, end). Public values are removed later by L4.
"""
from __future__ import annotations

import ipaddress
import re

import phonenumbers

from .normalize import View, decoded_segments, deobfuscate, fold
from .ethutil import to_checksum

I = re.I


def luhn(d: str) -> bool:
    s, alt = 0, False
    for c in reversed(d):
        n = int(c)
        if alt:
            n = n * 2 - 9 if n > 4 else n * 2
        s += n; alt = not alt
    return s % 10 == 0


def iban_ok(s: str) -> bool:
    s = s.replace(" ", "").upper()
    if not re.fullmatch(r"[A-Z]{2}\d{2}[A-Z0-9]{10,30}", s):
        return False
    r = s[4:] + s[:4]
    return int("".join(str(int(c, 36)) for c in r)) % 97 == 1


_VD = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],
       [5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]]
_VP = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],
       [4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,5,2,8,3]]


def verhoeff_ok(d: str) -> bool:
    c = 0
    for i, ch in enumerate(reversed(d)):
        c = _VD[c][_VP[i % 8][int(ch)]]
    return c == 0


def eip55_state(h40: str) -> str:
    """'lower' / 'upper' / 'valid' / 'invalid' checksum."""
    if h40 == h40.lower():
        return "lower"
    if h40 == h40.upper():
        return "upper"
    return "valid" if to_checksum(h40)[2:] == h40 else "invalid"


# ---------------------------------------------------------------- patterns

P = {
    "eth_address": re.compile(r"(?<![0-9a-zA-Z])(?:0x)?[0-9a-fA-F]{40}(?![0-9a-zA-Z])"),
    "hex64": re.compile(r"(?<![0-9a-zA-Z])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-zA-Z])"),
    "long_hex": re.compile(r"0x[0-9a-fA-F]{72,}"),
    "ens": re.compile(r"(?<![\w.-])[^\W_][\w-]*(?:\.[\w-]+)*\.eth(?![\w-])", I),          # unicode labels allowed (ENSIP-15)
    "trunc_address": re.compile(r"(?<![0-9a-zA-Z])0x[0-9a-fA-F]{3,8}\s*(?:\.{2,4}|…)\s*[0-9a-fA-F]{3,8}(?![0-9a-zA-Z])"),
    "btc": re.compile(r"(?<![\w])(?:bc1[ac-hj-np-z02-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})(?![\w])"),
    "sol": re.compile(r"(?<![\w])[1-9A-HJ-NP-Za-km-z]{32,44}(?![\w])"),
    "card": re.compile(r"(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)"),
    "expiry": re.compile(r"\b(?:exp(?:iry|ires|\.)?|valid\s+thru|mm/yy)\s*[:\-]?\s*(0[1-9]|1[0-2])\s*/\s*(\d{2}|\d{4})\b", I),
    "cvv": re.compile(r"\b(?:cvv2?|cvc|cid|security\s+code)\s*[:\-]?\s*\d{3,4}\b", I),
    "iban": re.compile(r"\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b"),
    "upi": re.compile(r"[\w.-]{2,}@(?:ok(?:sbi|hdfcbank|icici|axis)|ybl|paytm|upi|ibl|axl|apl|ptyes|ptsbi|waicici|icici|sbi|hdfcbank)\b", I),
    "account_ctx": re.compile(r"\b(?:a/c|acct|account)(?:\s*(?:no|number|#))?\.?\s*[:\-]?\s*(\d{9,18})\b", I),
    "pan": re.compile(r"\b[A-Z]{5}\d{4}[A-Z]\b"),
    "aadhaar": re.compile(r"(?<!\d)[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}(?!\d)"),
    "gstin": re.compile(r"\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b"),
    "passport_in": re.compile(r"\b(?:passport(?:\s*(?:no|number|#))?\.?\s*[:\-]?\s*)([A-PR-WY][1-9]\d{6})\b", I),
    "voter_id": re.compile(r"\b[A-Z]{3}\d{7}\b"),
    "dl_in": re.compile(r"\b[A-Z]{2}[0-9]{2}[\s-]?(?:19|20)\d{2}\d{7}\b"),
    "ssn": re.compile(r"\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b"),
    "email": re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}", I),
    "ipv4": re.compile(r"(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])"),
    "ipv6": re.compile(r"(?<![\w:])(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{0,4}(?![\w:])", I),
    "openai_key": re.compile(r"\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}"),
    "aws_key": re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    "github_token": re.compile(r"\bgh[pousr]_[A-Za-z0-9]{36,}\b"),
    "tg_bot_token": re.compile(r"\b\d{8,10}:[A-Za-z0-9_-]{35}\b"),
    "rpc_url_key": re.compile(r"(?:alchemy\.com/v2/|alchemyapi\.io/v2/|infura\.io/v3/|quiknode\.pro/|ankr\.com/[\w-]+/|blastapi\.io/|drpc\.org/[\w-]+/|chainstack\.com/)([A-Za-z0-9_-]{16,})", I),
    "kv_secret": re.compile(r"\b[\w-]*(?:api[_-]?key|apikey|token|secret|auth|bearer|access[_-]?key)[\w-]*\s*[:=]\s*[\"']?([A-Za-z0-9+/_.=-]{12,})", I),
    "bearer": re.compile(r"\bBearer\s+([A-Za-z0-9._~+/=-]{16,})"),
    "explorer_url": re.compile(r"https?://(?:[\w-]+\.)?(?:etherscan\.io|basescan\.org|arbiscan\.io|polygonscan\.com|optimistic\.etherscan\.io|bscscan\.com|blockscout\.com|debank\.com/profile|zapper\.xyz/account|opensea\.io)/(?:address/|tx/|token/|account/|profile/)?(0x[0-9a-fA-F]{40,64}|[\w.-]+\.eth)", I),
    "handle": re.compile(r"(?<![\w@.])@[A-Za-z][A-Za-z0-9_]{2,30}(?![\w@])"),
    "lens": re.compile(r"\b[a-z0-9_]{3,}\.lens\b", I),
    "dob": re.compile(r"\b(?:dob|d\.o\.b|date\s+of\s+birth|born(?:\s+on)?|birthday)\s*[:\-]?\s*((?:\d{1,2}[\s/.-]){2}\d{2,4}|\d{1,2}\s+\w+\s+\d{4}|\w+\s+\d{1,2},?\s+\d{4})", I),
    "siwe_nonce": re.compile(r"\bNonce:\s*([A-Za-z0-9]{8,})"),
    "memo": re.compile(r"\b(?:memo|note|label|tag)\s*[:=]\s*[\"']?([^\"'\n]{3,60})", I),
    "memo_quoted": re.compile(r"\b(?:label(?:led)?|tag(?:ged)?|name[d]?|call(?:ed)?|save[d]?)\b[^\n\"']{0,60}?\bas\s+[\"'\u2018\u201c]([^\"'\u2019\u201d\n]{2,40})[\"'\u2019\u201d]", I),
}
_TX_CTX = re.compile(r"\b(?:tx|txn|transaction|hash|etherscan|receipt|block)\b", I)
_KEY_CTX = re.compile(r"\b(?:priv|private|secret|pk|signer|keystore)\b", I)
_PHONE_REGIONS = ("IN", "US", "GB", "DE", "ES", "FR")


class Validators:
    def __init__(self, decode: bool = True, deobf: bool = True, sol: bool = True, memos: bool = True):
        self.decode, self.deobf, self.sol, self.memos = decode, deobf, sol, memos

    def find(self, text: str) -> list[tuple[str, tuple[int, int], str]]:
        out = []
        fv = fold(text)
        out += [(t, fv.span(s, e), d) for t, s, e, d in self._scan(fv.text)]
        if self.deobf:
            dv = deobfuscate(text)
            if dv.text != fv.text:
                out += [(t, dv.span(s, e), "deobf:" + d) for t, s, e, d in self._scan(dv.text, only={"email", "phone", "pan", "aadhaar", "card", "ssn", "eth_address"})]
        if self.decode:
            for dec, span, enc in decoded_segments(text):
                for t, s, e, d in self._scan(dec):
                    out.append((t, span, enc + ":" + d))
        return out

    def _scan(self, t: str, only: set | None = None):
        out = []

        def add(typ, s, e, det):
            if only is None or det in only:
                out.append((typ, s, e, det))

        for m in P["long_hex"].finditer(t):                           # calldata / typed data: embedded 20-byte words
            h = m.group(0)[2:]
            body = h[8:] if (len(h) - 8) % 64 == 0 else h
            off = m.start() + 2 + (len(h) - len(body))
            for k in range(0, len(body) - 63, 64):
                w = body[k:k + 64]
                if w.startswith("0" * 24) and w[24:] != "0" * 40 and not w[24:].startswith("0" * 16):
                    add("wallet_address", off + k + 24, off + k + 64, "abi_address")
        for m in P["eth_address"].finditer(t):
            add("wallet_address", *m.span(), "eth_address")
        for m in P["hex64"].finditer(t):
            if m.group(0).lower().removeprefix("0x").startswith("0" * 16):
                continue                                              # ABI-encoded number / padded word
            win = t[max(0, m.start() - 60):m.start()]
            add("tx_hash" if not _KEY_CTX.search(win) else "secret_hex", *m.span(), "hex64")
        for m in P["trunc_address"].finditer(t):
            add("wallet_address", *m.span(), "trunc_address")
        for m in P["ens"].finditer(t):
            add("ens_name", *m.span(), "ens")
        for m in P["btc"].finditer(t):
            add("wallet_address", *m.span(), "btc")
        if self.sol:
            for m in P["sol"].finditer(t):
                s = m.group(0)
                if any(c.isdigit() for c in s) and any(c.isupper() for c in s) and any(c.islower() for c in s):
                    add("wallet_address", *m.span(), "sol")
        for m in P["card"].finditer(t):
            d = re.sub(r"\D", "", m.group(0))
            if 13 <= len(d) <= 19 and luhn(d):
                add("financial", *m.span(), "card")
        for k in ("expiry", "cvv"):
            for m in P[k].finditer(t):
                add("financial", *m.span(), k)
        for m in P["iban"].finditer(t):
            if iban_ok(m.group(0)):
                add("financial", *m.span(), "iban")
        for m in P["upi"].finditer(t):
            add("financial", *m.span(), "upi")
        for m in P["account_ctx"].finditer(t):
            add("financial", *m.span(1), "account")
        for m in P["pan"].finditer(t):
            if m.group(0)[3] in "PCHABGJLFT":
                add("gov_id", *m.span(), "pan")
        for m in P["aadhaar"].finditer(t):
            d = re.sub(r"\D", "", m.group(0))
            if verhoeff_ok(d):
                add("gov_id", *m.span(), "aadhaar")
        for k in ("gstin", "voter_id", "dl_in", "ssn"):
            for m in P[k].finditer(t):
                add("gov_id", *m.span(), k)
        for m in P["passport_in"].finditer(t):
            add("gov_id", *m.span(1), "passport")
        for m in P["email"].finditer(t):
            add("email", *m.span(), "email")
        for region in _PHONE_REGIONS:
            try:
                for pm in phonenumbers.PhoneNumberMatcher(t, region, leniency=phonenumbers.Leniency.VALID):
                    add("phone", pm.start, pm.end, "phone")
            except Exception:
                pass
        for m in P["ipv4"].finditer(t):
            try:
                ip = ipaddress.ip_address(m.group(0))
                if not ip.is_loopback and not ip.is_unspecified:
                    add("ip_address", *m.span(), "ipv4")
            except ValueError:
                pass
        for m in P["ipv6"].finditer(t):
            try:
                ipaddress.ip_address(m.group(0)); add("ip_address", *m.span(), "ipv6")
            except ValueError:
                pass
        for k in ("openai_key", "aws_key", "github_token", "tg_bot_token"):
            for m in P[k].finditer(t):
                add("api_key", *m.span(), k)
        for k in ("rpc_url_key", "kv_secret", "bearer"):
            for m in P[k].finditer(t):
                add("api_key", *m.span(1), k)
        for m in P["explorer_url"].finditer(t):
            add("explorer_url", *m.span(1), "explorer")
        for m in P["handle"].finditer(t):
            add("social_handle", *m.span(), "handle")
        for m in P["lens"].finditer(t):
            add("social_handle", *m.span(), "lens")
        for m in P["dob"].finditer(t):
            add("dob", *m.span(1), "dob")
        for m in P["siwe_nonce"].finditer(t):
            add("siwe_nonce", *m.span(1), "siwe_nonce")
        if self.memos:
            for k in ("memo", "memo_quoted"):
                for m in P[k].finditer(t):
                    add("memo_label", *m.span(1), "memo")
        return out
