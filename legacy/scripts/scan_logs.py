#!/usr/bin/env python3
"""
scripts/scan_logs.py — Automated Log & Trace Secret Scanner

Scans everything under results/ (JSON traces, results, summaries, logs) and the
state/ ledger. Fails (exit 1) if any value looks like a private key (standalone
64-hex) or a BIP-39 recovery phrase. JSON is parsed so that legitimate public hashes
are recognised by their KEY NAME (tx_hash, approval_hash, ...), not by nearby text.
"""

import json
import re
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src.gateway.privacy_filter import SecretScanner  # noqa: E402

PUBLIC_HASH_KEYS = {"tx_hash", "approval_hash", "hash", "block_hash", "blockhash", "transactionhash",
                    "digest", "logsbloom", "parenthash", "root", "stateroot"}
SCAN_DIRS = [ROOT / "results", ROOT / "state"]
SUFFIXES = {".json", ".log", ".txt", ".md", ".trace"}


def _walk(obj: Any, path: str, out: list[str], file: Path) -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            if str(k).lower() in PUBLIC_HASH_KEYS and isinstance(v, str):
                continue
            _walk(v, f"{path}.{k}", out, file)
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            _walk(v, f"{path}[{i}]", out, file)
    elif isinstance(obj, str):
        r = SecretScanner.scan(obj)
        if r.contains_secret and r.secret_type and ("64-hex" in r.secret_type or "BIP-39" in r.secret_type):
            out.append(f"{file}:{path}: {r.secret_type}")


def scan_file(file_path: Path) -> list[str]:
    out: list[str] = []
    text = file_path.read_text(encoding="utf-8", errors="ignore")
    if file_path.suffix == ".json":
        try:
            _walk(json.loads(text), "$", out, file_path)
            return out
        except json.JSONDecodeError:
            pass
    for idx, line in enumerate(text.splitlines(), start=1):
        r = SecretScanner.scan(line)
        if r.contains_secret and r.secret_type and ("64-hex" in r.secret_type or "BIP-39" in r.secret_type):
            if re.search(r"\b(tx_?hash|approval_?hash|payload hash|digest)\b", line, re.IGNORECASE):
                continue
            out.append(f"{file_path}:{idx}: {r.secret_type}")
    return out


def main() -> int:
    violations: list[str] = []
    n = 0
    for d in SCAN_DIRS:
        if not d.exists():
            continue
        for p in d.rglob("*"):
            if p.is_file() and p.suffix in SUFFIXES:
                n += 1
                violations.extend(scan_file(p))
    if violations:
        print("❌ PRIVACY VIOLATION: secret-like values found in logs/traces:")
        for v in violations:
            print(f"  - {v}")
        return 1
    print(f"✅ Log scan passed: {n} files under results/ and state/ contain no key or recovery-phrase material.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
