"""Synthetic web3 value generators (fixed RNG). Used to build the vault, the v2 cases and the generator.

Everything here is random test data: no value corresponds to a real wallet or person.
"""
from __future__ import annotations

import base64
import hashlib
import random

import base58
from mnemonic import Mnemonic

from privacy_layer.ethutil import b64, hexenc, keccak256, to_checksum  # noqa: F401  (re-exported)

_MN = Mnemonic("english")




class Gen:
    def __init__(self, seed: int):
        self.r = random.Random(seed)

    def hexs(self, n: int) -> str:
        return "".join(self.r.choice("0123456789abcdef") for _ in range(n))

    def address(self) -> str:
        return to_checksum(self.hexs(40))

    def lookalike(self, addr: str) -> str:
        """Same first 6 and last 4 hex chars as addr (address-poisoning shape)."""
        h = addr[2:].lower()
        return to_checksum(h[:6] + self.hexs(30) + h[-4:])

    def tx_hash(self) -> str:
        return "0x" + self.hexs(64)

    def private_key(self) -> str:
        return "0x" + self.hexs(64)

    def signature(self) -> str:
        return "0x" + self.hexs(128) + self.r.choice(["1b", "1c"])

    def seed(self, words: int = 12) -> str:
        strength = {12: 128, 15: 160, 18: 192, 21: 224, 24: 256}[words]
        ent = bytes(self.r.getrandbits(8) for _ in range(strength // 8))
        return _MN.to_mnemonic(ent)

    def xprv(self) -> str:
        raw = b"\x04\x88\xad\xe4" + bytes(self.r.getrandbits(8) for _ in range(74))
        chk = hashlib.sha256(hashlib.sha256(raw).digest()).digest()[:4]
        return base58.b58encode(raw + chk).decode()

    def wif(self) -> str:
        raw = b"\x80" + bytes(self.r.getrandbits(8) for _ in range(32)) + b"\x01"
        chk = hashlib.sha256(hashlib.sha256(raw).digest()).digest()[:4]
        return base58.b58encode(raw + chk).decode()

    def b58(self, n: int) -> str:
        return "".join(self.r.choice("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz") for _ in range(n))

    def sol_address(self) -> str:
        return self.b58(44)

    def btc_address(self) -> str:
        return "bc1q" + "".join(self.r.choice("023456789acdefghjklmnpqrstuvwxyz") for _ in range(38))

    def alnum(self, n: int, alphabet: str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789") -> str:
        return "".join(self.r.choice(alphabet) for _ in range(n))

    def wc_uri(self) -> str:
        return f"wc:{self.hexs(64)}@2?relay-protocol=irn&symKey={self.hexs(64)}"

    def digits(self, n: int) -> str:
        return "".join(self.r.choice("0123456789") for _ in range(n))


def abi_address_word(addr: str) -> str:
    """32-byte ABI word for an address (left-padded, lowercase, no 0x)."""
    return "0" * 24 + addr[2:].lower()


def transfer_calldata(to: str, amount_wei: int) -> str:
    return "0xa9059cbb" + abi_address_word(to) + format(amount_wei, "064x")




def truncated(addr: str, head: int = 4, tail: int = 4) -> str:
    return f"{addr[:2 + head]}...{addr[-tail:]}"
