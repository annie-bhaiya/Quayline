"""
src/policy/ledger.py — Persistent Spend Ledger

Records every signed spend/approval so rolling limits (daily cap, standing-permission
budgets) survive process restarts. Previously the history lived in memory, so running
the CLI once per payment reset the daily cap every time (F-07).

Storage: one JSON file, written atomically. Entries: {ts, asset, amount, to, kind}.
"""

import json
import os
import tempfile
import time
from decimal import Decimal
from pathlib import Path
from typing import Any, Optional


class SpendLedger:
    def __init__(self, path: Optional[Path | str] = None):
        # path=None -> in-memory only (unit tests that want isolation).
        self.path = Path(path) if path else None
        self._entries: list[dict[str, Any]] = []
        if self.path and self.path.exists():
            try:
                self._entries = json.loads(self.path.read_text(encoding="utf-8")) or []
            except Exception as e:
                # Fail closed: a corrupt ledger must not silently reset limits.
                raise RuntimeError(f"Spend ledger {self.path} is unreadable ({e}); refusing to continue.") from e

    def _save(self) -> None:
        if not self.path:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent), prefix=".ledger-")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(self._entries, f, indent=2)
        os.replace(tmp, self.path)

    def record(self, asset: str, amount: Decimal | str, to: Optional[str] = None,
               kind: str = "spend", ts: Optional[float] = None, tx_hash: Optional[str] = None,
               chain_id: Optional[int] = None) -> None:
        entry = {
            "ts": ts if ts is not None else time.time(),
            "asset": asset.upper(),
            "amount": str(Decimal(str(amount))),
            "to": (to or "").lower() or None,
            "kind": kind,
        }
        if tx_hash:
            entry["tx_hash"] = tx_hash
        if chain_id is not None:
            entry["chain_id"] = chain_id
        self._entries.append(entry)
        self._save()

    def total_since(self, asset: str, since_ts: float, to: Optional[str] = None) -> Decimal:
        total = Decimal("0")
        for e in self._entries:
            if e["asset"] != asset.upper() or e["ts"] < since_ts:
                continue
            if to is not None and (e.get("to") or "") != to.lower():
                continue
            total += Decimal(e["amount"])
        return total

    def entries(self) -> list[dict[str, Any]]:
        return list(self._entries)
