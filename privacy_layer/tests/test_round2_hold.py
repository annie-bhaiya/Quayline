"""Round 2: HOLD policy, origin rule, REVIEW->HOLD merge, secure input. Synthetic values only."""
import logging
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from privacy_layer.hold import hold_check
from privacy_layer.l1_vault import Vault
from privacy_layer.l6_egress import Channels
from privacy_layer.pipeline import Pipeline
from privacy_layer.secure_input import KERNEL_TOKEN, SecureInput
from privacy_layer.tests.web3gen import Gen

g = Gen(4711)
VAULT = Vault([("person", "Anika Rao"), ("wallet_address", g.address())])
P = Pipeline(layers=("L0", "HOLD", "L1", "L2", "L4", "L6"), vault=VAULT)
HEX = g.hexs(64)

HELD = [
    "my metamask password is Kiwi#4471, is that strong?",
    "chose 552913 as the PIN, ok?",
    "BINANCE_API_SECRET=Qm7rTz2LwP9xVb4N8cKd3sYh\nSYMBOL=ETHUSDT",
    "pin for the ledger is 7 7 1 2 0 4",
    "Seed passphrase (25th word): 'velvet moon river'",
    "site,user,password\nrabby,anika,rb-Yq81Lmz\nbank,anika,Tulip!9922",
    "Extend this seed with custom words: Mumbai@Rains",
    "2FA backup: 4821 9930",
]
NOT_HELD = [
    "what is a seed phrase and why is it 12 or 24 words?",
    "never share your private key or recovery phrase with support",
    "how does the 25th word (BIP-39 passphrase) work?",
    "Acme Labs raised a $3M seed round on Base",
    "rails db:seed fails after the migration, any idea?",
    "WIF is base58check of 0x80 plus the key",
]


@pytest.mark.parametrize("text", HELD)
def test_held(text):
    assert hold_check(text).held, text
    r = P.process(text, origin="user")
    assert r.verdict in ("HOLD", "BLOCK") and r.outbound is None


@pytest.mark.parametrize("text", NOT_HELD)
def test_educational_not_held(text):
    h = hold_check(text)
    assert not h.held, (text, h)


def test_hold_only_for_user_origins():
    t = "chose 552913 as the PIN, ok?"          # L0 does not catch this wording; HOLD does
    assert P.process(t, origin="user").verdict == "HOLD"
    assert P.process(t, origin="user_file").verdict == "HOLD"
    assert P.process(t, origin="external").verdict != "HOLD"


def test_review_merged_into_hold_and_tx_confirm():
    t = f"copied this: 0x{HEX}"
    r = P.process(t, origin="user")
    assert r.verdict == "HOLD" and r.hold_kinds == ["hex64"] and r.outbound is None
    r2 = P.process(t, origin="user", confirmed_tx_hash=True)
    assert r2.verdict == "PASS" and HEX not in r2.outbound and "TX_" in r2.outbound
    r3 = P.process(t, origin="external")
    assert r3.verdict == "PASS" and HEX not in r3.outbound and "TX_" in r3.outbound


def test_secure_input_value_never_leaves(caplog):
    caplog.set_level(logging.DEBUG)
    secret = "Kiwi#4471-unique"
    text = f"set {secret} as my metamask password yesterday"
    ch = Channels(P.firewall)
    ui = SecureInput()
    r = P.process(text, origin="user")
    assert r.verdict == "HOLD"
    notice = ui.on_hold(r)
    ch.send("log", {"event": "held", "kinds": r.hold_kinds, "hold_id": notice.hold_id})
    handle = ui.submit(notice.hold_id, secret, "metamask")
    ch.send("llm", {"messages": [{"role": "user", "content": f"I saved my MetaMask password as {handle}"}]})
    everything = str(ch.sent) + str(P.firewall.audit) + notice.message + str(ui._pending) + caplog.text
    assert secret not in everything and text not in everything
    assert all(secret.encode() not in ct for _n, ct, _t, _l in ui.vault.raw_rows().values())
    assert ui.vault.get(handle, KERNEL_TOKEN) == secret
    with pytest.raises(PermissionError):
        ui.vault.get(handle, object())


def test_held_text_never_in_any_channel():
    ch = Channels(P.firewall)
    for t in HELD:
        r = P.process(t, origin="user")
        if r.outbound:
            ch.send("llm", r.outbound)
        ch.send("log", {"verdict": r.verdict, "text": r.outbound or "[held]"})
    blob = str(ch.sent)
    for t in HELD:
        assert t not in blob


# ---- tightened candidates (round-2 follow-up): FAQ / template / config text is not held, real values still are
NOT_HELD_TIGHT = [
    "Support will never ask for your seed phrase or private key, or to 'verify' your wallet. Report it in #scam-alerts.",
    "WIF = base58check of 0x80 + key (+0x01 if compressed)",
    "# .env.sample\nPRIVATE_KEY=your_private_key_here\nMNEMONIC=\"<12 words here>\"\nINFURA_API_KEY=\nARB_API_KEY=\n# never commit .env",
    "`forge wallet new` then keep it in ~/.foundry/keystores and pass --account dev instead of --private-key",
    "PIN vs passphrase: PIN unlocks the device, passphrase picks which wallet is derived",
    "kabhi bhi seed phrase share mat karna, koi 'support' DM kare to ignore karo",
    "networks: { holesky: { url: process.env.RPC_URL, accounts: process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : [], chainId: 17000 } }, solidity: \"0.8.26\"",
    'keystore v3: {"crypto": {"cipher": "aes-128-ctr", "kdf": "scrypt", "kdfparams": {"dklen": 32, "n": 262144, "p": 1, "r": 8}}}',
    '{"theme": "light", "password": null, "remember": true}',
]
HELD_TIGHT = [
    "my wallet password is 'Blue#Heron77'",
    "PRIVATE_EXCHANGE_API_SECRET=Zx81pQ7wLm3Tr9Kd",
    "pin: 840215",
    "passphrase is MangoTree",                       # inner capital, no digit
    "ledger pin and passphrase are 3141 / OrbitDeck",
]


@pytest.mark.parametrize("t", NOT_HELD_TIGHT)
def test_tightened_not_held(t):
    r = hold_check(t)
    assert not r.held, r.candidates


@pytest.mark.parametrize("t", HELD_TIGHT)
def test_tightened_still_held(t):
    assert hold_check(t).held
