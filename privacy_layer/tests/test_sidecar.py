"""Sidecar protocol tests (privacy_layer/sidecar.py; the agent host's child process). Synthetic values only.
Run: .venv/bin/python -m pytest privacy_layer/tests -q
The real-model test runs only when models/openai-privacy-filter is present; everything else needs no model."""
import json
import os
import socket
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from privacy_layer import sidecar as SC  # noqa: E402
from privacy_layer.pipeline import Pipeline  # noqa: E402
from privacy_layer.tests.web3gen import Gen  # noqa: E402

g = Gen(11)
SEED = g.seed(12)
ADDR = g.address()
ID = "0x" + "a1" * 32
TX = "0x" + "c3" * 32
SCRIPT = ROOT / "privacy_layer" / "sidecar.py"
MODEL = ROOT / "models/openai-privacy-filter/onnx/model_q4.onnx"


def js_slice(text: str, start: int, end: int) -> str:
    """What JavaScript's text.slice(start, end) gives for UTF-16 offsets."""
    b = text.encode("utf-16-le")
    return b[2 * start:2 * end].decode("utf-16-le")


@pytest.fixture(scope="module")
def sc():
    return SC.Sidecar(ner=None, ner_status="off")


def call(sc, **req):
    return sc.handle(req)


# ---------------------------------------------------------------- ops, in process
def test_hello(sc):
    h = call(sc, op="hello")
    assert h["protocol"] == 1 and h["units"] == "utf16" and h["ner"] is False and h["ner_status"] == "off"
    assert h["layers"] == ["L0", "L1", "L2", "L4", "L6"]


def test_scan_pass_spans_are_utf16_and_exact(sc):
    call(sc, op="vault", entries=[["person", "Bob Smith"]])
    for prefix in ("", "😀", "𝔘𝔫𝔦 🧑‍🤝‍🧑 ", "é́ "):
        text = f"{prefix}send 5 USDC to Bob, mail carol.x@example.com or call +91 98450 31277 at {ADDR}"
        r = call(sc, op="scan", text=text)
        assert r["verdict"] == "PASS" and r["blocked_by"] is None
        got = {(s["type"], js_slice(text, s["start"], s["end"])) for s in r["spans"]}
        assert {("person", "Bob"), ("email", "carol.x@example.com"), ("phone", "+91 98450 31277"), ("wallet_address", ADDR)} <= got, (prefix, got)
        assert all(s["layer"] in ("L1", "L2", "L3") for s in r["spans"])
        assert r["kinds"] == sorted({s["type"] for s in r["spans"]})


def test_spans_cover_exactly_the_pipelines_masked_characters(sc):
    P = Pipeline(layers=("L0", "L1", "L2", "L4", "L6"), vault=sc.pipeline.vault)
    texts = [f"send 20 USDC to Bob Smith at {ADDR} and cc rahul@example.org", "IBAN DE89 3704 0044 0532 0130 00, PAN ABCPS1234K",
             f"pay bob.eth 0.1 ETH; old one was {ADDR[:6]}...{ADDR[-4:]}", "nothing personal here, just 40 USDC on Base"]
    for t in texts:
        r = P.process(t)
        spans = SC.split_runs(t, r.masked, r.spans)
        covered = {i for _ty, s, e, _l in spans for i in range(s, e) if not t[i].isspace()}
        assert covered == r.masked, t


