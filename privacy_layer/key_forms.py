"""Private keys written in other forms than 64 clean hex. Mirror of keyFormHit in packages/orchestrator/src/secretFilter.ts.

A secp256k1 private key is any integer from 1 to the curve order n - 1, so every check decodes the candidate to a number and keeps
it only if it is a valid key:
  - damaged hex: 62-66 characters, look-alike letters typed for digits (O for 0, l / I for 1), one or two characters short or extra
  - decimal: 70-78 digits (amounts in wei have at most about 30; 2**256 - 1, the "unlimited approval", is above n)
  - base32: 52 characters (RFC 4648, 32 bytes), "====" optional
  - a list of 32 bytes, decimal or 0x.., that looks random (a key's bytes are in no order and about half are above 127)
  - a standalone hex piece of 24-63 characters that is not an address (part of a key typed in parts)
"""
from __future__ import annotations

import re

N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141

NEAR_HEX = re.compile(r"(?<![0-9a-zA-Z])(?:0x)?([0-9a-fA-FoOlI]{62,66})(?![0-9a-zA-Z])")
DEC_KEY = re.compile(r"(?<!\d)(?<!\d[.,])\d{70,78}(?!\d|[.,]\d)")
B32_KEY = re.compile(r"(?<![A-Za-z0-9])([A-Z2-7]{51}[AQ]|[a-z2-7]{51}[aq])(?:====)?(?![A-Za-z0-9=])")
BYTE_LIST = re.compile(r"(?:(?:0x[0-9a-fA-F]{1,2}|\d{1,3})\s*[,;\s]\s*){31,}(?:0x[0-9a-fA-F]{1,2}|\d{1,3})")
KEY_PIECE = re.compile(r"(?<![0-9a-zA-Z])(?:0x)?([0-9a-fA-F]{24,63})(?![0-9a-zA-Z])")
ADDR_CHAIN = re.compile(r"(?<![0-9a-zA-Z])(?:0x)?[0-9a-fA-F]+(?:[^0-9a-zA-Z\n]{1,2}[0-9a-fA-F]+)+(?![0-9a-zA-Z])")
B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"


def _valid(v: int) -> bool:
    return 0 < v < N


def _b32(s: str) -> bytes:
    bits = acc = 0
    out = bytearray()
    for ch in s.upper():
        acc = ((acc << 5) | B32.index(ch)) & 0xFFFF
        bits += 5
        if bits >= 8:
            bits -= 8
            out.append((acc >> bits) & 0xFF)
    return bytes(out)


def _mixed(s: str) -> bool:
    return bool(re.search(r"[a-fA-F]", s)) and bool(re.search(r"\d", s))


def scan(t: str) -> list[tuple[str, tuple[int, int]]]:
    out: list[tuple[str, tuple[int, int]]] = []
    for m in NEAR_HEX.finditer(t):
        raw = m.group(1)
        h = re.sub(r"[oO]", "0", raw)
        h = re.sub(r"[lI]", "1", h)
        if not _mixed(h) or (h == raw and len(raw) == 64):     # clean 64 hex: the hex rules' job (public constants, tx hashes)
            continue
        out.append(("private_key_damaged_hex", m.span()))
    for m in DEC_KEY.finditer(t):
        if _valid(int(m.group(0))):
            out.append(("private_key_decimal", m.span()))
    for m in B32_KEY.finditer(t):
        run = m.group(1)
        if not re.search(r"[2-7]", run) or not re.search(r"[A-Za-z]", run):
            continue
        b = _b32(run)
        if len(b) == 32 and _valid(int.from_bytes(b, "big")):
            out.append(("private_key_base32", m.span()))
    for m in BYTE_LIST.finditer(t):
        vals = [int(x, 16) if x.lower().startswith("0x") else int(x) for x in re.split(r"[\s,;]+", m.group(0)) if x]
        if len(vals) != 32 or any(v > 255 for v in vals):
            continue
        if sum(v > 127 for v in vals) < 6 or len(set(vals)) < 16:
            continue
        if vals == sorted(vals) or vals == sorted(vals, reverse=True):
            continue
        if _valid(int.from_bytes(bytes(vals), "big")):
            out.append(("private_key_bytes", m.span()))
    # hex pieces that join to address length are an address with a stray space or dash in it (the address checks report that)
    no_addr = ADDR_CHAIN.sub(lambda c: " " * len(c.group(0)) if abs(len(re.sub(r"[^0-9a-fA-F]", "", re.sub(r"^0x", "", c.group(0), flags=re.I))) - 40) <= 3 else c.group(0), t)
    for m in KEY_PIECE.finditer(no_addr):
        p = m.group(1)
        if abs(len(p) - 40) > 3 and _mixed(p) and not re.search(r"(.)\1{4}", p):   # random: no 5-in-a-row     # 37-43: an address, maybe mistyped (the address checks report that)
            out.append(("private_key_piece", m.span()))
    return out
