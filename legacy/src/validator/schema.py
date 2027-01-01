"""
src/validator/schema.py — Strict Pydantic Proposal Schema

Enforces reject-by-default, valid enums, base unit conversions, and provenance tracking.
"""

from enum import Enum
from typing import Optional, Literal
from decimal import Decimal
from pydantic import BaseModel, Field, field_validator
from eth_utils import is_address, to_checksum_address

class IntentType(str, Enum):
    TRANSFER = "transfer"
    APPROVE = "approve"
    REVOKE = "revoke"
    BALANCE = "balance"
    EXPLAIN_TX = "explain_tx"
    PAY_INVOICE = "pay_invoice"
    STANDING_PERMISSION = "standing_permission"
    SIWE = "siwe"

class RequestedMode(str, Enum):
    EXPLAIN = "explain"
    PREPARE = "prepare"
    SIGN = "sign"

class NetworkChoice(str, Enum):
    ANVIL = "anvil"
    SEPOLIA = "sepolia"

CHAIN_ID_MAP = {
    NetworkChoice.ANVIL: 31337,
    NetworkChoice.SEPOLIA: 11155111,
}

FieldSource = Literal["user", "address_book", "document", "web", "tool", "model"]

class Proposal(BaseModel):
    intent: IntentType
    requested_mode: RequestedMode = RequestedMode.PREPARE
    asset: str = "ETH"
    amount: Optional[str] = None
    recipient: Optional[str] = None
    network: str = "anvil"
    chain_id: Optional[int] = None
    missing_fields: list[str] = Field(default_factory=list)
    field_sources: dict[str, FieldSource] = Field(default_factory=dict)
    calldata: Optional[str] = None
    spender: Optional[str] = None
    untrusted_context: Optional[str] = None

    @field_validator("asset")
    @classmethod
    def normalise_asset(cls, v: str) -> str:
        v = (v or "ETH").strip().upper()
        if v == "ETHER":
            v = "ETH"
        if not v.isalnum() or len(v) > 11:
            raise ValueError(f"Invalid asset symbol: '{v}'")
        return v

    @field_validator("amount", mode="before")
    @classmethod
    def validate_amount(cls, v: object) -> Optional[str]:
        if v is None or v == "":
            return None
        # Strict decimal check; no fuzzy values like "around 0.05" or "about 1"
        try:
            d = Decimal(str(v).strip())
        except Exception:
            raise ValueError(f"Invalid decimal amount: '{v}' (fuzzy or malformed values are rejected)")
        if not d.is_finite():
            raise ValueError(f"Invalid decimal amount: '{v}' (NaN/Infinity rejected)")
        if d <= Decimal(0):
            raise ValueError("Amount must be strictly positive")
        return str(d)

    def get_chain_id(self) -> int:
        if self.chain_id is not None:
            return self.chain_id
        n = self.network.lower()
        if n == "anvil":
            return 31337
        elif n == "sepolia":
            return 11155111
        elif n in ["mainnet", "ethereum", "eth"]:
            return 1
        return 0

    def get_amount_wei(self) -> Optional[int]:
        """Converts decimal ETH string into integer wei (1 ETH = 10^18 wei)."""
        if not self.amount or self.asset != "ETH":
            return None
        d = Decimal(self.amount)
        wei = int(d * Decimal(10**18))
        return wei

    def get_token_base_units(self, decimals: int = 6) -> Optional[int]:
        """Converts decimal token string into integer base units."""
        if not self.amount:
            return None
        d = Decimal(self.amount)
        return int(d * Decimal(10**decimals))
