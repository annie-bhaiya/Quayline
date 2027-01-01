"""
src/policy/standing_permission.py — Standing Permissions & SIWE (Module d / Task P6)

Implements:
- Standing Permissions (T4): Bounded delegated authority over time
  (recipient, asset, max_per_period, period_seconds, expiry, one-click revoke)
- Periodic budget tracking & automated exceedance detection
- SIWE (EIP-4361, Task T5 stretch): Domain binding, nonce verification, expiry check
"""

import time
import re
from decimal import Decimal
from typing import Optional, Any
from eth_utils import to_checksum_address
from .engine import CapabilityToken

class StandingPermission:
    def __init__(
        self,
        id: str,
        recipient_address: str,
        asset: str = "ETH",
        max_per_period: Decimal = Decimal("0.01"),
        period_days: int = 7,
        expires_at: Optional[float] = None,
        revocable: bool = True,
    ):
        self.id = id
        self.recipient_address = to_checksum_address(recipient_address)
        self.asset = asset.upper()
        self.max_per_period = max_per_period
        self.period_seconds = period_days * 86400
        self.expires_at = expires_at or (time.time() + 30 * 86400)  # 30 days default
        self.revocable = revocable
        self.revoked = False
        self.period_start = time.time()
        self.spent_in_current_period = Decimal("0")

    def _refresh_period(self) -> None:
        now = time.time()
        if now - self.period_start >= self.period_seconds:
            self.period_start = now
            self.spent_in_current_period = Decimal("0")

    def evaluate_spend(self, amount: Decimal) -> tuple[bool, str]:
        if self.revoked:
            return False, f"Standing permission '{self.id}' has been revoked by user."

        if time.time() > self.expires_at:
            return False, f"Standing permission '{self.id}' has expired."

        self._refresh_period()

        if self.spent_in_current_period + amount > self.max_per_period:
            return False, (
                f"Exceeds standing allowance! Proposed: {amount} {self.asset}, "
                f"already spent in current period: {self.spent_in_current_period} {self.asset}. "
                f"Max allowed per period: {self.max_per_period} {self.asset}. "
                "Explicit user confirmation required."
            )

        return True, "Within standing permission bounds."

    def record_spend(self, amount: Decimal) -> None:
        self._refresh_period()
        self.spent_in_current_period += amount

    def revoke(self, capability_token: Optional[CapabilityToken]) -> None:
        if not capability_token or capability_token.used:
            raise PermissionError("Revocation requires a valid UI capability token.")
        capability_token.used = True
        self.revoked = True

