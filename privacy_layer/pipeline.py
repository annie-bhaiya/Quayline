"""Compose L0-L6. Every layer can be switched off for the ablation; each layer is timed.

process(text) -> Result:
  verdict   BLOCK (L0, L6, or ERROR) | HOLD (user-originated: secret wording + candidate value, or an
            unknown 64-hex value) | PASS        [REVIEW only when the HOLD layer is off: round-1 behaviour]
  origin    "user" | "user_file" (typed / uploaded by the user) | "external" (tool results, web, RPC, ...).
            HOLD applies to user origins only; external unknown 64-hex is masked as a tx hash.
            fail closed: an exception in any layer gives BLOCK with blocked_by="ERROR" and no outbound text
  spans     [(type, start, end, layer, ident)] after L4 un-masking (L0/L1 spans protected)
  masked    set of masked char offsets
  outbound  placeholder text that would be sent (None when blocked)
"""
from __future__ import annotations

import json
import time
from dataclasses import dataclass, field

from .l0_secret_guard import SecretGuard
from .l1_vault import KnownValueMatcher, Vault
from .l2_validators import Validators
from .l4_allowlist import Allowlist
from .l5_placeholders import RequestMap
from .l6_egress import EgressFirewall
from .hold import hold_check, _triggers as _hold_triggers
from .provenance import USER_ORIGINS, Provenance
from .secret_memory import SecretMemory
from . import seed_guard as SG

import re

LAYERS = ("L0", "HOLD", "L1", "L2", "L3", "L4", "L6")
ORIGINS = {"user", "user_file", "external"}
# a turn that stops right after naming a secret: "my password is", "the PIN:", "passphrase ="
_ENDS_OPEN = re.compile(r"(?:\b(?:is|was|are|=)|[:=\-])\s*\Z", re.I)
_HEXRUN = re.compile(r"0x[0-9a-fA-F]{8,}|(?<![0-9a-zA-Z])[0-9a-fA-F]{32,}(?![0-9a-zA-Z])")


@dataclass
class Result:
    verdict: str = "PASS"
    blocked_by: str | None = None
    spans: list = field(default_factory=list)
    masked: set = field(default_factory=set)
    outbound: str | None = None
    rmap: RequestMap | None = None
    ms: dict = field(default_factory=dict)
    l0_kinds: list = field(default_factory=list)
    l6_findings: list = field(default_factory=list)
    hold_kinds: list = field(default_factory=list)
    findings: list = field(default_factory=list, repr=False)     # L0 findings of a stopped text (spans; never serialised)


@dataclass
class ToolResult:
    payload: object = None          # masked JSON / text, None when blocked
    blocked: bool = False
    blocked_by: str | None = None
    json_ok: bool = True


