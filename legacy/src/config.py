"""
src/config.py — Single place that reads config.yaml.

No secrets live in config.yaml. Remote RPC URLs (which usually embed a provider
API key) are taken from environment variables, never from the repository.
"""

import os
from pathlib import Path
from typing import Any, Optional

import yaml

CONFIG_PATH = Path("config.yaml")

DEFAULTS: dict[str, Any] = {
    "model": {
        "runtime": "ollama",
        "endpoint": "http://127.0.0.1:11434",
        "name": None,
        "digest": None,
        "temperature": 0,
        "seed": 7,
        "timeout_seconds": 30,
    },
    "default_network": "anvil",
    "wallet": {"address": None},
    "networks": {
        "anvil": {"rpc_url": "http://127.0.0.1:8545", "chain_id": 31337},
        "sepolia": {"rpc_url_env": "SEPOLIA_RPC_URL", "chain_id": 11155111},
    },
    "policy": {"path": "policy/default.yaml"},
    "contacts": {"path": "contacts.yaml"},
    "approvals": {"ttl_seconds": 120},
    "gas": {"default_max_fee_gwei": 2, "priority_fee_gwei": 1},
    "state": {"ledger_path": "state/spend_ledger.json"},
    "audit": {"trail_dir": "results/traces"},
}


def _merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    out = dict(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _merge(out[k], v)
        else:
            out[k] = v
    return out


def load_config(path: Path = CONFIG_PATH) -> dict[str, Any]:
    data: dict[str, Any] = {}
    if path.exists():
        with open(path, "r", encoding="utf-8") as f:
            data = yaml.safe_load(f) or {}
    return _merge(DEFAULTS, data)


def resolve_rpc_url(cfg: dict[str, Any], network: str) -> Optional[str]:
    """Returns the RPC URL for a network. Remote URLs come from the environment only."""
    net = cfg.get("networks", {}).get(network, {})
    env_name = net.get("rpc_url_env")
    if env_name and os.environ.get(env_name):
        return os.environ[env_name].strip()
    return net.get("rpc_url")


def chain_id_for(cfg: dict[str, Any], network: str) -> int:
    return int(cfg.get("networks", {}).get(network, {}).get("chain_id", 0))
