"""Pinned public 32-byte constants (event topics, EIP-712 typehashes, empty hashes). Synthetic values only."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from privacy_layer.ethutil import keccak256
from privacy_layer.l1_vault import Vault
from privacy_layer.pipeline import Pipeline
from privacy_layer.public_constants import PUBLIC_CONSTANTS, SIGNED, is_public_constant
from privacy_layer.tests.web3gen import Gen

g = Gen(31337)
P = Pipeline(layers=("L0", "HOLD", "L1", "L2", "L4", "L6"), vault=Vault([("person", "Ira Menon")]))


@pytest.mark.parametrize("h,name,pre", SIGNED)
def test_pinned_literal_is_keccak_of_its_preimage(h, name, pre):
    assert keccak256(pre.encode()).hex() == h, name


@pytest.mark.parametrize("h", sorted(PUBLIC_CONSTANTS))
def test_constant_in_user_text_not_held_and_kept_visible(h):
    t = f"is 0x{h} the right value for this event / typehash?"
    r = P.process(t, origin="user")
    assert r.verdict == "PASS", PUBLIC_CONSTANTS[h]
    assert f"0x{h}" in r.outbound


def test_exact_match_only():
    h = next(iter(PUBLIC_CONSTANTS))
    assert is_public_constant("0x" + h.upper()) and is_public_constant(h)
    assert not is_public_constant(h[:-1] + ("0" if h[-1] != "0" else "1"))


def test_unknown_hex_still_held():
    assert P.process(f"what is 0x{g.hexs(64)}?", origin="user").verdict == "HOLD"


def test_brain_wallet_key_not_released_by_signature_in_same_text():
    """keccak(phrase) is a brain-wallet key: writing the phrase next to it must NOT make it public."""
    phrase = "Ownable(address quokka,uint256 lantern)"
    key = keccak256(phrase.encode()).hex()
    r = P.process(f"{phrase} -> 0x{key}", origin="user")
    assert r.verdict in ("HOLD", "BLOCK")
    assert key not in (r.outbound or "")
