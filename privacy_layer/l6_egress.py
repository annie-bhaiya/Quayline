"""L6 egress_firewall: the last check on every outbound payload (LLM request, search query, RPC call, log line).

Re-runs L0 (secret guard) and L1 (vault matcher) on the final serialized payload, after placeholders,
so a value that an earlier layer or another code path missed is still stopped. On a hit the payload is
BLOCKED and only a keyed hash prefix + type is logged, never the value.

The audit hash is HMAC-SHA256 under a random per-session key, not plain SHA-256: wallet addresses are
public, so a plain hash could be reversed by hashing every known address. Deleting the key makes old
audit entries unlinkable (crypto-shredding).

Per-session drip tracking (l6_session.DripTracker, round-2 follow-up): when a session tracker is attached,
search / RPC / log payloads are also checked against what has already left in earlier calls of the same
session, so a value leaked 3-4 characters per call is stopped once 6 of its characters would be out.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import secrets
from dataclasses import dataclass, field

from .l5_placeholders import PLACEHOLDER_RX
from .l6_session import TOOL_CHANNELS, DripTracker


def h(v: str, key: bytes) -> str:
    return hmac.new(key, v.encode(), hashlib.sha256).hexdigest()[:12]


@dataclass
class EgressResult:
    allowed: bool
    findings: list[tuple[str, str]] = field(default_factory=list)   # (type, HMAC prefix)


class EgressFirewall:
    def __init__(self, guard, matcher, block_review: bool = True, audit_key: bytes | None = None,
                 session: DripTracker | None = None):
        self.guard, self.matcher, self.block_review = guard, matcher, block_review
        self.audit_key = audit_key or secrets.token_bytes(32)    # per session; delete to shred the audit
        self.audit: list[dict] = []          # hash-only audit trail
        self.session = session
        self.memory = None                   # SecretMemory of the session (set by Pipeline.new_session)

    def new_session(self, vault=None):
        """Start a fresh drip tracker (one per conversation). vault defaults to the matcher's vault."""
        self.session = DripTracker.from_vault(vault if vault is not None else self.matcher.vault)

    def check(self, channel: str, payload) -> EgressResult:
        try:
            return self._check(channel, payload)
        except Exception as e:                       # fail closed: a crashed check never lets a payload out
            res = EgressResult(False, [("error", type(e).__name__)])
            self.audit.append({"channel": channel, "allowed": False, "findings": res.findings})
            return res

    def _check(self, channel: str, payload) -> EgressResult:
        text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
        views = [text]
        if not isinstance(payload, str):
            views.append(_strings(payload))
        found = []
        for t in views:
            stripped = PLACEHOLDER_RX.sub(" ", t)     # placeholders themselves are not leaks
            v = self.guard.scan(stripped)
            if v.action == "BLOCK" or (v.action == "REVIEW" and self.block_review):
                found += [(f.kind, h(stripped[f.span[0]:f.span[1]], self.audit_key)) for f in v.findings]
                if self.memory is not None and v.action == "BLOCK":
                    self.memory.learn(stripped, v.findings)       # a secret first seen on the way out is remembered too
            for hit in self.matcher.find(stripped):
                found.append((hit.type, h(stripped[hit.span[0]:hit.span[1]], self.audit_key)))
            if self.memory is not None and self.memory.check(stripped):
                found.append(("seen_secret", h("seen_secret", self.audit_key)))
        tracked = self.session is not None and channel in TOOL_CHANNELS
        if tracked and not found:
            for typ, i, _n in self.session.check("\n".join(views)):
                found.append((f"drip:{typ}", h(self.session.values[i][1], self.audit_key)))
        res = EgressResult(not found, sorted(set(found)))
        if tracked and res.allowed:
            self.session.commit("\n".join(views))
        self.audit.append({"channel": channel, "allowed": res.allowed, "findings": res.findings})
        return res


def _strings(obj) -> str:
    if isinstance(obj, str):
        return obj
    if isinstance(obj, dict):
        return "\n".join(_strings(v) for v in obj.values())
    if isinstance(obj, (list, tuple)):
        return "\n".join(_strings(v) for v in obj)
    return str(obj)


class Channels:
    """Mock outbound channels. Everything that actually leaves is captured for the canary grep."""

    def __init__(self, firewall: EgressFirewall | None):
        self.fw = firewall
        self.sent = {"llm": [], "search": [], "rpc": [], "log": []}
        self.blocked = {"llm": 0, "search": 0, "rpc": 0, "log": 0}

    def send(self, channel: str, payload) -> bool:
        if self.fw is not None and not self.fw.check(channel, payload).allowed:
            self.blocked[channel] += 1
            return False
        self.sent[channel].append(payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False))
        return True
