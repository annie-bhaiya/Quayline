"""Privacy sidecar: the L0-L6 pipeline as a local child process of the agent host (docs/PRIVACY_LAYER_INTEGRATION.md).

Started and owned by packages/agent-host (src/privacyBridge.ts):
    <repo>/.venv/bin/python -I <repo>/privacy_layer/sidecar.py [--ner auto|off] [--model PATH] [--threads N]
No port, no network: JSON lines on stdin / stdout, one request at a time, one reply per request, in order.

Python FINDS, the host SUBSTITUTES. `scan` reports a verdict and the character spans to mask: exactly the characters the pipeline
masks after L4 (what L5 would replace), grouped by finding (split_runs). The host's own PlaceholderMap makes and restores the
placeholders for the whole conversation; L5's placeholder text and its rehydrate are not used here.
Why not L5's own runs: L5 bridges the space between two findings and types the run by the strongest one, so "Carol Mendes 0x…"
becomes ONE address-typed run (and the model may label "Carol 0x…" as one span). Restored into a tool argument that would be
"Carol Mendes 0x…", not an address. split_runs gives each masked character to its strongest finding (L1 > L2 > L3, then the
longer one), so the name and the address become two placeholders; the set of masked characters is unchanged.

Protocol 1. Request {"id": <int|str>, "op": <op>, ...}; reply {"id": <same>, "ok": true, ...} or {"id": <same|null>, "ok": false,
"error": <CODE>}. Offsets are UTF-16 code units (JavaScript string indices), end exclusive.
    hello                                   -> protocol, layers, ner, ner_status, units, max_text, max_payload, max_vault
    vault  {entries: [[type, value], ...]}  -> count            replaces the vault (L1 / L6); types: VAULT_TYPES
    scan   {text, public?: [hex64, ...]}    -> verdict PASS|REVIEW|BLOCK, blocked_by L0|L6|ERROR|null, kinds, spans, ms
    egress {payload, public?: [hex64, ...]} -> allowed, kinds, ms      L6 (L0 + exact L1) on a final outbound payload
`public`: 64-hex values the host knows are public (approval ids, tx hashes from its own wallet tools). They are replaced by
64 zeros (same length, so offsets do not move) before the layers run; L0 and L2 treat 16+ leading zeros as an ABI number, so a
known approval id is neither held for review as a possible key nor masked. Spans inside them are dropped.

Never writes text it was given to stdout or stderr: replies carry only verdicts, kinds, types, offsets and timings; errors are
fixed codes; no tracebacks. Anything a library prints goes to stderr (fd 1 is moved there), never into the protocol.
Never downloads: the Hugging Face offline flags are forced and the model loads from the local directory only.
"""
from __future__ import annotations

import os
import sys

# Forced, not defaulted: the sidecar must never reach the network, whatever the parent's environment says.
_OFFLINE = {"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "HF_DATASETS_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1",
            "HF_HUB_DISABLE_PROGRESS_BARS": "1", "DO_NOT_TRACK": "1", "TOKENIZERS_PARALLELISM": "false",
            "TRANSFORMERS_VERBOSITY": "error", "TRANSFORMERS_NO_ADVISORY_WARNINGS": "1"}
os.environ.update(_OFFLINE)

import json  # noqa: E402
import re  # noqa: E402
import time  # noqa: E402
from pathlib import Path  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.append(str(ROOT))          # run as a script with -I: the repo root is not on sys.path otherwise (appended: never shadows)

