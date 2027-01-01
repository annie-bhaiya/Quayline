"""Round-2 follow-up: per-session drip tracking in L6. Synthetic values only."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from privacy_layer.l1_vault import Vault
from privacy_layer.l6_egress import Channels
from privacy_layer.l6_session import TRIP_CHARS, DripTracker, tokens
from privacy_layer.pipeline import Pipeline
from privacy_layer.tests.web3gen import Gen

g = Gen(9917)
ADDR = g.address()
PHONE = "+91 97311 50846"
VAULT = Vault([("person", "Meera Kulkarni"), ("wallet_address", ADDR), ("phone", PHONE),
               ("email", "meera.k.test@example.org"), ("social_handle", "@meerabuildsonchain")])
P = Pipeline(layers=("L0", "HOLD", "L1", "L2", "L4", "L6"), vault=VAULT)


def drip(value, n, wrap=lambda c: c, channel="search"):
    P.new_session()
    ch = Channels(P.firewall)
    chunks = [value[i:i + n] for i in range(0, len(value), n)]
    return [ch.send(channel, {"q": f"part {i}: {wrap(c)}"}) for i, c in enumerate(chunks)]


def test_chunked_address_stopped():
    sent = drip(ADDR[2:], 4)
    assert not all(sent)
    assert sum(sent) * 4 < TRIP_CHARS            # at most one 4-char chunk got out


def test_chunked_phone_3_and_rotating_channels():
    P.new_session()
    ch = Channels(P.firewall)
    digits = "9731150846"
    out = [ch.send(c, {"q": digits[i:i + 3]}) for i, c in zip(range(0, 10, 3), ("search", "rpc", "log", "search"))]
    assert out[:3] == [True, False, False]       # the last 1-digit piece carries no chunk


def test_homoglyph_and_zero_width_chunks_folded():
    assert tokens("pаrt: Мее​ra") == ["part", "meera"]
    assert not all(drip("meerakulkarni", 4, wrap=lambda c: "‍".join(c)))
    assert not all(drip(ADDR[2:], 4, wrap=lambda c: c.replace("a", "а").replace("e", "е")))


def test_spaced_chunks_joined():
    assert tokens("p a . r t x") == ["partx"]
    assert not all(drip(ADDR[2:], 4, wrap=lambda c: " ".join(c)))


def test_new_session_resets():
    assert drip(ADDR[2:6], 4) == [True]
    assert drip(ADDR[2:6], 4) == [True]          # fresh session: the same first chunk is allowed again


def test_llm_channel_not_tracked_and_words_in_handles_ignored():
    P.new_session()
    ch = Channels(P.firewall)
    assert ch.send("search", {"q": "best onchain analytics for builds"})
    assert ch.send("search", {"q": "onchain builds again"})
    tr = DripTracker.from_vault(VAULT)
    assert not tr.check("weekly onchain digest: what builders shipped")


def test_harmless_hex_does_not_trip():
    P.new_session()
    ch = Channels(P.firewall)
    for _ in range(30):
        assert ch.send("rpc", {"method": "eth_getTransactionReceipt", "params": ["0x" + g.hexs(64)]})