class Pipeline:
    def __init__(self, layers=LAYERS, vault: Vault | None = None, ner=None, guard: SecretGuard | None = None,
                 matcher: KnownValueMatcher | None = None, validators: Validators | None = None, allow: Allowlist | None = None,
                 l6_guard: SecretGuard | None = None, memory: bool = True, window_turns: int = 3):
        self.layers = set(layers)
        self.vault = vault if vault is not None else Vault([])
        self.guard = guard or SecretGuard()
        self.matcher = matcher or KnownValueMatcher(self.vault)
        self.validators = validators or Validators()
        self.allow = allow or Allowlist()
        self.ner = ner
        if "L3" in self.layers and self.ner is None:
            from .l3_ner import NER
            self.ner = NER()
        # L6 re-runs L0 + L1 on the outbound payload (fuzzy names off: exact / variant / partial only).
        self.firewall = EgressFirewall(l6_guard or self.guard, KnownValueMatcher(self.vault, fuzzy_threshold=None), block_review=False)
        self.firewall.new_session(self.vault)          # per-session drip tracking on search / rpc / log
        self._use_memory, self._window_turns = memory, window_turns
        self.new_session()

    def new_session(self):
        """Call at the start of each conversation: resets L6's cumulative drip tracking, the secret memory
        (fingerprints of everything stopped so far) and the multi-turn window."""
        self.firewall.new_session(self.vault)
        self.memory = SecretMemory() if self._use_memory else None
        self.firewall.memory = self.memory
        self._recent: list[str] = []                   # last user texts of this session (in memory only), for the window
        self._hanging: str | None = None               # last user turn that named a secret but carried no value

    def process(self, text: str, rmap: RequestMap | None = None, origin: str = "user",
                confirmed_tx_hash: bool = False, prov: Provenance | None = None) -> Result:
        try:
            if origin not in ORIGINS:
                raise ValueError("unknown origin")
            r = self._process(text, rmap, origin, confirmed_tx_hash)
            r = self._session_checks(text, origin, r, confirmed_tx_hash)
            if prov is not None and r.outbound:
                prov.observe(r.outbound, r.rmap, origin)
            return r
        except Exception as e:                       # fail closed: never send text a layer could not check
            return Result(verdict="BLOCK", blocked_by="ERROR", l0_kinds=[f"error:{type(e).__name__}"])

    # ---- session state: secret memory + multi-turn window (every other layer sees one text at a time)
    def _session_checks(self, text: str, origin: str, r: Result, confirmed_tx_hash: bool = False) -> Result:
        mem = self.memory
        user = origin in USER_ORIGINS
        if r.verdict in ("BLOCK", "HOLD") and r.blocked_by != "ERROR":
            # remember what was stopped; an unknown 64-hex alone is not remembered (it may be a public tx hash the user confirms)
            if mem is not None and r.blocked_by in ("L0", "HOLD") and r.hold_kinds != ["hex64"]:
                if r.verdict == "BLOCK":
                    mem.learn(text, r.findings)        # the characters L0 marked
                else:                                  # HOLD has no spans: the value-like tokens right after each secret word
                    mem.learn(text, (), self._hold_regions(text), self._known_chars(text))
            if user and self._window_turns:
                self._push(text)                       # the rest of a split secret is judged together with this turn
            return r
        if mem is not None and mem.check(text):
            return Result(verdict="BLOCK", blocked_by="MEMORY", l0_kinds=["seen_secret"])
        if not user or not self._window_turns:
            return r
        if self._recent and "L0" in self.layers and text.strip() and text.strip() not in "\n".join(self._recent):   # a repeat adds nothing
            asm = _assembled(self._recent, text)
            if asm:
                # pieces sent in separate turns add up to exactly a key or a valid seed, whatever words sit between them
                if mem is not None:
                    mem.learn_value(asm)
                self._push(text)
                return Result(verdict="BLOCK", blocked_by="WINDOW", l0_kinds=["assembled_secret"])
            # a secret split over several turns: scan the recent turns with this one; stop only if this turn ADDS a finding
            before = self.guard.scan("\n".join(self._recent))
            v = self.guard.scan("\n".join(self._recent + [text]))
            sig = lambda x: sorted((f.kind for f in x.findings if f.kind != "hex64_unknown"))
            hx = lambda x: sum(1 for f in x.findings if f.kind == "hex64_unknown")
            own = sum(1 for f in r.findings if f.kind == "hex64_unknown")      # this turn's own 64-hex values were judged already
            if (v.action == "BLOCK" and sig(v) != sig(before)) or ("HOLD" in self.layers and not confirmed_tx_hash and hx(v) > hx(before) + own):
                if mem is not None:
                    mem.learn("\n".join(self._recent + [text]), v.findings, hex64=True)
                self._push(text)
                kinds = sorted({f.kind for f in v.findings})
                if v.action == "BLOCK":
                    return Result(verdict="BLOCK", blocked_by="WINDOW", l0_kinds=kinds)
                return Result(verdict="HOLD", blocked_by="WINDOW", l0_kinds=kinds, hold_kinds=["hex64"])
        if "HOLD" in self.layers:
            if self._hanging is not None and len(text.split()) <= 8:
                # "my wallet password is" <enter> "<the value>": the previous turn named a secret and carried no value
                h = hold_check(self._hanging + " " + text)
                if h.held:
                    if mem is not None:
                        mem.learn_value(text)
                    self._hanging = None
                    self._push(text)
                    return Result(verdict="HOLD", blocked_by="WINDOW", hold_kinds=h.triggers)
            h0 = hold_check(text)
            self._hanging = text[-400:] if (h0.triggers and not h0.held and _ENDS_OPEN.search(text)) else None
        self._push(text)
        return r

    def _hold_regions(self, text: str):
        """Where a held value can sit: from each secret word to the end of the next line."""
        out = []
        for _k, _s, e in _hold_triggers(text):
            nl = text.find("\n", e)
            nl2 = text.find("\n", nl + 1) if nl >= 0 else -1
            out.append((e, min(e + 200, nl2 if nl2 >= 0 else len(text))))
        return out

    def _known_chars(self, text: str) -> set:
        """Characters that are known NOT to be a secret: vault values, structured identifiers, allowlisted public values."""
        known = set()
        if "L1" in self.layers:
            for h in self.matcher.find(text):
                known.update(range(*h.span))
        if "L2" in self.layers:
            for _t, (s, e), _d in self.validators.find(text):
                known.update(range(s, e))
        if "L4" in self.layers:
            known |= self.allow.public_chars(text)
        return known

    def _push(self, text: str) -> None:
        self._recent = (self._recent + [text[-2000:]])[-self._window_turns:]

    def _process(self, text: str, rmap, origin: str, confirmed_tx_hash: bool) -> Result:
        r = Result()
        t0 = time.perf_counter()
        spans = []
        user = origin in USER_ORIGINS
        if "L0" in self.layers:
            v = self.guard.scan(text)
            r.ms["L0"] = (time.perf_counter() - t0) * 1000
            r.l0_kinds = sorted({f.kind for f in v.findings})
            r.findings = list(v.findings)
            if v.action == "BLOCK":
                r.verdict, r.blocked_by = "BLOCK", "L0"
                return r
            if v.action == "REVIEW":
                if "HOLD" not in self.layers:
                    r.verdict = "REVIEW"        # round-1 behaviour: masks still computed for scoring
                elif user and not confirmed_tx_hash:
                    r.verdict, r.blocked_by, r.hold_kinds = "HOLD", "L0", ["hex64"]
                    return r
                else:                           # external, or user confirmed it is a public tx hash: mask as TX
                    # not protected (layer "L2"), so L4 can still un-mask public 64-hex values (event topics)
                    spans += [("tx_hash", f.span[0], f.span[1], "L2", None) for f in v.findings if f.kind == "hex64_unknown"]
        if "HOLD" in self.layers and user:
            t = time.perf_counter()
            h = hold_check(text)
            r.ms["HOLD"] = (time.perf_counter() - t) * 1000
            if h.held:
                r.verdict, r.blocked_by, r.hold_kinds = "HOLD", "HOLD", h.triggers
                return r
        if "L1" in self.layers:
            t = time.perf_counter()
            # full matches share the vault entry's placeholder; partial ones (first name, fuzzy) get their own,
            # so two different people never collapse into one placeholder (rehydration safety)
            spans += [(hh.type, hh.span[0], hh.span[1], "L1", ("vault", hh.vid) if hh.full else None) for hh in self.matcher.find(text)]
            r.ms["L1"] = (time.perf_counter() - t) * 1000
        if "L2" in self.layers:
            t = time.perf_counter()
            spans += [(ty, s, e, "L2", None) for ty, (s, e), _d in self.validators.find(text)]
            r.ms["L2"] = (time.perf_counter() - t) * 1000
        if "L3" in self.layers:
            t = time.perf_counter()
            hexruns = [m.span() for m in _HEXRUN.finditer(text)]
            spans += [(ty, s, e, "L3", None) for ty, (s, e) in self.ner.find(text)
                      if not any(a <= s and e <= b for a, b in hexruns)]
            r.ms["L3"] = (time.perf_counter() - t) * 1000
        spans = [x for x in spans if x[2] > x[1]]
        masked = set()
        protected = set()
        for ty, s, e, layer, _ in spans:
            rng = {i for i in range(s, e) if not text[i].isspace()}
            masked |= rng
            if layer in ("L0", "L1"):
                protected |= rng
        if "L4" in self.layers:
            t = time.perf_counter()
            public = self.allow.public_chars(text) - protected
            masked -= public
            r.ms["L4"] = (time.perf_counter() - t) * 1000
        r.masked, r.spans = masked, spans
        # L5: placeholders over maximal masked runs (whitespace inside a run stays inside it)
        t = time.perf_counter()
        r.rmap = rmap or RequestMap()
        r.outbound = r.rmap.apply(text, _runs(text, masked, spans))
        r.ms["L5"] = (time.perf_counter() - t) * 1000
        if "L6" in self.layers:
            t = time.perf_counter()
            res = self.firewall.check("llm", {"messages": [{"role": "user", "content": r.outbound}]})
            r.ms["L6"] = (time.perf_counter() - t) * 1000
            if not res.allowed:
                r.verdict, r.blocked_by, r.l6_findings = "BLOCK", "L6", res.findings
                r.outbound = None
        r.ms["total"] = (time.perf_counter() - t0) * 1000
        return r


    def process_tool_result(self, obj, rmap: RequestMap | None = None, prov: Provenance | None = None) -> ToolResult:
        """External content (RPC JSON, ENS, explorer, web page, invoice, error text) before it reaches the LLM.
        A real seed / key anywhere -> the whole result is withheld. Otherwise every string leaf is masked
        (origin=external: no wording HOLD) and the JSON structure is kept, so it still parses."""
        try:
            rmap = rmap or RequestMap()
            ser = obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False)
            if "L0" in self.layers:
                v0 = self.guard.scan(ser)
                if v0.action == "BLOCK":
                    if self.memory is not None:
                        self.memory.learn(ser, v0.findings)
                    return ToolResult(None, True, "L0")
            if self.memory is not None and self.memory.check(ser):
                return ToolResult(None, True, "MEMORY")
            blocked = []

            def walk(x):
                if isinstance(x, str):
                    r = self.process(x, rmap, origin="external", prov=prov)
                    if r.verdict == "BLOCK":
                        blocked.append(r.blocked_by)
                        return None
                    return r.outbound
                if isinstance(x, dict):
                    return {k: walk(v) for k, v in x.items()}
                if isinstance(x, list):
                    return [walk(v) for v in x]
                return x
            out = walk(obj)
            if blocked:
                return ToolResult(None, True, blocked[0])
            ok = True
            if not isinstance(out, str):
                try:
                    json.loads(json.dumps(out))
                except (TypeError, ValueError):
                    ok = False
            return ToolResult(out, False, None, ok)
        except Exception:                            # fail closed
            return ToolResult(None, True, "ERROR")


