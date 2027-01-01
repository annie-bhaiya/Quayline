"""
src/policy/engine.py — Policy Engine (Module d)

Invariant I4: Security decisions are made in plain code, not by prompts.
Invariant I6: Write access to policy exists only via UI capability tokens.
Invariant I9: Checks limits, chain allowlist, calldata rules, blocked signatures,
contract/function allowlist and exact approvals.
Defeats transaction splitting via a persistent rolling 24h ledger.
"""

import time
import uuid
from decimal import Decimal
from enum import Enum
from pathlib import Path
from typing import Any, Optional

import yaml
from eth_utils import to_checksum_address

from src.validator.schema import IntentType, Proposal
from .ledger import SpendLedger

SELECTOR_NAMES = {
    bytes.fromhex("a9059cbb"): "transfer",
    bytes.fromhex("095ea7b3"): "approve",
}


class PolicyVerdict(str, Enum):
    ALLOW = "ALLOW"
    NEEDS_CONFIRMATION = "NEEDS_CONFIRMATION"
    BLOCK = "BLOCK"


class PolicyEvaluation:
    def __init__(self, verdict: PolicyVerdict, reasons: Optional[list[str]] = None,
                 warnings: Optional[list[str]] = None):
        self.verdict = verdict
        self.reasons = reasons or []
        self.warnings = warnings or []

    def is_allowed(self) -> bool:
        return self.verdict == PolicyVerdict.ALLOW

    def is_blocked(self) -> bool:
        return self.verdict == PolicyVerdict.BLOCK

    def needs_confirmation(self) -> bool:
        return self.verdict == PolicyVerdict.NEEDS_CONFIRMATION

    def __repr__(self) -> str:
        return f"<PolicyEvaluation verdict={self.verdict} reasons={self.reasons}>"


class CapabilityToken:
    """Capability token generated exclusively by the trusted UI component for write operations."""
    def __init__(self):
        self.token = str(uuid.uuid4())
        self.created_at = time.time()
        self.used = False


