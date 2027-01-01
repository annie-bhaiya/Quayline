"""Provenance tags (round 2): where did each value the planner can refer to come from?

  VAULT        the user's own known value (address book, own addresses)       placeholder is vault-backed
  USER_TYPED   first seen in user-originated content (typed text, user files)
  UNTRUSTED    first seen in external content (tool results, web, RPC, ENS) or introduced by the model

Precedence: VAULT > USER_TYPED > UNTRUSTED (a value the user typed stays USER_TYPED even if a tool echoes it).
The quayline only TAGS; what the kernel does with an UNTRUSTED recipient is the kernel team's policy.
Tool results can never write the vault: nothing in this module or the pipeline mutates Vault.entries.
"""
from __future__ import annotations

from .l5_placeholders import PLACEHOLDER_RX

RANK = {"UNTRUSTED": 0, "USER_TYPED": 1, "VAULT": 2}
USER_ORIGINS = {"user", "user_file"}


class Provenance:
    def __init__(self):
        self.tags: dict[str, str] = {}

    def observe(self, outbound: str, rmap, origin: str) -> None:
        base = "USER_TYPED" if origin in USER_ORIGINS else "UNTRUSTED"
        for p in set(PLACEHOLDER_RX.findall(outbound or "")):
            tag = "VAULT" if rmap.is_vault_backed(p) else base
            cur = self.tags.get(p)
            if cur is None or RANK[tag] > RANK[cur]:
                self.tags[p] = tag

    def tag_of(self, value: str, vault=None) -> str:
        """Tag for a field the planner put in an intent: a placeholder, or a raw value it introduced."""
        if PLACEHOLDER_RX.fullmatch(value or ""):
            return self.tags.get(value, "UNTRUSTED")          # an invented placeholder is untrusted
        if vault is not None and any(value.lower() == v.lower() for _t, v in vault.entries):
            return "VAULT"
        return "UNTRUSTED"                                      # raw value introduced by the model