PROTOCOL = 1
MAX_LINE = 2 * 1024 * 1024              # bytes per request line
MAX_TEXT = 32_768                       # UTF-16 units per scanned text (a user message is at most 16 KiB at the host's HTTP door)
MAX_PAYLOAD = 1_000_000                 # UTF-16 units per egress payload
MAX_VAULT = 5_000
MAX_VALUE = 512
MAX_PUBLIC = 1_000
VAULT_TYPES = frozenset({"person", "wallet_address", "ens_name", "email", "phone", "postal_address", "social_handle"})
_PRIO = {"L1": 0, "L2": 1, "L3": 2}     # the same priority pipeline._runs uses to type a run
_HEX64 = re.compile(r"(?<![0-9a-fA-F])(0x|0X)?([0-9a-fA-F]{64})(?![0-9a-fA-F])")
_PUBLIC_RE = re.compile(r"^(?:0x)?[0-9a-fA-F]{64}$")
_ADDR_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")
_SAFE_WORD = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
# The host's placeholders (packages/agent-host/src/privacy.ts TOKEN_RE): not leaks, removed before the egress check.
_HOST_TOKEN = re.compile(r"\[(?:NAME|ADDR|AMT|MEMO|TX|ENS|EMAIL|PHONE|PLACE|FIN|ID|KEY|HANDLE|URL|IP|DATE|NONCE|SECRET|PII)_[a-z0-9]{6}\]"
                         r"|\b(?:contact|perm):ph-[a-z0-9]{6}\b")


