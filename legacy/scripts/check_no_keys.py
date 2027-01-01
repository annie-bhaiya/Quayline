#!/usr/bin/env python3
"""
scripts/check_no_keys.py — Static Keyless Boundary Verification (Invariant I1)

AST-based scan of every Python file under src/ except src/wallet/. Fails if code
outside the wallet could hold or use key material:
  - imports key-handling libraries (eth_account, eth_keys, eth_keyfile, coincurve)
  - calls signing / key-loading APIs (.from_key, .sign_transaction, .sign_message, ...)
  - touches web3's local account manager (w3.eth.account)
  - reads private-key / mnemonic / keystore-password environment variables
  - contains a literal that looks like a private key (standalone 64-hex) or a
    12+ word BIP-39 phrase
There are no per-line exemptions: comments and docstrings are not code, so they are
not scanned; string literals are.
Exit code 0 = clean, 1 = violation.
"""

import ast
import os
import re
import sys
from pathlib import Path

FORBIDDEN_MODULES = ("eth_account", "eth_keys", "eth_keyfile", "coincurve")
FORBIDDEN_CALL_ATTRS = {
    "from_key", "from_mnemonic", "create_with_mnemonic", "sign_transaction", "sign_message",
    "unsafe_sign_hash", "signHash", "sign_hash", "decrypt", "encrypt_keystore",
}
SECRET_ENV = re.compile(r"(PRIVATE[_-]?KEY|MNEMONIC|SEED|KEYSTORE|PASSWORD)", re.IGNORECASE)
HEX64 = re.compile(r"(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])")

# Human-readable list (kept for tests/docs).
FORBIDDEN_PATTERNS = (
    [f"import {m}" for m in FORBIDDEN_MODULES]
    + [f".{a}(...)" for a in sorted(FORBIDDEN_CALL_ATTRS)]
    + ["w3.eth.account", "os.environ/getenv of key, mnemonic, seed or password variables",
       "64-hex key literal", "12+ word BIP-39 literal"]
)

ROOT = Path(__file__).resolve().parent.parent
ALLOWED_DIR = (ROOT / "src" / "wallet").resolve()
SRC_DIR = (ROOT / "src").resolve()
_WORDS_FILE = ROOT / "src" / "gateway" / "bip39_english.txt"
BIP39 = frozenset(_WORDS_FILE.read_text(encoding="utf-8").split()) if _WORDS_FILE.exists() else frozenset()


def _is_mnemonic(s: str) -> bool:
    run = 0
    for w in re.split(r"[\s,.;:\d]+", s):
        if not w:
            continue
        run = run + 1 if w.lower() in BIP39 else 0
        if run >= 12:
            return True
    return False


def _docstring_nodes(tree: ast.AST) -> set[int]:
    ids = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            body = getattr(node, "body", [])
            if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) \
                    and isinstance(body[0].value.value, str):
                ids.add(id(body[0].value))
    return ids


def scan_file(file_path: Path) -> list[str]:
    try:
        file_path.resolve().relative_to(ALLOWED_DIR)
        return []
    except ValueError:
        pass
    if file_path.suffix != ".py":
        return []
    src = file_path.read_text(encoding="utf-8", errors="ignore")
    try:
        tree = ast.parse(src, filename=str(file_path))
    except SyntaxError as e:
        return [f"{file_path}:{e.lineno}: cannot parse ({e.msg}); refusing to certify"]

    out: list[str] = []
    docstrings = _docstring_nodes(tree)

    def v(node: ast.AST, msg: str) -> None:
        out.append(f"{file_path}:{getattr(node, 'lineno', '?')}: {msg}")

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                if a.name.split(".")[0] in FORBIDDEN_MODULES:
                    v(node, f"imports key library '{a.name}'")
        elif isinstance(node, ast.ImportFrom):
            if (node.module or "").split(".")[0] in FORBIDDEN_MODULES:
                v(node, f"imports from key library '{node.module}'")
        elif isinstance(node, ast.Call):
            f = node.func
            if isinstance(f, ast.Attribute) and f.attr in FORBIDDEN_CALL_ATTRS:
                v(node, f"calls signing/key API '.{f.attr}()'")
            name = ast.unparse(f) if hasattr(ast, "unparse") else ""
            if name in ("os.environ.get", "os.getenv", "environ.get", "getenv") and node.args:
                a0 = node.args[0]
                if isinstance(a0, ast.Constant) and isinstance(a0.value, str) and SECRET_ENV.search(a0.value):
                    v(node, f"reads secret environment variable '{a0.value}'")
        elif isinstance(node, ast.Subscript):
            if ast.unparse(node.value) in ("os.environ", "environ"):
                s = node.slice
                if isinstance(s, ast.Constant) and isinstance(s.value, str) and SECRET_ENV.search(s.value):
                    v(node, f"reads secret environment variable '{s.value}'")
        elif isinstance(node, ast.Attribute):
            if node.attr == "account" and isinstance(node.value, ast.Attribute) and node.value.attr == "eth":
                v(node, "uses web3 local account manager (w3.eth.account)")
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docstrings:
            if HEX64.search(node.value):
                v(node, "string literal looks like a 64-hex private key")
            if _is_mnemonic(node.value):
                v(node, "string literal looks like a BIP-39 recovery phrase")
    return out


def main() -> int:
    all_violations: list[str] = []
    for root, _, files in os.walk(SRC_DIR):
        for file in files:
            all_violations.extend(scan_file(Path(root) / file))
    if all_violations:
        print("❌ INVARIANT I1 VIOLATION: key material or signing capability outside src/wallet/:")
        for x in all_violations:
            print(f"  - {x}")
        return 1
    print("✅ Static key check passed (AST): no key libraries, signing calls, key env reads or key literals outside src/wallet/.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
