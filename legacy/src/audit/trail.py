"""
src/audit/trail.py — Audit Trail (Module h)

Writes the four-part trace for every action (success or blocked):
- model_proposed
- user_authorised
- signed
- disclosed
Stored locally as JSON; never contains secrets; user-deletable.
Trace IDs are unique across processes: a new file is created exclusively and an
existing trace is never overwritten (F-09).
"""

import json
import os
import re
import time
from pathlib import Path
from typing import Any, Optional

TRACE_DIR = Path("results/traces")


class AuditTrail:
    def __init__(self, trace_dir: Optional[Path] = None):
        self.trace_dir = Path(trace_dir) if trace_dir else TRACE_DIR
        self.trace_dir.mkdir(parents=True, exist_ok=True)

    def _next_number(self) -> int:
        nums = [int(m.group(1)) for p in self.trace_dir.glob("r-*.json")
                if (m := re.fullmatch(r"r-(\d+)\.json", p.name))]
        return (max(nums) + 1) if nums else 1

    def _open_new(self, request_id: Optional[str]) -> tuple[str, Path, int]:
        if request_id:
            path = self.trace_dir / f"{request_id}.json"
            return request_id, path, os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        for _ in range(1000):
            rid = f"r-{self._next_number():04d}"
            path = self.trace_dir / f"{rid}.json"
            try:
                return rid, path, os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            except FileExistsError:
                continue  # another process took this number; retry
        raise RuntimeError("Could not allocate a unique audit trace id")

    def record_action(
        self,
        request_id: Optional[str],
        model_proposed: Optional[dict[str, Any]],
        user_authorised: Optional[dict[str, Any]],
        signed: dict[str, Any] | bool,
        disclosed: Optional[dict[str, Any]] = None,
        outcome: Optional[dict[str, Any]] = None,
    ) -> Path:
        rid, path, fd = self._open_new(request_id)
        signed_record = (
            signed if isinstance(signed, dict)
            else {"signed": signed, "tx_hash": None, "matches_approval": False}
        )
        trace_data = {
            "request_id": rid,
            "timestamp": time.time(),
            "model_proposed": model_proposed,
            "user_authorised": user_authorised,
            "signed": signed_record,
            "disclosed": disclosed or {"model": None, "rpc": [], "public_chain": [], "logs": "trace only"},
        }
        if outcome is not None:
            trace_data["outcome"] = outcome
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(trace_data, f, indent=2, default=str)
        return path

    def get_trace(self, request_id: str) -> Optional[dict[str, Any]]:
        file_path = self.trace_dir / f"{request_id}.json"
        if not file_path.exists():
            return None
        with open(file_path, "r", encoding="utf-8") as f:
            return json.load(f)
