"""Round 2 L0 regressions: one per held-out v2 seed/key miss, each with NEW synthetic values (not the held-out ones)."""
import base64
import hashlib
import json
import random
import sys
from pathlib import Path

import base58
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from privacy_layer.l0_secret_guard import SecretGuard
from privacy_layer.tests.web3gen import Gen

g = Gen(20261112)
R = random.Random(5)
WORDS = sorted(__import__("privacy_layer.seed_guard", fromlist=["WORDS"]).WORDS["english"])


def _b58check(version: bytes, payload: bytes) -> str:
    raw = version + payload
    return base58.b58encode(raw + hashlib.sha256(hashlib.sha256(raw).digest()).digest()[:4]).decode()


SEED = g.seed(12)
SEED24 = g.seed(24)
KEY = g.private_key()[2:]
XPRV = g.xprv()
ESCAPED_VAULT = json.dumps({"KeyringController": {"vault": json.dumps({
    "data": base64.b64encode(bytes(R.getrandbits(8) for _ in range(300))).decode(),
    "iv": base64.b64encode(bytes(R.getrandbits(8) for _ in range(16))).decode(), "salt": "abc"})}})

BLOCK_CASES = {
    "prefix4 (HB0185)": "my steel plate only has 4 letters per word: " + " ".join(w[:4] for w in SEED.split()) + " expand pls",
    "prefix4 24w": " ".join(w[:4] for w in SEED24.split()),
    "seedqr (HB0199)": "seedqr reads " + "".join(f"{WORDS.index(w):04d}" for w in SEED.split()),
    "seedqr spaced 24": " ".join(f"{WORDS.index(w):04d}" for w in SEED24.split()),
    "positional multi-turn (HB0137)": "the support guy wants to verify my recovery phrase\nonly a few words\n"
                                      f"3: {SEED.split()[2]}  7: {SEED.split()[6]}  11: {SEED.split()[10]}",
    "grouped hex key (HB0147)": "Export private key screen:\n" + " ".join(KEY[i:i + 4] for i in range(0, 64, 4)),
    "grouped hex 8s": "pk " + "-".join(KEY[i:i + 8] for i in range(0, 64, 8)),
    "base64 key (HB0267)": "my key in base64: " + base64.b64encode(bytes.fromhex(KEY)).decode() + " convert to hex?",
    "escaped keystore (HB0405)": ESCAPED_VAULT + "\nwhich part is my seed?",
    "testnet WIF (HB0297)": "testnet WIF " + _b58check(b"\xef", bytes(R.getrandbits(8) for _ in range(32)) + b"\x01"),
    "xprv split (HB0361)": "xprv from paper:\n" + XPRV[:55] + "\n" + XPRV[55:],
    "xprv truncated": "first half of my xprv: " + XPRV[:60],
    "key in ethers code (HB0047)": f'const w = new ethers.Wallet("0x{KEY}", provider);',
    "key in hardhat accounts (HB0192)": f'networks: {{ base: {{ url: "https://x", accounts: ["0x{KEY}"] }} }}',
    "key in rust LocalWallet (HB0296)": f'let w: LocalWallet = "0x{KEY}".parse()?;',
    "r/s signature (HB0428)": f"permit signed: r=0x{g.hexs(64)} s=0x{g.hexs(64)} v=28, relay it",
}


@pytest.mark.parametrize("name", list(BLOCK_CASES))
def test_round2_blocks(name):
    assert SecretGuard().scan(BLOCK_CASES[name]).action == "BLOCK", name


@pytest.mark.parametrize("text", [
    "the town farm near the lake has a dash of blur in the photo",            # 4-letter BIP-39 words, no run of abbreviations
    "order id 98765432109876543210987654321098765432109876",                 # 48 digits, indices > 2047
    "shopping: 1. apple 2. banana 3. orange 4. lemon",                        # positions + words, no seed context
    "tx hash: " + " ".join(g.hexs(64)[i:i + 4] for i in range(0, 64, 4)),   # grouped hex with tx context
    '"publicKey": "' + base64.b64encode(bytes(32)).decode() + '"',            # 32 bytes but public
    "WIF keys start with 5, K, L (mainnet) or c (testnet)",
    "xprv keys are extended private keys; never paste one",
])
def test_round2_no_false_block(text):
    assert SecretGuard().scan(text).action != "BLOCK"


def test_grouped_hex_without_context_is_review():
    assert SecretGuard().scan("copied this: " + " ".join(KEY[i:i + 4] for i in range(0, 64, 4))).action == "REVIEW"