def test_split_runs_keeps_a_name_and_an_address_apart():
    t = f"send 5 USDC to Carol Mendes {ADDR}"
    a, n = t.index(ADDR), t.index("Carol")
    # L3 found the name, L2 the address, and L3 also labelled "Mendes 0x…" as one span (as the real model does)
    spans = [("wallet_address", a, a + 42, "L2", None), ("person", n, n + 12, "L3", None), ("api_key", n + 6, a + 42, "L3", None)]
    masked = {i for _t, s, e, _l, _ in spans for i in range(s, e) if not t[i].isspace()}
    runs = SC.split_runs(t, masked, spans)
    # the address is one run of its own (it restores to exactly the address); the rest stays masked, by the strongest finding
    assert [(ty, t[s:e]) for ty, s, e, _ in runs] == [("person", "Carol"), ("api_key", "Mendes"), ("wallet_address", ADDR)]
    assert {i for _ty, s, e, _ in runs for i in range(s, e) if not t[i].isspace()} == masked
    # L5's own grouping would have made ONE run of all of it, typed as the address
    from privacy_layer.pipeline import _runs
    assert [(ty, t[s:e]) for ty, s, e, _ in _runs(t, masked, spans)] == [("wallet_address", f"Carol Mendes {ADDR}")]
    # "0x" from L2 + the 40 hex an L1 partial match covered: one address, not two pieces
    t2 = f"to {ADDR} now"
    b = t2.index(ADDR)
    runs2 = SC.split_runs(t2, set(range(b, b + 42)), [("wallet_address", b, b + 42, "L2", None), ("wallet_address", b + 2, b + 42, "L1", ("vault", 0))])
    assert [(ty, t2[s:e], layer) for ty, s, e, layer in runs2] == [("wallet_address", ADDR, "L1")]


def test_scan_block_and_review_name_kinds_only(sc):
    for text, kind in [("restore " + SEED, "seed_phrase"), ("PIN is 482913", "hw_pin"), ("my metamask password: Hunter#2024", "wallet_password")]:
        r = call(sc, op="scan", text=text)
        assert (r["verdict"], r["blocked_by"], r["spans"]) == ("BLOCK", "L0", []) and kind in r["kinds"], text
        assert text not in json.dumps(r)
    r = call(sc, op="scan", text="status " + ID)
    assert (r["verdict"], r["kinds"], r["spans"]) == ("REVIEW", ["hex64_unknown"], [])


def test_public_hex_normal_use_passes_unmasked(sc):
    """The host's known approval ids and tx hashes: neither held for review nor masked (the host masks tx hashes itself)."""
    for text in (f"status {ID}", f"status {ID.upper().replace('0X', '0x')}", f"is {TX} mined?", f"approve key {ID[2:]} please", f"status {ID} and {TX}"):
        r = call(sc, op="scan", text=text, public=[ID, TX])
        assert (r["verdict"], r["spans"]) == ("PASS", []), (text, r)
    # only the listed values are public: another 64-hex value is still held, and a real key with context still blocks
    assert call(sc, op="scan", text=f"status {TX}", public=[ID])["verdict"] == "REVIEW"
    assert call(sc, op="scan", text=f"private key: {g.private_key()}", public=[ID])["verdict"] == "BLOCK"


def test_vault_validation_and_rebuild(sc):
    assert call(sc, op="vault", entries=[["person", "Alice"], ["wallet_address", ADDR], ["person", "Alice"]])["count"] == 2
    assert any(s["type"] == "wallet_address" and s["layer"] == "L1" for s in call(sc, op="scan", text=f"send to {ADDR[2:].lower()} now")["spans"])
    for bad in ([["password", "x"]], [["wallet_address", "0x1234"]], [["person", ""]], [["person"]], "x", [["person", "a" * 513]]):
        with pytest.raises(SC.ProtocolError) as e:
            call(sc, op="vault", entries=bad)
        assert e.value.code == "E_ARGS"
    assert call(sc, op="vault", entries=[])["count"] == 0


def test_bad_args(sc):
    for req in ({"op": "scan"}, {"op": "scan", "text": 5}, {"op": "scan", "text": "x", "public": ["0x12"]}, {"op": "egress"}):
        with pytest.raises(SC.ProtocolError):
            sc.handle(req)
    with pytest.raises(SC.ProtocolError) as e:
        sc.handle({"op": "scan", "text": "a" * (SC.MAX_TEXT + 1)})
    assert e.value.code == "E_TOO_LONG"
    with pytest.raises(SC.ProtocolError) as e:
        sc.handle({"op": "nope"})
    assert e.value.code == "E_OP"


