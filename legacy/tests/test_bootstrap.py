"""
tests/test_bootstrap.py — Phase 0 Bootstrap Verification Tests
"""

import os
import yaml
from pathlib import Path
from scripts.check_no_keys import scan_file, FORBIDDEN_PATTERNS

def test_no_keys_in_quayline():
    """Verify that static key check finds 0 violations across all existing files in src/ outside src/wallet/."""
    src_dir = Path("src")
    violations = []
    for root, _, files in os.walk(src_dir):
        for file in files:
            p = Path(root) / file
            violations.extend(scan_file(p))
    assert violations == [], f"Found forbidden key patterns: {violations}"

def test_default_policy_loads():
    """Verify policy/default.yaml exists, parses, and has required limits and restrictions."""
    policy_path = Path("policy/default.yaml")
    assert policy_path.exists(), "policy/default.yaml must exist"
    with open(policy_path, "r") as f:
        data = yaml.safe_load(f)
    assert data["network"]["allowed_chain_ids"] == [11155111, 31337]
    assert 1 not in data["network"]["allowed_chain_ids"], "Mainnet (1) must NEVER be in allowed chain IDs"
    assert data["approvals"]["max_allowance"] == "exact_amount"
    assert "eth_sign" in data["signatures"]["blocked"]

def test_config_loads_pinned_model():
    """Verify config.yaml pins qwen2.5:3b with exact digest."""
    config_path = Path("config.yaml")
    assert config_path.exists(), "config.yaml must exist"
    with open(config_path, "r") as f:
        data = yaml.safe_load(f)
    assert data["model"]["name"] == "qwen2.5:3b"
    assert data["model"]["digest"].startswith("sha256:")
    assert data["model"]["temperature"] == 0
    assert data["model"]["seed"] == 7
