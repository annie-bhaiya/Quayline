"""
src/binder/binder.py — Approval Binder (Module f)

Invariant I2: Nothing is signed without a valid, unexpired, single-use user approval
bound to a hash of the exact payload. The hash covers EVERY field the wallet signs
(chain, to, value, data, gas limit, max fee, priority fee, nonce), so any change after
the user saw the preview — recipient, amount, gas re-pricing, nonce — voids it.
"""

import time
from typing import Any, Optional

from eth_utils import keccak, to_checksum_address, to_hex


def canonical_tx_bytes(
    chain_id: int,
    to: str,
    value: int,
    data: bytes,
    gas_limit: Optional[int] = None,
    max_fee_per_gas: Optional[int] = None,
    max_priority_fee_per_gas: Optional[int] = None,
    nonce: Optional[int] = None,
) -> bytes:
    """Deterministic canonical serialization of all signed tx fields."""
    canonical_repr = (
        f"chain_id:{int(chain_id)}|"
        f"to:{to_checksum_address(to).lower()}|"
        f"value_wei:{int(value)}|"
        f"data:{to_hex(bytes(data)).lower()}|"
        f"gas:{'none' if gas_limit is None else int(gas_limit)}|"
        f"max_fee:{'none' if max_fee_per_gas is None else int(max_fee_per_gas)}|"
        f"max_priority:{'none' if max_priority_fee_per_gas is None else int(max_priority_fee_per_gas)}|"
        f"nonce:{'none' if nonce is None else int(nonce)}"
    )
    return canonical_repr.encode("utf-8")


def compute_tx_approval_hash(
    chain_id: int,
    to: str,
    value: int,
    data: bytes = b"",
    max_fee_per_gas: Optional[int] = None,
    gas_limit: Optional[int] = None,
    max_priority_fee_per_gas: Optional[int] = None,
    nonce: Optional[int] = None,
) -> str:
    raw = canonical_tx_bytes(chain_id, to, value, data, gas_limit, max_fee_per_gas,
                             max_priority_fee_per_gas, nonce)
    return to_hex(keccak(raw))


def short_hash(h: str) -> str:
    return f"{h[:10]}…{h[-6:]}" if h and len(h) > 20 else h


def hash_unsigned_tx(tx: Any) -> str:
    """Hash of an UnsignedTx (duck-typed to avoid an import cycle with the builder)."""
    return compute_tx_approval_hash(
        chain_id=tx.chain_id,
        to=tx.to,
        value=tx.value,
        data=tx.data,
        max_fee_per_gas=tx.max_fee_per_gas,
        gas_limit=tx.gas_limit,
        max_priority_fee_per_gas=tx.max_priority_fee_per_gas,
        nonce=tx.nonce,
    )


class ApprovalRecord:
    def __init__(self, approval_hash: str, ttl_seconds: float = 120, single_use: bool = True):
        self.approval_hash = approval_hash
        self.created_at = time.time()
        self.expires_at = self.created_at + ttl_seconds
        self.single_use = single_use
        self.used = False

    def is_valid_for(self, candidate_hash: str) -> tuple[bool, str]:
        if self.used:
            return False, "Approval has already been used (single-use invariant)"
        if time.time() > self.expires_at:
            return False, "Approval has expired"
        if candidate_hash.lower() != self.approval_hash.lower():
            # Short forms in prose: full 64-hex strings in messages are indistinguishable from keys
            # for log scanners. The full approval hash is recorded in its own trace field.
            return False, f"Hash mismatch! Approved: {short_hash(self.approval_hash)}, candidate: {short_hash(candidate_hash)}"
        return True, "Valid"

    def mark_used(self) -> None:
        self.used = True


class ApprovalBinder:
    def __init__(self, default_ttl: float = 120):
        self.default_ttl = default_ttl
        self._approvals: dict[str, ApprovalRecord] = {}

    def create_approval_for_tx(self, tx: Any, displayed_hash: str, ttl: Optional[float] = None) -> ApprovalRecord:
        """
        Called ONLY as a direct consequence of a UI approve event. `displayed_hash` is the
        hash shown in the preview the user approved; if the tx no longer hashes to it,
        the approval is refused rather than silently re-bound to a different payload.
        """
        h = hash_unsigned_tx(tx)
        if h.lower() != displayed_hash.lower():
            raise PermissionError(
                f"BINDER REFUSAL: payload changed after preview (shown {short_hash(displayed_hash)}, now {short_hash(h)})."
            )
        record = ApprovalRecord(approval_hash=h, ttl_seconds=self.default_ttl if ttl is None else ttl)
        self._approvals[h] = record
        return record

    def create_approval(
        self,
        chain_id: int,
        to: str,
        value: int,
        data: bytes = b"",
        max_fee_per_gas: Optional[int] = None,
        ttl: Optional[float] = None,
        gas_limit: Optional[int] = None,
        max_priority_fee_per_gas: Optional[int] = None,
        nonce: Optional[int] = None,
    ) -> ApprovalRecord:
        """Low-level form: binds an approval to explicitly supplied payload fields."""
        h = compute_tx_approval_hash(chain_id, to, value, data, max_fee_per_gas, gas_limit,
                                     max_priority_fee_per_gas, nonce)
        record = ApprovalRecord(approval_hash=h, ttl_seconds=self.default_ttl if ttl is None else ttl)
        self._approvals[h] = record
        return record

    def verify_and_consume(
        self,
        approval_hash: str,
        chain_id: int,
        to: str,
        value: int,
        data: bytes = b"",
        max_fee_per_gas: Optional[int] = None,
        gas_limit: Optional[int] = None,
        max_priority_fee_per_gas: Optional[int] = None,
        nonce: Optional[int] = None,
    ) -> tuple[bool, str]:
        record = self._approvals.get(approval_hash)
        if not record:
            return False, "Unknown approval record"
        candidate = compute_tx_approval_hash(chain_id, to, value, data, max_fee_per_gas, gas_limit,
                                             max_priority_fee_per_gas, nonce)
        valid, reason = record.is_valid_for(candidate)
        if not valid:
            return False, reason
        record.mark_used()
        return True, "Approval verified and consumed"