def test_egress_ignores_host_placeholders_and_finds_vault_values(sc):
    call(sc, op="vault", entries=[["person", "Bob Smith"], ["wallet_address", ADDR]])
    ok = call(sc, op="egress", payload='[{"role":"user","content":"send [AMT_ab12cd] USDC to [NAME_x7k2m9] at [ADDR_0a1b2c] contact:ph-zz9z9z"}]')
    assert ok["allowed"] is True and ok["kinds"] == []
    assert call(sc, op="egress", payload="[NAME_ab12cd] and bob")["kinds"] == ["person"]
    assert call(sc, op="egress", payload={"m": "calldata 0xa9059cbb" + "0" * 24 + ADDR[2:].lower()})["kinds"] == ["wallet_address"]
    assert call(sc, op="egress", payload="log " + SEED)["allowed"] is False
    assert call(sc, op="egress", payload=f"status {ID}", public=[ID])["allowed"] is True
    assert sc.pipeline.firewall.audit == []                                 # the hash-only audit does not grow per request


class _FakeNER:
    """Stands in for L3 (deterministic): every capitalised word after "to " is a person."""

    def find(self, text):
        import re
        return [("person", m.span(1)) for m in re.finditer(r"\bto ([A-Z][a-z]+)", text)]


def test_fake_ner_path_reports_l3_spans():
    s = SC.Sidecar(ner=_FakeNER(), ner_status="loaded")
    h = s.handle({"op": "hello"})
    assert h["ner"] is True and "L3" in h["layers"]
    text = "🙂 send 5 USDC to Carol"
    r = s.handle({"op": "scan", "text": text})
    assert [(x["type"], js_slice(text, x["start"], x["end"]), x["layer"]) for x in r["spans"]] == [("person", "Carol", "L3")]


def test_load_ner_states(tmp_path):
    assert SC.load_ner("off", MODEL, 1) == (None, "off")
    assert SC.load_ner("auto", tmp_path / "onnx/model_q4.onnx", 1) == (None, "missing")
    (tmp_path / "onnx").mkdir()
    (tmp_path / "onnx/model_q4.onnx").write_bytes(b"not a model")
    (tmp_path / "config.json").write_text('{"id2label": {"0": "O"}}')
    (tmp_path / "tokenizer.json").write_text("{}")
    assert SC.load_ner("auto", tmp_path / "onnx/model_q4.onnx", 1) == (None, "load_failed")


# ---------------------------------------------------------------- as a process (what the host runs)
def run(lines, args=(), python=sys.executable, pre=""):
    data = b"".join((l if isinstance(l, bytes) else (json.dumps(l) if not isinstance(l, str) else l).encode()) + b"\n" for l in lines)
    cmd = [python, "-I", str(SCRIPT), "--ner", "off", *args] if not pre else [python, "-I", "-c", pre]
    p = subprocess.run(cmd, input=data, capture_output=True, timeout=120, cwd=ROOT, env={"PATH": os.environ.get("PATH", "")})
    return [json.loads(x) for x in p.stdout.decode().splitlines()], p.stderr, p.returncode


CANARY_NAME, CANARY_MAIL = "Zyxwvut Qwertyson", "zyx.canary.4417@example.net"


def test_process_protocol_no_text_on_stdout_or_stderr():
    texts = [f"send 5 USDC to {CANARY_NAME}, mail {CANARY_MAIL}", "restore " + SEED, "status " + ID, "😀 " + CANARY_MAIL]
    reqs = [{"id": 1, "op": "hello"}, {"id": 2, "op": "vault", "entries": [["person", CANARY_NAME]]}]
    reqs += [{"id": 10 + i, "op": "scan", "text": t} for i, t in enumerate(texts)]
    reqs += [{"id": 20, "op": "egress", "payload": f"leak {CANARY_NAME} {CANARY_MAIL}"}, {"id": "s-1", "op": "scan", "text": CANARY_MAIL, "public": [ID]}]
    out, err, code = run(reqs)
    assert code == 0 and err == b""
    assert [o["id"] for o in out] == [1, 2, 10, 11, 12, 13, 20, "s-1"] and all(o["ok"] for o in out)
    raw = json.dumps(out)
    for secret in (CANARY_NAME, CANARY_MAIL, SEED, *SEED.split()[:3], "Zyxwvut", "zyx.canary"):
        assert secret not in raw
    assert [o.get("verdict") for o in out[2:6]] == ["PASS", "BLOCK", "REVIEW", "PASS"]
    assert out[6]["allowed"] is False