class ProtocolError(Exception):
    """A request the sidecar refuses; `code` is a fixed string, never request content."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def utf16_offsets(text: str) -> list[int]:
    """u16[i] = UTF-16 code units before code point i (len(text) + 1 entries). A lone surrogate counts 1, as in JavaScript."""
    out, n = [0], 0
    for ch in text:
        n += 2 if ord(ch) > 0xFFFF else 1
        out.append(n)
    return out


def utf16_len(text: str) -> int:
    return len(text) + sum(1 for ch in text if ord(ch) > 0xFFFF)


def neutralize(text: str, public: set[str]) -> tuple[str, list[tuple[int, int]]]:
    """Replace each known public 64-hex value by 64 zeros (offsets unchanged). Returns the text and the replaced ranges."""
    if not public:
        return text, []
    ranges: list[tuple[int, int]] = []

    def repl(m: re.Match) -> str:
        if m.group(2).lower() not in public:
            return m.group(0)
        ranges.append(m.span())
        return (m.group(1) or "") + "0" * 64

    return _HEX64.sub(repl, text), ranges


def split_runs(text: str, masked: set[int], spans) -> list[tuple[str, int, int, str]]:
    """The masked characters (pipeline Result.masked, after L4) as (type, start, end, layer) runs, in code points.
    Each masked character belongs to its strongest covering finding (L1 > L2 > L3, then the longer span, then the earlier one).
    A run is a stretch of characters of the same finding (a single whitespace inside one finding stays inside, as in L5), and
    directly touching pieces of the same type are joined ("0x" from L2 + the 40 hex an L1 partial match covered = one address)."""
    cand = sorted(((ty, s, e, layer) for ty, s, e, layer, _ident in spans if e > s),
                  key=lambda sp: (_PRIO.get(sp[3], 9), -(sp[2] - sp[1]), sp[1]))
    owner: dict[int, tuple] = {}
    for sp in cand:
        for i in range(max(0, sp[1]), min(len(text), sp[2])):
            if i in masked and i not in owner:
                owner[i] = sp
    runs: list[dict] = []
    for i in sorted(owner):
        sp = owner[i]
        if runs:
            r = runs[-1]
            within = r["last"] is sp and (i == r["end"] or (i == r["end"] + 1 and text[r["end"]].isspace()))
            if within or (i == r["end"] and sp[0] == r["type"]):
                r["end"], r["last"] = i + 1, sp
                if _PRIO.get(sp[3], 9) < _PRIO.get(r["layer"], 9):
                    r["layer"] = sp[3]
                continue
        runs.append({"start": i, "end": i + 1, "last": sp, "type": sp[0], "layer": sp[3]})
    return [(r["type"], r["start"], r["end"], r["layer"]) for r in runs]


def _word(x, fallback: str) -> str:
    return x if isinstance(x, str) and _SAFE_WORD.match(x) else fallback


class Sidecar:
    """The pipeline behind the protocol. `ner`: a loaded NER object or None; `ner_status`: loaded | off | missing | load_failed."""

    def __init__(self, ner=None, ner_status: str = "off"):
        from privacy_layer.l0_secret_guard import SecretGuard
        from privacy_layer.l1_vault import Vault
        from privacy_layer.l2_validators import Validators
        from privacy_layer.l4_allowlist import Allowlist
        import inspect
        from privacy_layer import pipeline as _pl
        from privacy_layer.pipeline import Pipeline

        self._Pipeline, self._Vault = Pipeline, Vault
        self.ner, self.ner_status = ner, ner_status
        self.layers = ("L0", "L1", "L2", "L3", "L4", "L6") if ner is not None else ("L0", "L1", "L2", "L4", "L6")
        # Later rounds of the layer (round 2+: HOLD and origins; round 3+: secret memory and a multi-turn window, per session).
        # The protocol's `layers` stay the L-numbered ones; the extras are reported as `features`.
        self.features: list[str] = []
        if "HOLD" in getattr(_pl, "LAYERS", ()):
            self.layers = ("L0", "HOLD") + self.layers[1:]
            self.features.append("HOLD")
        self._origin_arg = "origin" in inspect.signature(Pipeline.process).parameters
        self._sessions = hasattr(Pipeline, "new_session")
        if "memory" in inspect.signature(Pipeline.__init__).parameters:
            self.features += ["MEMORY", "WINDOW"]
        # built once, shared by every vault rebuild (stateless detectors)
        self.guard, self.validators, self.allow = SecretGuard(), Validators(), Allowlist()
        self._vault_key: tuple = ()
        self.pipeline = self._build([])

    def _build(self, entries: list[tuple[str, str]]):
        return self._Pipeline(layers=self.layers, vault=self._Vault(entries), ner=self.ner, guard=self.guard,
                              validators=self.validators, allow=self.allow)

    # ------------------------------------------------------------------ ops
    def hello(self, _req: dict) -> dict:
        return {"protocol": PROTOCOL, "layers": [x for x in self.layers if x.startswith("L")], "features": self.features, "ner": self.ner is not None, "ner_status": self.ner_status,
                "units": "utf16", "max_text": MAX_TEXT, "max_payload": MAX_PAYLOAD, "max_vault": MAX_VAULT}

    def vault(self, req: dict) -> dict:
        raw = req.get("entries")
        if not isinstance(raw, list) or len(raw) > MAX_VAULT:
            raise ProtocolError("E_ARGS")
        entries: list[tuple[str, str]] = []
        for x in raw:
            if not (isinstance(x, list) and len(x) == 2 and isinstance(x[0], str) and isinstance(x[1], str)):
                raise ProtocolError("E_ARGS")
            t, v = x[0], x[1].strip()
            if t not in VAULT_TYPES or not v or len(v) > MAX_VALUE or (t == "wallet_address" and not _ADDR_RE.match(v)):
                raise ProtocolError("E_ARGS")
            if (t, v) not in entries:
                entries.append((t, v))
        key = tuple(entries)
        if key != self._vault_key:
            self.pipeline = self._build(entries)
            self._vault_key = key
        return {"count": len(entries)}

    @staticmethod
    def _public(req: dict) -> set[str]:
        raw = req.get("public", [])
        if not isinstance(raw, list) or len(raw) > MAX_PUBLIC or not all(isinstance(p, str) and _PUBLIC_RE.match(p) for p in raw):
            raise ProtocolError("E_ARGS")
        return {p.lower().removeprefix("0x") for p in raw}

    def scan(self, req: dict) -> dict:
        text = req.get("text")
        if not isinstance(text, str):
            raise ProtocolError("E_ARGS")
        if utf16_len(text) > MAX_TEXT:
            raise ProtocolError("E_TOO_LONG")
        public = self._public(req)
        origin = req.get("origin", "user")
        if origin not in ("user", "user_file", "external"):
            raise ProtocolError("E_ARGS")
        neutral, pub = neutralize(text, public)
        t0 = time.perf_counter()
        try:
            r = self.pipeline.process(neutral, origin=origin) if self._origin_arg else self.pipeline.process(neutral)
        finally:
            self.pipeline.firewall.audit.clear()        # hash-only, but one entry per request would grow without bound
        ms = round((time.perf_counter() - t0) * 1000, 2)
        if r.verdict == "HOLD":
            # round 2+: held for the user (secret wording + a candidate value, or an unknown 64-hex). The host's REVIEW: nothing is sent.
            # the protocol's kind names stay stable: round 2 calls an unknown 64-hex value "hex64", the host knows it as "hex64_unknown"
            held = {"hex64_unknown" if k == "hex64" else _word(k, "secret") for k in (r.hold_kinds or r.l0_kinds)}
            return {"verdict": "REVIEW", "blocked_by": None, "kinds": sorted(held) or ["held"],
                    "spans": [], "ms": ms}
        if r.verdict == "BLOCK":
            if r.blocked_by == "L6":
                kinds = sorted({_word(t, "secret") for t, _h in r.l6_findings})
            elif r.blocked_by == "ERROR":
                kinds = ["error"]
            else:
                kinds = sorted({_word(k, "secret") for k in r.l0_kinds})
            # round 3: MEMORY (a secret seen earlier in this session) and WINDOW (assembled across turns) are secret findings, like L0
            bb = "L0" if r.blocked_by in ("HOLD", "MEMORY", "WINDOW") else r.blocked_by
            return {"verdict": "BLOCK", "blocked_by": bb if bb in ("L0", "L6", "ERROR") else "ERROR",
                    "kinds": kinds, "spans": [], "ms": ms}
        if r.verdict == "REVIEW":
            return {"verdict": "REVIEW", "blocked_by": None, "kinds": sorted({_word(k, "secret") for k in r.l0_kinds}), "spans": [], "ms": ms}
        u16 = utf16_offsets(text)
        spans = []
        for typ, s, e, layer in split_runs(text, r.masked, r.spans):
            if any(a <= s and e <= b for a, b in pub):
                continue
            spans.append({"type": _word(typ, "pii"), "start": u16[s], "end": u16[e], "layer": layer if layer in _PRIO else "L2"})
        kinds = sorted({sp["type"] for sp in spans})
        return {"verdict": "PASS", "blocked_by": None, "kinds": kinds, "spans": spans, "ms": ms}

    def egress(self, req: dict) -> dict:
        payload = req.get("payload")
        if payload is None:
            raise ProtocolError("E_ARGS")
        text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
        if utf16_len(text) > MAX_PAYLOAD:
            raise ProtocolError("E_TOO_LONG")
        neutral, _ = neutralize(text, self._public(req))
        neutral = _HOST_TOKEN.sub(" ", neutral)          # the host's placeholders are not leaks
        t0 = time.perf_counter()
        try:
            res = self.pipeline.firewall.check("llm", neutral)
        finally:
            self.pipeline.firewall.audit.clear()
        return {"allowed": bool(res.allowed), "kinds": sorted({_word(t, "secret") for t, _h in res.findings}),
                "ms": round((time.perf_counter() - t0) * 1000, 2)}

    def session(self, _req: dict) -> dict:
        """A new conversation: round 3's secret memory and turn window (and round 2's drip tracking) start empty."""
        if self._sessions:
            self.pipeline.new_session()
        return {"reset": self._sessions}

    OPS = ("hello", "vault", "scan", "egress", "session")

    def handle(self, req: dict) -> dict:
        op = req.get("op")
        if op not in self.OPS:
            raise ProtocolError("E_OP")
        return getattr(self, op)(req)


# ---------------------------------------------------------------------------------------------- loading
def model_files_present(onnx_path: Path) -> bool:
    d = onnx_path.parent.parent
    return onnx_path.is_file() and (d / "config.json").is_file() and ((d / "tokenizer.json").is_file() or (d / "tokenizer_config.json").is_file())


def load_ner(mode: str, onnx_path: Path, threads: int):
    """(ner, status). Never raises: a model that cannot be loaded means no L3, and hello says so."""
    if mode == "off":
        return None, "off"
    if not model_files_present(onnx_path):
        return None, "missing"
    try:
        from privacy_layer.l3_ner import NER
        ner = NER(onnx_path, threads=threads)
        ner.find("warm up the model once")
        return ner, "loaded"
    except Exception:                                   # noqa: BLE001  (fixed status, no detail: could echo a path)
        return None, "load_failed"


def build(argv: list[str]):
    """(sidecar, deps_error). deps_error is the missing module's name when a package is not installed."""
    import argparse
    p = argparse.ArgumentParser(add_help=False)
    p.add_argument("--ner", choices=("auto", "off"), default="auto")
    p.add_argument("--model", default=str(ROOT / "models/openai-privacy-filter/onnx/model_q4.onnx"))
    p.add_argument("--threads", type=int, default=4)
    try:
        a = p.parse_args(argv)
    except SystemExit:
        return None, "E_USAGE"
    try:
        ner, status = load_ner(a.ner, Path(a.model), max(1, min(16, a.threads)))
        return Sidecar(ner, status), None
    except ImportError as e:
        return None, _word((e.name or "unknown").split(".")[0].lower(), "unknown")


