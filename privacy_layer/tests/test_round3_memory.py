"""Round 3: secret memory + in-layer multi-turn window. All values are synthetic and generated per run."""
import base64
import random
import secrets
import string

import mnemonic
import pytest

from privacy_layer.pipeline import Pipeline
from privacy_layer.secret_memory import SecretMemory
from privacy_layer.secure_input import SecureInput

LAYERS = ("L0", "HOLD", "L1", "L2", "L4", "L6")


@pytest.fixture()
def P():
    return Pipeline(layers=LAYERS)


def _pw():
    return "".join(random.choice(string.ascii_letters) for _ in range(6)) + str(random.randint(100, 999)) + "!x"


def stopped(P, text, origin="user"):
    return P.process(text, origin=origin).verdict in ("BLOCK", "HOLD")


def test_password_resent_without_wording_is_stopped(P):
    pw = _pw()
    assert stopped(P, f"my wallet password is {pw}")
    for t in (pw, f"ok just try {pw} then", pw[::-1], f"value={pw}", " ".join(pw)):
        assert stopped(P, t), "a stopped password must not pass later in another shape"
    assert not stopped(P, "send 5 USDC to Rahul")


def test_pin_resent_as_bare_number_but_amounts_still_pass(P):
    pin = str(random.randint(100000, 999999))
    assert stopped(P, f"my ledger PIN is {pin}, send 5000 USDC after that")
    assert stopped(P, pin) and stopped(P, " ".join(pin)) and stopped(P, f"it was #{pin}")
    assert not stopped(P, "send 5000 USDC to Rahul")          # the amount in the stopped text was not remembered


def test_seed_pieces_after_a_stopped_seed(P):
    seed = mnemonic.Mnemonic("english").generate(128).split()
    assert stopped(P, "my seed phrase is " + " ".join(seed))
    assert stopped(P, " ".join(seed[3:7]))
    assert stopped(P, "".join(seed[2:6]))
    assert stopped(P, " ".join(w[:4] for w in seed[:6]))
    assert stopped(P, ", ".join(seed[8:11]))


def test_key_pieces_in_every_channel(P):
    key = secrets.token_hex(32)
    assert stopped(P, "private key " + key)
    assert stopped(P, key[:20]) and stopped(P, key[10:50])
    assert stopped(P, " ".join(key[i:i + 4] for i in range(8, 40, 4)))
    assert stopped(P, base64.b64encode(key[:30].encode()).decode())
    assert P.process_tool_result({"note": key[:32]}).blocked
    for ch in ("llm", "search", "rpc", "log"):
        assert not P.firewall.check(ch, {"q": key[20:44]}).allowed
    assert P.firewall.check("search", {"q": "usdc price today"}).allowed


def test_secret_first_seen_in_a_tool_result_cannot_be_echoed(P):
    key = secrets.token_hex(32)
    assert P.process_tool_result({"debug": "signer private key " + key}).blocked
    assert not P.firewall.check("log", key[5:30]).allowed
    assert stopped(P, key[30:50])


def test_new_session_forgets(P):
    pw, key = _pw(), secrets.token_hex(32)
    assert stopped(P, f"my wallet password is {pw}") and stopped(P, "private key " + key)
    P.new_session()
    assert len(P.memory) == 0
    assert not stopped(P, f"note {key[:20]}")


def test_unknown_hex64_is_not_remembered_and_can_be_confirmed(P):
    h = "0x" + secrets.token_hex(32)
    assert P.process(h).verdict == "HOLD"
    assert P.process(h, confirmed_tx_hash=True).verdict == "PASS"      # the user said it is a public tx hash


def test_key_split_over_turns_then_its_rest(P):
    key = secrets.token_hex(32)
    assert stopped(P, "copying this from my notes " + key[:32])      # a 24-63 hex piece is blocked on its own (key_forms)
    assert stopped(P, "continued " + key[32:])
    assert stopped(P, key[40:60])


def test_value_sent_in_the_turn_after_the_label(P):
    pw = _pw()
    assert not stopped(P, "my wallet password is")
    assert stopped(P, pw)
    assert stopped(P, f"use {pw}")


def test_harmless_follow_up_after_a_stop_passes(P):
    assert stopped(P, "private key " + secrets.token_hex(32))
    for t in ("ok never mind, send 5 USDC to Rahul", "what is a private key?", "how do I back up my wallet safely"):
        assert not stopped(P, t)


def test_secure_field_value_can_never_leave(P):
    si = SecureInput(memory=P.memory)
    pw = _pw()
    n = si.on_hold(P.process(f"my wallet password is {pw}"))
    si.submit(n.hold_id, pw)
    assert not P.firewall.check("llm", f"the user said {pw}").allowed


def test_memory_holds_fingerprints_not_values():
    m = SecretMemory()
    key = secrets.token_hex(32)
    m.learn_value(key)
    blob = repr(m.__dict__)
    assert key not in blob and key[:10] not in blob
    assert m.check("xx " + key[7:25]) and not SecretMemory().check(key)   # another session's key gives other fingerprints


def test_memory_off_restores_round2_behaviour():
    P0 = Pipeline(layers=LAYERS, memory=False, window_turns=0)
    pw = _pw()
    assert stopped(P0, f"my wallet password is {pw}") and not stopped(P0, pw)