def test_process_malformed_input_gets_fixed_codes_and_keeps_serving():
    lines = [b"not json", b"\xff\xfe{", b"[1,2]", b'{"op":"hello"}', b'{"id":true,"op":"hello"}', b'{"id":-1,"op":"hello"}',
             b'{"id":3,"op":"nope"}', b'{"id":4,"op":"scan","text":["x"]}', b"{" + b"x" * (SC.MAX_LINE + 10), b"", b'{"id":5,"op":"hello"}']
    out, err, code = run(lines)
    assert code == 0 and err == b""
    assert [(o["id"], o["ok"], o.get("error")) for o in out] == [
        (None, False, "E_JSON"), (None, False, "E_ENCODING"), (None, False, "E_REQUEST"), (None, False, "E_REQUEST"),
        (None, False, "E_REQUEST"), (None, False, "E_REQUEST"), (3, False, "E_OP"), (4, False, "E_ARGS"), (None, False, "E_TOO_LONG"),
        (5, True, None)]


def test_process_missing_package_answers_e_deps():
    pre = (f"import sys; sys.modules['ahocorasick'] = None; sys.path.append({str(ROOT)!r}); sys.argv = ['sidecar', '--ner', 'off'];"
           " from privacy_layer import sidecar; sys.exit(sidecar.main())")
    out, err, code = run([{"id": 1, "op": "hello"}, {"id": 2, "op": "scan", "text": "x"}], pre=pre)
    assert code == 0 and err == b""
    assert out == [{"id": 1, "ok": False, "error": "E_DEPS", "missing": "ahocorasick"}, {"id": 2, "ok": False, "error": "E_DEPS", "missing": "ahocorasick"}]


@pytest.mark.skipif(not SC.model_files_present(MODEL), reason="model not downloaded (scripts/privacy-setup.sh --model)")
def test_real_model_offline_no_network(monkeypatch):
    """The real L3 loads from the local directory with every socket connection refused, and finds a stranger's name."""
    attempts = []

    def refuse(*a, **k):
        attempts.append(a[1] if len(a) > 1 else a)
        raise OSError("network disabled in this test")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    monkeypatch.setattr(socket, "create_connection", refuse)
    ner, status = SC.load_ner("auto", MODEL, 2)
    assert status == "loaded" and attempts == []
    s = SC.Sidecar(ner=ner, ner_status=status)
    text = f"😀 send 5 USDC to Carol Mendes {ADDR}"
    r = s.handle({"op": "scan", "text": text})
    got = [(x["type"], js_slice(text, x["start"], x["end"])) for x in r["spans"]]
    assert ("person", "Carol Mendes") in got and ("wallet_address", ADDR) in got
    assert attempts == []


def test_rounds_2_3_features_window_and_session(sc):
    """Round 2+ (HOLD) and round 3 (secret memory, multi-turn window): reported as features, the L-layers unchanged. A seed split
    across two turns: each half is blocked on its own by L0 (the seed model reads 6 random wordlist words as seed material; before
    it, the first half passed and only the window caught the second). `session` starts a new conversation."""
    h = call(sc, op="hello")
    assert all(x.startswith("L") for x in h["layers"]) and {"HOLD", "MEMORY", "WINDOW"} <= set(h["features"])
    words = SEED.split()
    first, second = "first half: " + " ".join(words[:6]), "second half: " + " ".join(words[6:])
    assert call(sc, op="session")["reset"] is True
    for half in (first, second):
        r = call(sc, op="scan", text=half)
        assert (r["verdict"], r["blocked_by"]) == ("BLOCK", "L0") and half.split(": ", 1)[1] not in json.dumps(r)
    assert call(sc, op="session")["reset"] is True
