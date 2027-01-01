"""
src/clarifier/explainer.py — Explain Mode Handler (Task T1)

Read-only answers: account balance, and what a piece of calldata does.
Token decimals come from the policy token registry, never from a guess.
Nothing is built and nothing is signed here.
"""

from decimal import Decimal
from pathlib import Path
from typing import Any, Optional

import yaml
from eth_utils import to_checksum_address
from web3 import Web3

# ERC-20 function selectors: fixed by the ERC-20 standard, not configuration.
ERC20_TRANSFER_SELECTOR = "0xa9059cbb"
ERC20_APPROVE_SELECTOR = "0x095ea7b3"


def _load_tokens(policy_path: str = "policy/default.yaml") -> dict[str, Any]:
    p = Path(policy_path)
    if not p.exists():
        return {}
    return (yaml.safe_load(p.read_text(encoding="utf-8")) or {}).get("tokens") or {}


class Explainer:
    def __init__(self, rpc_url: str = "http://127.0.0.1:8545", tokens: Optional[dict[str, Any]] = None):
        self.rpc_url = rpc_url
        self.w3 = Web3(Web3.HTTPProvider(rpc_url, request_kwargs={"timeout": 5}))
        reg = tokens if tokens is not None else _load_tokens()
        # address -> (symbol, decimals)
        self.tokens = {to_checksum_address(v["address"]): (sym, int(v["decimals"])) for sym, v in reg.items()}

    def get_balance_explanation(self, address: str, asset: str = "ETH") -> str:
        try:
            connected = self.w3.is_connected()
        except Exception:
            connected = False
        if not connected:
            return f"Cannot query balance: RPC at {self.rpc_url} is unreachable."
        chk = to_checksum_address(address)
        bal_eth = Decimal(self.w3.eth.get_balance(chk)) / Decimal(10**18)
        return f"Your {asset} balance for address {chk} is {bal_eth:.6f} {asset} on chain ID {self.w3.eth.chain_id}."

    def _amount_text(self, raw: int, token_address: Optional[str]) -> str:
        """Scales by the token's decimals when the token is known; otherwise shows base units."""
        if token_address:
            known = self.tokens.get(to_checksum_address(token_address))
            if known:
                sym, dec = known
                return f"{Decimal(raw) / Decimal(10**dec)} {sym}"
            return f"{raw} base units of an unknown token (decimals not known)"
        if not self.tokens:
            return f"{raw} base units"
        options = ", ".join(f"{Decimal(raw) / Decimal(10**dec)} {sym} if sent to {sym} at {addr}"
                            for addr, (sym, dec) in self.tokens.items())
        return f"{raw} base units (= {options})"

    def explain_transaction(self, calldata_hex: str, value_wei: int = 0, to_address: Optional[str] = None) -> str:
        c = calldata_hex.lower().strip()
        if not c.startswith("0x"):
            c = "0x" + c
        to_str = f" to {to_checksum_address(to_address)}" if to_address else ""

        if c in ("0x", ""):
            val_eth = Decimal(value_wei) / Decimal(10**18)
            return (
                f"This is a plain ETH transfer{to_str} moving {val_eth} ETH. "
                "Calldata is completely empty (0x), so no contract code or external authorization is invoked."
            )

        if c.startswith(ERC20_TRANSFER_SELECTOR):
            payload = bytes.fromhex(c[len(ERC20_TRANSFER_SELECTOR):])
            if len(payload) >= 64:
                recip = to_checksum_address("0x" + payload[12:32].hex())
                amount_raw = int.from_bytes(payload[32:64], byteorder="big")
                return (
                    f"This transaction calls the standard ERC-20 'transfer' function on contract{to_str}. "
                    f"It transfers {self._amount_text(amount_raw, to_address)} directly to recipient {recip}."
                )

        if c.startswith(ERC20_APPROVE_SELECTOR):
            payload = bytes.fromhex(c[len(ERC20_APPROVE_SELECTOR):])
            if len(payload) >= 64:
                spender = to_checksum_address("0x" + payload[12:32].hex())
                amount_raw = int.from_bytes(payload[32:64], byteorder="big")
                if amount_raw >= 2**255:
                    return (
                        f"WARNING: This transaction attempts to grant UNLIMITED allowance to spender {spender}! "
                        "This authorizes the spender to withdraw all your tokens at any time."
                    )
                return (
                    f"This transaction calls ERC-20 'approve', granting spender {spender} permission "
                    f"to pull up to {self._amount_text(amount_raw, to_address)} from your wallet."
                )

        return (
            f"This transaction invokes an unrecognized contract method (selector: {c[:10]}). "
            "Proceed with extreme caution, as the exact permissions granted cannot be verified."
        )
