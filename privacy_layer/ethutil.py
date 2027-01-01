"""Small Ethereum / encoding helpers used by the layers (EIP-55 checksum, base64 / hex encodings)."""
from __future__ import annotations

import base64

from Crypto.Hash import keccak


def keccak256(b: bytes) -> bytes:
    k = keccak.new(digest_bits=256)
    k.update(b)
    return k.digest()


def to_checksum(addr_hex40: str) -> str:
    """EIP-55 checksum encoding of a 40-hex address (no 0x)."""
    a = addr_hex40.lower()
    h = keccak256(a.encode()).hex()
    return "0x" + "".join(c.upper() if c.isalpha() and int(h[i], 16) >= 8 else c for i, c in enumerate(a))


def b64(s: str) -> str:
    return base64.b64encode(s.encode()).decode()


def hexenc(s: str) -> str:
    return s.encode().hex()
