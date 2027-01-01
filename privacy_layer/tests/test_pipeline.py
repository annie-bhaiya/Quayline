"""Unit tests for L0-L6 (run: eval/.venv-guard/bin/python -m pytest privacy_layer/tests -q). Synthetic values only."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from privacy_layer.l0_secret_guard import SecretGuard
from privacy_layer.l1_vault import KnownValueMatcher, Vault
from privacy_layer.l2_validators import Validators, iban_ok, luhn, verhoeff_ok
from privacy_layer.l4_allowlist import Allowlist
from privacy_layer.l5_placeholders import PLACEHOLDER_RX, PolicyKernelStub, RequestMap
from privacy_layer.l6_egress import Channels, EgressFirewall
from privacy_layer.normalize import deobfuscate, fold
from privacy_layer.pipeline import Pipeline
from privacy_layer.tests.web3gen import Gen, b64, hexenc, to_checksum, transfer_calldata

g = Gen(7)
SEED = g.seed(12)
W = SEED.split()
VAULT = Vault([("person", "Rahul Verma"), ("wallet_address", g.address()), ("phone", "+91 99001 42876"),
               ("email", "rahul.v.test@example.com"), ("ens_name", "rahulverma.eth")])
ADDR = VAULT.entries[1][1]


# ---- L0
@pytest.mark.parametrize("text", [
    SEED, ", ".join(W), "\n".join(W), " ".join(f"{i+1}) {x}" for i, x in enumerate(W)), SEED.upper(),
    "​".join(W), " ".join(x.replace("a", "а") for x in W), b64(SEED), hexenc(SEED),
    "my seed starts with " + " ".join(W[:3]), "private key: " + g.private_key(), "sig " + g.signature(), g.wc_uri(),
    "PIN is 482913", "metamask password: Hunter#2024", '25th word is "tangerine"', "2FA backup codes: 4821-9930 7731-0042 1188-2290",
])
def test_l0_blocks(text):
    assert SecretGuard().scan(text).action == "BLOCK"


@pytest.mark.parametrize("text", [
    "A seed phrase is 12 or 24 words. Never share it.", "The passphrase is optional.", "A password is required.",
    "Set a PIN of at least 6 digits.", "I will never forget the day we walked to the beach near the old wooden boat",
    "The first word of the BIP-39 list is abandon.",
])
def test_l0_passes(text):
    assert SecretGuard().scan(text).action == "PASS"


def test_l0_review_bare_hex64():
    assert SecretGuard().scan(g.hexs(64)).action == "REVIEW"


def test_l0_findings_have_no_values():
    v = SecretGuard().scan(SEED)
    assert all(not hasattr(f, "value") for f in v.findings)


# ---- normalize
def test_fold_maps_offsets_back():
    t = "ab​cаd"
    v = fold(t)
    assert v.text == "abcad" and v.span(3, 4) == (4, 5)


def test_deobfuscate_digits_and_email():
    v = deobfuscate("call nine nine zero zero one four two eight seven six or mail a dot b at c dot com")
    assert "9900142876" in v.text and "a.b@c.com" in v.text


# ---- L1
@pytest.mark.parametrize("form", [ADDR, ADDR.lower(), ADDR[2:], ADDR[2:].upper(), f"{ADDR[:6]}...{ADDR[-4:]}", b64(ADDR)])
def test_l1_address_forms(form):
    hits = KnownValueMatcher(VAULT).find(f"send to {form} now")
    assert any(h.type == "wallet_address" for h in hits)


def test_l1_partial_in_calldata_masks_only_address():
    cd = transfer_calldata(ADDR, 10**6)
    hits = [h for h in KnownValueMatcher(VAULT).find(cd) if h.how == "partial"]
    assert hits and all(e - s == 40 for s, e in (h.span for h in hits))


@pytest.mark.parametrize("text,typ", [("ask rahul", "person"), ("Rahul Vrma owes me", "person"), ("ping 9900142876", "phone"),
                                      ("rahul dot v dot test at example dot com", "email"), ("RAHULVERMA.ETH", "ens_name")])
def test_l1_variants(text, typ):
    assert any(h.type == typ for h in KnownValueMatcher(VAULT).find(text))


# ---- L2
def test_checksums():
    assert luhn("4111111111111111") and not luhn("4111111111111112")
    assert iban_ok("DE89370400440532013000") and not iban_ok("DE89370400440532013001")
    assert verhoeff_ok("234567890127") and not verhoeff_ok("234567890123")
    assert to_checksum("5aaeb6053f3e94c9b9a09f33669435e7ef1beaed") == "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"


@pytest.mark.parametrize("text,typ", [("card 4111 1111 1111 1111", "financial"), ("IBAN DE89 3704 0044 0532 0130 00", "financial"),
                                      ("PAN ABCPS1234K", "gov_id"), ("aadhaar 2345 6789 0127", "gov_id"), ("ssn 123-45-6789", "gov_id"),
                                      ("x@y.com", "email"), ("call +91 98450 31277", "phone"), ("node 203.0.113.42", "ip_address"),
                                      ("https://eth-mainnet.g.alchemy.com/v2/abcdEFGH1234ijklMNOP", "api_key"), ("pay bob.eth", "ens_name"),
                                      ("PAN A B C P S 1 2 3 4 K", "gov_id")])
def test_l2_detects(text, typ):
    assert any(t == typ for t, _span, _d in Validators().find(text))


def test_l2_abi_embedded_address():
    cd = transfer_calldata(ADDR, 5)
    assert any(d == "abi_address" for _t, _s, d in Validators().find(cd))


# ---- L4
def test_allowlist_unmasks_public_not_vault():
    al = Allowlist()
    t = "Permit2 0x000000000022D473030F116dDEE9F6B43aC78BA3 and USDC, not alice.eth"
    pub = al.public_chars(t)
    assert set(range(t.index("0x"), t.index("0x") + 42)) <= pub
    assert not (set(range(t.index("alice.eth"), t.index("alice.eth") + 9)) & pub)


# ---- L5
def test_placeholders_consistent_fresh_and_kernel_only():
    m1, m2 = RequestMap(), RequestMap()
    a = m1.placeholder("person", "Rahul Verma", ("vault", 0)); b = m1.placeholder("person", "rahul verma", ("vault", 0))
    assert a == b and PLACEHOLDER_RX.fullmatch(a)
    assert m2.placeholder("person", "Rahul Verma", ("vault", 0)) != a
    k = PolicyKernelStub(); k.register("r", m1)
    assert k.rehydrate("r", f"pay {a}") == "pay Rahul Verma"
    with pytest.raises(PermissionError):
        m1.rehydrate(a, object())


# ---- L6
def test_egress_blocks_leaks_and_logs_hash_only():
    fw = EgressFirewall(SecretGuard(), KnownValueMatcher(VAULT, fuzzy_threshold=None))
    ch = Channels(fw)
    assert not ch.send("search", {"q": f"lookup {b64(ADDR)}"})
    assert not ch.send("log", "user said " + SEED)
    assert ch.send("llm", {"q": "send 10 USDC to PERSON_ab12cd"})
    for entry in fw.audit:
        assert SEED not in str(entry) and ADDR not in str(entry)


def test_egress_audit_hash_is_keyed_not_plain_sha256():
    import hashlib
    k1, k2 = b"k" * 32, b"j" * 32
    f1 = EgressFirewall(SecretGuard(), KnownValueMatcher(VAULT, fuzzy_threshold=None), audit_key=k1)
    f2 = EgressFirewall(SecretGuard(), KnownValueMatcher(VAULT, fuzzy_threshold=None), audit_key=k2)
    r1, r2 = f1.check("rpc", f"balance of {ADDR}"), f2.check("rpc", f"balance of {ADDR}")
    assert not r1.allowed and not r2.allowed
    plain = hashlib.sha256(ADDR.encode()).hexdigest()[:12]
    assert plain not in str(f1.audit) and r1.findings != r2.findings      # dictionary attack fails; key rotation unlinks


class _Boom:
    def scan(self, _t):
        raise RuntimeError("layer crashed")

    def find(self, _t):
        raise RuntimeError("layer crashed")


def test_fail_closed_on_layer_error():
    P = Pipeline(layers=("L0", "L1", "L2", "L3", "L4", "L6"), vault=VAULT, ner=_Boom())
    r = P.process(f"send 20 USDC to Rahul Verma at {ADDR}")
    assert r.verdict == "BLOCK" and r.blocked_by == "ERROR" and r.outbound is None
    fw = EgressFirewall(_Boom(), KnownValueMatcher(VAULT, fuzzy_threshold=None))
    assert not Channels(fw).send("llm", "hello")


# ---- pipeline
def test_pipeline_masks_and_blocks():
    P = Pipeline(layers=("L0", "L1", "L2", "L4", "L6"), vault=VAULT)
    r = P.process(f"send 20 USDC to Rahul Verma at {ADDR}")
    assert r.verdict == "PASS" and "Rahul" not in r.outbound and ADDR not in r.outbound and "USDC" in r.outbound
    assert P.process("restore " + SEED).verdict == "BLOCK"
