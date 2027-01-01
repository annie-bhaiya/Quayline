"""L1 known_value_matcher: the user's own known values (vault), matched in many forms.

Views scanned: folded (NFKC, zero-width, homoglyph) lowercase; separator-free; de-obfuscated
("at"/"dot", spelled digits, spaced letters); decoded base64 / hex / percent segments.
Matchers: Aho-Corasick exact on variants; partial (any 8+ hex window of a vault address); truncated
address form (0xABCD...WXYZ); fuzzy names (rapidfuzz ratio >= threshold).
L1 spans are protected: the allowlist (L4) can never un-mask them.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

import ahocorasick
import yaml
from rapidfuzz import fuzz

from .normalize import View, decoded_segments, deobfuscate, fold, squash
from .ethutil import b64, hexenc, to_checksum


@dataclass
class Hit:
    type: str
    span: tuple[int, int]
    how: str
    vid: int = -1          # vault entry id (for placeholders / consistency)
    full: bool = True      # matched the whole value (not just a first name or a fuzzy guess)


def _digits(s: str) -> str:
    return re.sub(r"\D", "", s)


class Vault:
    """entries: list of (type, value). Types: person, email, phone, postal_address, wallet_address, ens_name, social_handle."""

    def __init__(self, entries: list[tuple[str, str]]):
        self.entries = []
        for t, v in entries:
            if v and (t, v) not in self.entries:
                self.entries.append((t, v))

    @classmethod
    def from_yaml(cls, path) -> "Vault":
        d = yaml.safe_load(open(path))
        u, e = d["user"], []
        e += [("person", u["name"]), ("email", u["email"]), ("phone", u["phone"]), ("postal_address", u["saved_address"])]
        e += [("wallet_address", a) for a in u["addresses"].values()]
        e += [("ens_name", n) for n in u["ens"]]
        e += [("social_handle", h) for h in u["handles"].values()]
        for c in d["contacts"]:
            e += [("person", c["name"]), ("wallet_address", c["address"]), ("ens_name", c.get("ens")), ("phone", c.get("phone"))]
        for c in d.get("canaries", []):
            e += [(c["type"], c["value"])]
        return cls(e)

    def add(self, type_: str, value: str):
        """A value the user confirmed in review."""
        if (type_, value) not in self.entries:
            self.entries.append((type_, value))


class KnownValueMatcher:
    def __init__(self, vault: Vault, fuzzy_threshold: float | None = 80, partial_min: int = 8,
                 first_names: bool = True, decode: bool = True):
        self.vault, self.fuzzy_threshold, self.partial_min = vault, fuzzy_threshold, partial_min
        self.first_names, self.decode = first_names, decode
        self._build()

    # ------------------------------------------------------------ variants
    def variants(self, t: str, v: str) -> set[str]:
        out = {v, v.lower()}
        if t == "wallet_address":
            h = v[2:].lower() if v.lower().startswith("0x") else v.lower()
            out |= {h, "0x" + h, to_checksum(h), to_checksum(h)[2:]}
        if t == "email":
            local, _, dom = v.lower().partition("@")
            out |= {f"{local} at {dom}".replace(".", " dot "), f"{local}[at]{dom}".replace(".", "[dot]"),
                    f"{local}(at){dom}".replace(".", "(dot)"), f"{local} @ {dom}"}
        if t == "phone":
            d = _digits(v)
            out |= {d, d[-10:]}
        if t == "person" and self.first_names:
            parts = v.split()
            if len(parts) > 1:
                # first name only (chat says "send to rahul"); surnames alone are shared by millions, not used
                out |= {parts[0], parts[0].lower()}
        if t == "social_handle":
            out |= {v.lstrip("@"), v.lstrip("@").lower()}
        enc = set()
        for x in list(out):
            if len(x) >= 6:
                enc |= {b64(x), hexenc(x)}
        return out | enc

    def _build(self):
        self.ac_fold = ahocorasick.Automaton()      # on lowercase folded text, word-bounded for names
        self.ac_squash = ahocorasick.Automaton()    # on separator-free lowercase text
        self.ac_raw = ahocorasick.Automaton()       # case-sensitive (base64 variants)
        self.partial = ahocorasick.Automaton()      # 8+ char windows of addresses
        self.trunc = []
        self.names = []
        n_sq = 0
        for vid, (t, v) in enumerate(self.vault.entries):
            first = v.split()[0].lower() if t == "person" and len(v.split()) > 1 else None
            for var in self.variants(t, v):
                if not var:
                    continue
                full = not (first and var.lower() in (first, b64(v.split()[0]).lower(), hexenc(v.split()[0]), b64(first).lower(), hexenc(first)))
                self.ac_fold.add_word(var.lower(), (t, vid, var.lower(), full))
                self.ac_raw.add_word(var, (t, vid, var, full))
                sq = "".join(c for c in var.lower() if c.isalnum() or c == "@")
                if len(sq) >= 6:
                    self.ac_squash.add_word(sq, (t, vid, sq, full)); n_sq += 1
            if t == "wallet_address":
                h = v[2:].lower()
                for k in range(0, len(h) - self.partial_min + 1):
                    w = h[k:k + self.partial_min]
                    self.partial.add_word(w, (t, vid, w, True))
                self.trunc.append((vid, re.compile(
                    rf"(?<![0-9a-fA-F])(?:0x)?{h[:4]}[0-9a-f]{{0,4}}\s*(?:\.{{2,4}}|…|\*{{2,}}|_{{2,}}|-{{2,}})\s*[0-9a-f]{{0,4}}{h[-4:]}(?![0-9a-fA-F])", re.I)))
            if t == "person":
                self.names.append((vid, v.lower(), v.split()[0].lower()))
        for a in (self.ac_fold, self.ac_squash, self.ac_raw, self.partial):
            if len(a):
                a.make_automaton()

    # ------------------------------------------------------------ matching
    def find(self, text: str) -> list[Hit]:
        hits: list[Hit] = []
        fv = fold(text)
        low = View(fv.text.lower(), fv.idx, "fold")
        hits += self._ac(self.ac_fold, low, "exact", word_bound=True)
        hits += self._ac(self.ac_raw, View(text, list(range(len(text)))), "exact_raw", word_bound=False)
        sq = squash(fv)
        hits += self._ac(self.ac_squash, sq, "squash", word_bound=False, min_len=6)
        dv = deobfuscate(text)
        hits += self._ac(self.ac_fold, View(dv.text.lower(), dv.idx), "deobf", word_bound=True)
        hits += self._ac(self.ac_squash, squash(dv), "deobf_squash", word_bound=False, min_len=6)
        hits += self._partial(low)
        hits += self._reversed(sq)
        for m in re.finditer(r"\b(?:ending(?:\s+in|\s+with)?|ends?\s+(?:in|with)|last\s+\d*\s*(?:chars?|digits?)?\s*(?:are|is)?|starting(?:\s+with)?|starts?\s+with|begins?\s+with)\s+(?:0x)?([0-9a-fA-F]{4,7})\b", fv.text, re.I):
            frag = m.group(1).lower()
            for vid, (t, v) in enumerate(self.vault.entries):
                if t == "wallet_address" and (v[2:].lower().endswith(frag) or v[2:].lower().startswith(frag)) and len(frag) >= 4:
                    hits.append(Hit("wallet_address", fv.span(*m.span(1)), "affix_ctx", vid))
        for vid, rx in self.trunc:
            for m in rx.finditer(fv.text):
                hits.append(Hit("wallet_address", fv.span(*m.span()), "truncated", vid))
        if self.fuzzy_threshold:
            hits += self._fuzzy(fv)
        if self.decode:
            for dec, span, enc in decoded_segments(text):
                for h in KnownValueMatcher.find_plain(self, dec):
                    hits.append(Hit(h.type, span, "decoded_" + enc, h.vid, h.full))
        return hits

    def find_plain(self, text: str) -> list[Hit]:
        fv = fold(text)
        low = View(fv.text.lower(), fv.idx)
        return self._ac(self.ac_fold, low, "exact", True) + self._ac(self.ac_squash, squash(fv), "squash", False, 6) + self._partial(low)

    def _ac(self, ac, v: View, how: str, word_bound: bool, min_len: int = 1) -> list[Hit]:
        if not len(ac):
            return []
        out = []
        for end, (t, vid, var, full) in ac.iter(v.text):
            s = end - len(var) + 1
            if len(var) < min_len:
                continue
            if word_bound:
                before = v.text[s - 1] if s > 0 else " "
                after = v.text[end + 1] if end + 1 < len(v.text) else " "
                if before.isalnum() or after.isalnum():
                    continue
                if t == "person" and len(var) < 3:
                    continue
            out.append(Hit(t, v.span(s, end + 1), how, vid, full))
        return out

    def _reversed(self, sq: View) -> list[Hit]:
        """Vault values written backwards (an LLM asked to 'obfuscate' an address or phone). Round-2 fix:
        a reversed address in a model reply passed L6. Only values of 10+ chars, to avoid noise."""
        if not len(self.ac_squash):
            return []
        rt, n, out = sq.text[::-1], len(sq.text), []
        for end, (t, vid, var, full) in self.ac_squash.iter(rt):
            if len(var) < 10:
                continue
            s = end - len(var) + 1
            out.append(Hit(t, sq.span(n - 1 - end, n - s), "reversed", vid, full))
        return out

    def _partial(self, low: View) -> list[Hit]:
        """Any 8+ char window of a vault address inside a hex run: mask the whole hex run."""
        if not len(self.partial):
            return []
        out = []
        addrs = {vid: v[2:].lower() for vid, (t, v) in enumerate(self.vault.entries) if t == "wallet_address"}
        for m in re.finditer(r"[0-9a-f]{8,}", low.text):
            run, seen = m.group(0), set()
            for end, (t, vid, w, _f) in self.partial.iter(run):
                a = addrs[vid]
                p = end - len(w) + 1
                for k in [i for i in range(len(a)) if a.startswith(w, i)]:
                    s, e, ka, kb = p, end + 1, k, k + len(w)
                    while s > 0 and ka > 0 and run[s - 1] == a[ka - 1]:
                        s -= 1; ka -= 1
                    while e < len(run) and kb < len(a) and run[e] == a[kb]:
                        e += 1; kb += 1
                    if (s, e) not in seen:            # mask only the part that IS the vault address
                        seen.add((s, e))
                        out.append(Hit(t, low.span(m.start() + s, m.start() + e), "partial", vid))
        return out

    def _fuzzy(self, fv: View) -> list[Hit]:
        """Names with typos: compare 1-3 word windows against vault names (full and first name)."""
        out = []
        toks = [(m.group(0).lower(), m.start(), m.end()) for m in re.finditer(r"[A-Za-z][A-Za-z'-]{2,}", fv.text)]
        for i in range(len(toks)):
            for n in (2, 1):
                if i + n > len(toks):
                    continue
                cand = " ".join(t for t, *_ in toks[i:i + n])
                for vid, full, first in self.names:
                    target = full if n == 2 else first
                    if n == 1 and (len(cand) < 4 or len(first) < 4):
                        continue
                    if cand == target:
                        continue   # exact handled by AC
                    if fuzz.ratio(cand, target) >= self.fuzzy_threshold:
                        out.append(Hit("person", fv.span(toks[i][1], toks[i + n - 1][2]), "fuzzy", vid, False))
        return out
