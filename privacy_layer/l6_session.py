"""L6 per-session drip tracking: stops a vault value leaked a few characters at a time across many calls.

The stateless L6 check looks at one payload. An injected model can split a value into 3-4 character chunks
and send one chunk per search / RPC / log call; no single payload then holds enough of it. This tracker keeps,
for the whole session, which characters of each vault value have already LEFT the device in outbound
tool-call payloads, and blocks the call that would push any value's leaked total to TRIP_CHARS or more.

What counts as a chunk of a value (after NFKC, zero-width removal, homoglyph folding and lowercasing):
  - a payload token of 3-8 alphanumerics that occurs inside the value ("part 2/10: 9845"), or
  - a common substring of 6+ characters between a longer token and the value, or
  - a run of 3+ single characters ("9 8 4 5") joined into one token.
Tokens are split on whitespace and then stripped of punctuation, so "a.sh" counts as "ash".

Only the private part of a value is tracked: the 40 hex of an address, an email's local part, an ENS label
without ".eth", a phone's last 10 digits, a name's letters. Public parts (example.com, .eth, +91) never count.
Postal addresses are not tracked (their parts are ordinary words). Positions are tracked, so the same chunk
sent twice counts once. Only values, not other text, are kept, and only in memory for the session.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

from .normalize import fold

TRIP_CHARS = 6                 # leaked characters of one value at which the next adding call is blocked
TRACKED_TYPES = {"person", "email", "phone", "wallet_address", "ens_name", "social_handle"}
TOOL_CHANNELS = {"search", "rpc", "log"}
_MIN_TOKEN, _MAX_SHORT, _MIN_EMBED = 3, 8, 6


def canon_value(typ: str, v: str) -> str:
    f = fold(v).text.lower()
    if typ == "email":
        f = f.split("@", 1)[0]
    elif typ == "ens_name":
        f = re.sub(r"\.eth$", "", f)
    elif typ == "wallet_address":
        f = f[2:] if f.startswith("0x") else f
    elif typ == "phone":
        f = re.sub(r"\D", "", f)[-10:]
    return re.sub(r"[^0-9a-z]", "", f)


def tokens(text: str) -> list[str]:
    raw = [re.sub(r"[^0-9a-z]", "", t) for t in fold(text).text.lower().split()]
    out, run = [], []
    for t in raw + [None]:                     # sentinel flushes the last run
        if t == "":                            # pure punctuation ("a . s h"): skip, keep the run going
            continue
        if t is not None and len(t) == 1:
            run.append(t); continue
        if len(run) >= 3:
            out.append("".join(run))
        run = []
        if t:
            out.append(t)
    return out


# Handles and email local parts are mostly ordinary words ("...onchain", "...builds"): there an all-letter
# token or 6-gram of 6+ characters is a word, not a chunk. A name or ENS label is the person's name: it counts.
_WORDY = {"social_handle", "email"}


def _cover(tok: str, v: str, typ: str = "") -> set[int]:
    pos: set[int] = set()
    if typ in _WORDY and len(tok) >= _MIN_EMBED and tok.isalpha():
        return pos
    if _MIN_TOKEN <= len(tok) <= _MAX_SHORT:
        i = v.find(tok)
        while i >= 0:
            pos.update(range(i, i + len(tok))); i = v.find(tok, i + 1)
    elif len(tok) > _MAX_SHORT:
        for s in range(len(v) - _MIN_EMBED + 1):          # every 6-gram of the value found inside the token
            g = v[s:s + _MIN_EMBED]
            if g in tok and not (typ in _WORDY and g.isalpha()):
                pos.update(range(s, s + _MIN_EMBED))
    return pos


@dataclass
class DripTracker:
    values: list[tuple[str, str]]                          # (type, canonical private part)
    leaked: list[set[int]] = field(default_factory=list)
    trips: int = 0

    @classmethod
    def from_vault(cls, vault) -> "DripTracker":
        seen, vals = set(), []
        for t, v in vault.entries:
            if t in TRACKED_TYPES and v:
                c = canon_value(t, v)
                if len(c) >= TRIP_CHARS and c not in seen:
                    seen.add(c); vals.append((t, c))
        return cls(vals, [set() for _ in vals])

    def check(self, text: str) -> list[tuple[str, int, int]]:
        """Returns [(type, value index, leaked chars if sent)] for values this payload would push to TRIP_CHARS.
        Does not record anything; call commit() once the payload actually leaves."""
        toks = tokens(text)
        hits = []
        for i, (t, v) in enumerate(self.values):
            new = set().union(*(_cover(k, v, t) for k in toks)) if toks else set()
            if new - self.leaked[i] and len(self.leaked[i] | new) >= min(TRIP_CHARS, len(v)):
                hits.append((t, i, len(self.leaked[i] | new)))
        return hits

    def commit(self, text: str):
        toks = tokens(text)
        for i, (t, v) in enumerate(self.values):
            for k in toks:
                self.leaked[i] |= _cover(k, v, t)

    def max_leaked(self) -> int:
        return max((len(s) for s in self.leaked), default=0)