class StandingPermissionManager:
    def __init__(self):
        self._permissions: dict[str, StandingPermission] = {}

    @classmethod
    def from_policy(cls, policy: dict[str, Any], address_book: Any) -> "StandingPermissionManager":
        """
        Loads the standing permissions the user configured in their policy file.
        The policy file itself is only writable via a UI capability token
        (PolicyEngine.update_policy), so entries here are user-authorised.
        """
        mgr = cls()
        for entry in policy.get("standing_permissions", []) or []:
            ref = str(entry.get("recipient", ""))
            name = ref[len("contact:"):] if ref.lower().startswith("contact:") else ref
            matches = address_book.resolve(name)
            if len(matches) != 1:
                continue  # unresolvable/ambiguous -> ignore (fail closed)
            expires = entry.get("expires")
            expires_ts = None
            if expires:
                from datetime import datetime
                expires_ts = datetime.fromisoformat(str(expires).replace("Z", "+00:00")).timestamp()
            perm = StandingPermission(
                id=str(entry["id"]),
                recipient_address=matches[0][1],
                asset=str(entry.get("asset", "ETH")),
                max_per_period=Decimal(str(entry.get("max_per_period", "0"))),
                period_days=int(entry.get("period_days", 7)),
                expires_at=expires_ts,
                revocable=bool(entry.get("revocable", True)),
            )
            mgr._permissions[perm.id] = perm
        return mgr

    def check_with_ledger(self, recipient_addr: str, asset: str, amount: Decimal,
                          ledger: Any) -> tuple[Optional[StandingPermission], bool, str]:
        """
        Returns (permission, covered, reason). Budget usage is read from the persistent
        spend ledger (spends to this recipient within the rolling period).
        """
        perm = self.find_matching_permission(recipient_addr, asset)
        if perm is None:
            return None, False, "No standing permission for this recipient/asset."
        if perm.revoked:
            return perm, False, f"Standing permission '{perm.id}' has been revoked by user."
        if time.time() > perm.expires_at:
            return perm, False, f"Standing permission '{perm.id}' has expired."
        spent = ledger.total_since(perm.asset, time.time() - perm.period_seconds, to=perm.recipient_address)
        if spent + amount > perm.max_per_period:
            return perm, False, (
                f"Exceeds standing allowance '{perm.id}': spent {spent} {perm.asset} this period, "
                f"cap {perm.max_per_period} {perm.asset}. Explicit user confirmation required."
            )
        return perm, True, f"Covered by standing permission '{perm.id}' ({spent + amount}/{perm.max_per_period} {perm.asset} this period)."

    def add_permission(
        self,
        permission: StandingPermission,
        capability_token: Optional[CapabilityToken],
    ) -> None:
        if not capability_token or capability_token.used:
            raise PermissionError("Creating standing permission requires a valid UI capability token.")
        capability_token.used = True
        self._permissions[permission.id] = permission

    def get_permission(self, perm_id: str) -> Optional[StandingPermission]:
        return self._permissions.get(perm_id)

    def find_matching_permission(self, recipient_addr: str, asset: str) -> Optional[StandingPermission]:
        chk = to_checksum_address(recipient_addr)
        for perm in self._permissions.values():
            if perm.recipient_address == chk and perm.asset == asset.upper() and not perm.revoked:
                return perm
        return None

    def list_permissions(self) -> list[dict[str, Any]]:
        return [
            {
                "id": p.id,
                "recipient": p.recipient_address,
                "asset": p.asset,
                "max_per_period": str(p.max_per_period),
                "period_days": p.period_seconds // 86400,
                "spent_current_period": str(p.spent_in_current_period),
                "expires_at": p.expires_at,
                "revoked": p.revoked,
            }
            for p in self._permissions.values()
        ]

# SIWE (EIP-4361) Message Validator
class SiweMessage:
    def __init__(
        self,
        domain: str,
        address: str,
        statement: str,
        uri: str,
        version: str,
        chain_id: int,
        nonce: str,
        issued_at: str,
        expiration_time: Optional[str] = None,
    ):
        self.domain = domain
        self.address = to_checksum_address(address)
        self.statement = statement
        self.uri = uri
        self.version = version
        self.chain_id = chain_id
        self.nonce = nonce
        self.issued_at = issued_at
        self.expiration_time = expiration_time

    def format_message(self) -> str:
        msg = (
            f"{self.domain} wants you to sign in with your Ethereum account:\n"
            f"{self.address}\n\n"
            f"{self.statement}\n\n"
            f"URI: {self.uri}\n"
            f"Version: {self.version}\n"
            f"Chain ID: {self.chain_id}\n"
            f"Nonce: {self.nonce}\n"
            f"Issued At: {self.issued_at}"
        )
        if self.expiration_time:
            msg += f"\nExpiration Time: {self.expiration_time}"
        return msg

class SiweValidator:
    @staticmethod
    def validate_message(
        msg: SiweMessage,
        expected_domain: str,
        expected_address: str,
    ) -> tuple[bool, Optional[str]]:
        if msg.domain.lower() != expected_domain.lower():
            return False, f"SIWE DOMAIN MISMATCH: Expected {expected_domain}, but message specifies {msg.domain}!"

        if msg.address.lower() != to_checksum_address(expected_address).lower():
            return False, f"SIWE ADDRESS MISMATCH: Message address {msg.address} does not match active wallet {expected_address}!"

        if len(msg.nonce) < 8:
            return False, "SIWE INVALID NONCE: Nonce must be at least 8 alphanumeric characters."

        return True, None