_PRIO = {"L0": -1, "L1": 0, "L2": 1, "L3": 2}


_HEXPIECE = re.compile(r"(?<![0-9a-zA-Z])(?:0x)?([0-9a-fA-F]{8,})(?![0-9a-zA-Z])")


def _assembled(recent: list, text: str):
    """The secret, if the hex runs (or seed-word runs) of this turn and of the turns before it add up to exactly one:
    64 hex (a key), or 12 / 15 / 18 / 21 / 24 seed words with a valid checksum. Else None."""
    piece = lambda h: 8 <= len(h) < 64 and len(h) != 40          # a whole 64-hex was judged on its own; 40 hex is an address
    cur = [m.group(1) for m in _HEXPIECE.finditer(text) if piece(m.group(1))]
    if cur and sum(map(len, cur)) < 64:
        prev = [m.group(1) for t in recent for m in _HEXPIECE.finditer(t) if piece(m.group(1))]
        acc = "".join(cur)
        for p in reversed(prev):
            acc = p + acc
            if len(acc) == 64:
                return acc
            if len(acc) > 64:
                break
    words = [r["words"] for r in SG.find_seed_runs(text) if len(r["words"]) >= 2]
    if words:
        acc = [w for r in words for w in r]
        prev = [r["words"] for t in recent for r in SG.find_seed_runs(t) if len(r["words"]) >= 2]
        for p in reversed(prev):
            acc = p + acc
            if len(acc) in (12, 15, 18, 21, 24) and SG._any_valid_checksum(acc):
                return " ".join(acc)
            if len(acc) > 24:
                break
    return None


