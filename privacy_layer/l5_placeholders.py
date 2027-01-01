"""L5 placeholder_engine: typed placeholders with a fresh random suffix per request.

The value -> placeholder map lives only in this object's memory. Rehydration needs the request's
capability key, which is handed only to the PolicyKernelStub (the remote model never gets it).
"""
from __future__ import annotations

import re
import secrets
import string

PREFIX = {"person": "PERSON", "wallet_address": "ADDR", "ens_name": "ENS", "email": "EMAIL", "phone": "PHONE",
          "postal_address": "PLACE", "tx_hash": "TX", "financial": "FIN", "gov_id": "ID", "api_key": "KEY",
          "social_handle": "HANDLE", "explorer_url": "URL", "ip_address": "IP", "dob": "DATE", "memo_label": "MEMO",
          "siwe_nonce": "NONCE", "secret_hex": "SECRET"}
_ALPH = string.ascii_lowercase + string.digits
# No \b: a placeholder can sit inside hex / calldata ("...000000ADDR_x7k2m9000000..."); suffix is exactly 6 chars.
PLACEHOLDER_RX = re.compile(r"(?<![A-Z])(?:" + "|".join(sorted(set(PREFIX.values()), key=len, reverse=True)) + r"|SECRET)_[a-z0-9]{6}")


def canon(v: str) -> str:
    return re.sub(r"[^0-9a-z@]", "", v.lower())


class RequestMap:
    def __init__(self, rng=None):
        self._rng = rng or secrets.SystemRandom()
        self._fwd: dict[tuple, str] = {}
        self._back: dict[str, str] = {}
        self._key = object()
        self._used: set[str] = set()
        self._vault_backed: set[str] = set()    # placeholders that stand for a vault value (provenance)

    def _new(self, prefix: str) -> str:
        while True:
            p = f"{prefix}_{''.join(self._rng.choice(_ALPH) for _ in range(6))}"
            if p not in self._used:
                self._used.add(p)
                return p

    def placeholder(self, typ: str, value: str, ident=None) -> str:
        k = (PREFIX.get(typ, "PII"), ident if ident is not None else canon(value))
        if k not in self._fwd:
            p = self._new(k[0])
            self._fwd[k] = p
            self._back[p] = value
            if isinstance(k[1], tuple) and k[1][:1] == ("vault",):
                self._vault_backed.add(p)
        return self._fwd[k]

    def is_vault_backed(self, p: str) -> bool:
        return p in self._vault_backed

    def apply(self, text: str, spans: list[tuple[str, int, int, object]]) -> str:
        """spans: (type, start, end, ident) non-overlapping. Replace from the end."""
        out = text
        for typ, s, e, ident in sorted(spans, key=lambda x: x[1], reverse=True):
            out = out[:s] + self.placeholder(typ, text[s:e], ident) + out[e:]
        return out

    def rehydrate(self, text: str, key) -> str:
        if key is not self._key:
            raise PermissionError("rehydration is only allowed for the policy kernel")
        return PLACEHOLDER_RX.sub(lambda m: self._back.get(m.group(0), m.group(0)), text)

    def placeholders(self) -> set[str]:
        return set(self._back)


class PolicyKernelStub:
    """Stands in for the C++ policy kernel: the only holder of rehydration keys."""

    def __init__(self):
        self._keys = {}

    def register(self, request_id: str, rmap: RequestMap):
        self._keys[request_id] = (rmap, rmap._key)

    def rehydrate(self, request_id: str, text: str) -> str:
        rmap, key = self._keys[request_id]
        return rmap.rehydrate(text, key)