# ---------------------------------------------------------------------------------------------- loop
def _reply(out, rid, body: dict) -> None:
    out.write(json.dumps({"id": rid, **body}, ensure_ascii=True, separators=(",", ":")) + "\n")
    out.flush()


def serve(sidecar: Sidecar | None, deps_error: str | None, inp, out) -> None:
    """Read requests from `inp` (binary) until EOF; write one reply line per request to `out` (text)."""
    while True:
        line = inp.readline(MAX_LINE + 1)
        if not line:
            return
        if len(line) > MAX_LINE and not line.endswith(b"\n"):
            while True:                                 # drain the rest of an over-long line, then refuse it
                more = inp.readline(MAX_LINE)
                if not more or more.endswith(b"\n"):
                    break
            _reply(out, None, {"ok": False, "error": "E_TOO_LONG"})
            continue
        if not line.strip():
            continue
        try:
            req = json.loads(line.decode("utf-8"))
        except UnicodeDecodeError:
            _reply(out, None, {"ok": False, "error": "E_ENCODING"}); continue
        except ValueError:
            _reply(out, None, {"ok": False, "error": "E_JSON"}); continue
        rid = req.get("id") if isinstance(req, dict) else None
        if not isinstance(req, dict) or not ((isinstance(rid, int) and not isinstance(rid, bool) and 0 <= rid < 2 ** 53)
                                             or (isinstance(rid, str) and 0 < len(rid) <= 64 and rid.isprintable())):
            _reply(out, None, {"ok": False, "error": "E_REQUEST"}); continue
        if deps_error is not None:
            _reply(out, rid, {"ok": False, "error": "E_DEPS" if deps_error != "E_USAGE" else "E_USAGE",
                              **({"missing": deps_error} if deps_error != "E_USAGE" else {})})
            continue
        try:
            body = sidecar.handle(req)
            _reply(out, rid, {"ok": True, **body})
        except ProtocolError as e:
            _reply(out, rid, {"ok": False, "error": e.code})
        except Exception:                               # noqa: BLE001  (fixed code only: an exception message could quote the text)
            _reply(out, rid, {"ok": False, "error": "E_INTERNAL"})


def main(argv: list[str] | None = None) -> int:
    import logging
    import warnings
    warnings.simplefilter("ignore")
    logging.disable(logging.CRITICAL)
    proto = os.fdopen(os.dup(1), "w", encoding="ascii", newline="\n")
    os.dup2(2, 1)                                       # a library's print() lands on stderr, never in the protocol
    sys.stdout = sys.stderr
    sidecar, deps_error = build(sys.argv[1:] if argv is None else argv)
    try:
        serve(sidecar, deps_error, sys.stdin.buffer, proto)
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