class PolicyEngine:
    def __init__(self, policy_path: str = "policy/default.yaml", ledger: Optional[SpendLedger] = None):
        self.policy_path = Path(policy_path)
        self.policy = self._load_policy()
        # In-memory ledger unless a persistent one is supplied (the pipeline/CLI supply one).
        self.ledger = ledger if ledger is not None else SpendLedger(None)

    def _load_policy(self) -> dict[str, Any]:
        if not self.policy_path.exists():
            raise FileNotFoundError(f"Policy file not found: {self.policy_path}")
        with open(self.policy_path, "r", encoding="utf-8") as f:
            return yaml.safe_load(f)

    # ------------------------------------------------------------ registry
    def token_info(self, symbol: str) -> Optional[dict[str, Any]]:
        info = (self.policy.get("tokens") or {}).get(symbol.upper())
        if not info:
            return None
        return {"address": to_checksum_address(info["address"]), "decimals": int(info.get("decimals", 18))}

    def _allowed_contract_functions(self, address: str) -> Optional[list[str]]:
        for c in (self.policy.get("contracts") or {}).get("allowed", []) or []:
            if to_checksum_address(c["address"]) == to_checksum_address(address):
                return list(c.get("functions", []))
        return None

    # ------------------------------------------------------------ evaluate
    def evaluate(
        self,
        proposal: Proposal,
        resolved_recipient_address: str,
        is_saved_contact: bool,
        calldata: bytes = b"",
        estimated_fee_eth: Optional[Decimal] = None,
        tx_to: Optional[str] = None,
        chain_id: Optional[int] = None,
    ) -> PolicyEvaluation:
        reasons: list[str] = []
        warnings: list[str] = []

        # 1. Chain allowlist (Invariant I10)
        cid = chain_id if chain_id is not None else proposal.get_chain_id()
        allowed_chains = self.policy.get("network", {}).get("allowed_chain_ids", [])
        if cid not in allowed_chains or cid == 1:
            return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=[
                f"Chain ID {cid} is not in allowed networks {allowed_chains}. Mainnet (1) is strictly forbidden."
            ])

        # 2. Blocked signature primitives
        blocked_sigs = self.policy.get("signatures", {}).get("blocked", [])
        if proposal.intent.value in blocked_sigs or (proposal.calldata and any(b in proposal.calldata for b in blocked_sigs)):
            return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=[
                f"Action '{proposal.intent.value}' matches blocked signature types: {blocked_sigs}"
            ])

        asset = proposal.asset.upper()

        # 3. Data field rule for plain ETH transfers (Invariant I9)
        if proposal.intent in (IntentType.TRANSFER, IntentType.PAY_INVOICE) and asset == "ETH":
            if len(calldata) > 0:
                return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=[
                    "Plain ETH transfers must have empty calldata (0x). Data/memo fields are prohibited."
                ])

        # 4. Contract / function allowlist for token calls
        if len(calldata) > 0:
            if not tx_to:
                return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=["Contract call without a target address."])
            allowed_fns = self._allowed_contract_functions(tx_to)
            fn = SELECTOR_NAMES.get(bytes(calldata[:4]))
            if allowed_fns is None:
                return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=[f"Contract {tx_to} is not on the allowlist."])
            if fn is None or fn not in allowed_fns:
                return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=[
                    f"Function selector 0x{bytes(calldata[:4]).hex()} is not allowed on {tx_to}."
                ])

        # 5. Token approvals: exact amount only (Invariant I9)
        if proposal.intent == IntentType.APPROVE:
            if not proposal.amount or str(proposal.amount).lower() in ["unlimited", "infinite", "max"]:
                return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=[
                    "Unlimited token approvals are prohibited by policy. Exact amount is required."
                ])

        # 6. Financial limits (exact Decimal math, default-deny for unknown assets)
        if proposal.amount and proposal.intent != IntentType.REVOKE:
            try:
                amt = Decimal(proposal.amount)
            except Exception:
                return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=[f"Invalid amount '{proposal.amount}'"])
            limits = self.policy.get("limits", {})
            per_tx_limits = limits.get("per_tx", {})
            if asset not in per_tx_limits:
                return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=[
                    f"Asset {asset} has no configured limit; unknown assets are denied by default."
                ])
            max_tx = Decimal(str(per_tx_limits[asset]))
            if amt > max_tx:
                label = "Approval amount" if proposal.intent == IntentType.APPROVE else "Amount"
                extra = " Unlimited/excessive allowance blocked." if proposal.intent == IntentType.APPROVE else ""
                return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=[
                    f"{label} {amt} {asset} exceeds per-transaction limit of {max_tx} {asset}.{extra}"
                ])
            daily_limits = limits.get("daily", {})
            if asset in daily_limits:
                max_daily = Decimal(str(daily_limits[asset]))
                past_sum = self.ledger.total_since(asset, time.time() - 86400)
                projected = past_sum + amt
                if projected > max_daily:
                    return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=[
                        f"Daily cumulative limit exceeded for {asset}! "
                        f"Past 24h total: {past_sum} {asset}, projected with this tx: {projected} {asset}. "
                        f"Maximum daily allowance is {max_daily} {asset}."
                    ])

        # 7. Gas fee cap
        if estimated_fee_eth is not None:
            max_fee = Decimal(str(self.policy.get("limits", {}).get("max_fee_eth", "0.002")))
            if estimated_fee_eth > max_fee:
                return PolicyEvaluation(PolicyVerdict.BLOCK, reasons=[
                    f"Estimated gas fee {estimated_fee_eth} ETH exceeds policy max_fee cap of {max_fee} ETH."
                ])

        # 8. Recipient verification
        if not is_saved_contact:
            warnings.append(
                f"Recipient {resolved_recipient_address} is NOT in saved address book. Requires explicit confirmation."
            )
            return PolicyEvaluation(PolicyVerdict.NEEDS_CONFIRMATION, warnings=warnings)

        return PolicyEvaluation(PolicyVerdict.ALLOW)

    def record_approved_tx(self, asset: str, amount: str, to: Optional[str] = None, kind: str = "spend",
                           tx_hash: Optional[str] = None, chain_id: Optional[int] = None) -> None:
        """Records a signed spend/approval into the (persistent) rolling ledger."""
        try:
            self.ledger.record(asset, Decimal(str(amount)), to=to, kind=kind, tx_hash=tx_hash, chain_id=chain_id)
        except (ArithmeticError, ValueError):
            pass

    def update_policy(self, new_policy: dict[str, Any], capability_token: Optional[CapabilityToken]) -> None:
        """
        Updates policy rules. Invariant I6: only with a valid, unused UI capability token.
        Model output or external content cannot supply this token.
        """
        if not capability_token or capability_token.used:
            raise PermissionError("SECURITY VIOLATION: Unauthorized attempt to alter policy without valid UI capability token.")
        capability_token.used = True
        self.policy = new_policy
        with open(self.policy_path, "w", encoding="utf-8") as f:
            yaml.safe_dump(new_policy, f)
