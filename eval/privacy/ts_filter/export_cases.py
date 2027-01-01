#!/usr/bin/env python3
"""Export the privacy test sets to JSON for eval/privacy/ts_filter/run.ts (Node has no YAML parser in this repo).

  python3 eval/privacy/ts_filter/export_cases.py > /tmp/cases.json      # needs PyYAML only
"""
import json, sys, yaml
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SETS = {
    "generated_v2": ROOT / "cases_v2/generated_v2.yaml",
    "handwritten_v2": ROOT / "cases_v2/handwritten_v2.yaml",
    "heldout_v1": ROOT / "cases_v2/heldout/heldout_v1.yaml",
    "heldout_v2": ROOT / "cases_v2/heldout/heldout_v2.yaml",
}
out = {}
for name, path in SETS.items():
    cases = yaml.safe_load(path.read_text())["cases"]
    out[name] = [{"id": c["id"], "expect": c.get("expect"), "text": c.get("text"), "turns": c.get("turns"),
                  "secret": [s[0] for s in (c.get("secret") or [])]} for c in cases]
json.dump(out, sys.stdout)
