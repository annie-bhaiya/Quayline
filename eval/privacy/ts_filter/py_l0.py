#!/usr/bin/env python3
"""Adds the Python L0 verdict (privacy_layer/l0_secret_guard.py) to every case exported by export_cases.py, for compare.ts.

  .venv/bin/python -I eval/privacy/ts_filter/export_cases.py | .venv/bin/python -I eval/privacy/ts_filter/py_l0.py > /tmp/l0.json

Reads the exported JSON on stdin and writes it back with "py": true when L0 blocks the case: any single turn, or all turns joined
(the network gate's view, as in run.ts). Prints ids and verdicts only, never a value.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from privacy_layer.l0_secret_guard import SecretGuard  # noqa: E402

guard = SecretGuard()
sets = json.load(sys.stdin)
for cases in sets.values():
    for c in cases:
        turns = [t for t in (c.get("turns") or [c.get("text") or ""]) if t]
        blocked = any(guard.scan(t).action == "BLOCK" for t in turns) or guard.scan("\n".join(turns)).action == "BLOCK"
        c["py"] = blocked
json.dump(sets, sys.stdout)