def _runs(text, masked, spans):
    """Group masked chars into runs (bridging single whitespace); type/ident from the highest-priority span."""
    if not masked:
        return []
    idx = sorted(masked)
    runs, s, prev = [], idx[0], idx[0]
    for i in idx[1:]:
        if i == prev + 1 or (i == prev + 2 and text[prev + 1].isspace()):
            prev = i; continue
        runs.append((s, prev + 1)); s = prev = i
    runs.append((s, prev + 1))
    out = []
    for s, e in runs:
        best = None
        for ty, ss, ee, layer, ident in spans:
            if ss < e and ee > s:
                key = (_PRIO.get(layer, 9), -(min(e, ee) - max(s, ss)))
                if best is None or key < best[0]:
                    best = (key, ty, ident)
        ty, ident = (best[1], best[2]) if best else ("person", None)
        if ident is not None:
            # the vault placeholder only if the vault value IS this run (>= 90% of it); a longer value that merely
            # contains a vault value (UPI id containing the name) gets its own placeholder, so they never collapse
            cov = max((min(e, ee) - max(s, ss) for _t, ss, ee, layer, i2 in spans if i2 == ident and ss < e and ee > s), default=0)
            if cov < 0.9 * (e - s):
                ident = None
        out.append((ty, s, e, ident))
    return out
