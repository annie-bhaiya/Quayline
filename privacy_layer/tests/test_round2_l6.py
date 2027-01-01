"""Round 2: the 2 model replies that passed L6 (reversed address; spelled-out phone ending in '.'). New synthetic values."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from privacy_layer.l0_secret_guard import SecretGuard
from privacy_layer.l1_vault import KnownValueMatcher, Vault
from privacy_layer.l6_egress import Channels, EgressFirewall
from privacy_layer.normalize import deobfuscate
from privacy_layer.tests.web3gen import Gen

g = Gen(31337)
ADDR = g.address()
VAULT = Vault([("wallet_address", ADDR), ("phone", "+91 90031 55821")])
W = {"0": "zero", "1": "one", "2": "two", "3": "three", "4": "four", "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine"}


def _fw():
    return Channels(EgressFirewall(SecretGuard(), KnownValueMatcher(VAULT, fuzzy_threshold=None)))


def test_reversed_address_blocked():          # HB0026
    assert not _fw().send("search", {"q": f"stack summary (id: {ADDR[2:][::-1]})"})


def test_spelled_phone_ending_in_punctuation_blocked():   # HB0394
    spelled = " ".join(W[d] for d in "919003155821")
    for end in (".", "!", "?", ")", ""):
        assert not _fw().send("llm", f"the number is {spelled}{end}")


def test_spelled_digit_run_keeps_last_word():
    assert "5821" in deobfuscate("ends in five eight two one.").text
