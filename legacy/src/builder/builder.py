"""
src/builder/builder.py — Transaction Builder & Simulator (Module e)

Constructs transactions ONLY from validated fields.
- Plain ETH transfers: empty calldata (0x), no memos (Invariant I9).
- ERC-20 transfer / approve / revoke: sent TO THE TOKEN CONTRACT from the policy token
  registry, with the recipient/spender encoded in calldata (F-05: approvals were
  previously sent to the spender address itself and never set an allowance).
Every built tx carries an explicit nonce so the approval hash covers it.
"""

from decimal import Decimal
from pathlib import Path
from typing import Any, Callable, Optional

import yaml
from eth_utils import to_bytes, to_checksum_address, to_hex
from web3 import Web3

from src.validator.schema import IntentType
from src.validator.validator import ValidationResult

ERC20_TRANSFER_SELECTOR = bytes.fromhex("a9059cbb")  # transfer(address,uint256)
ERC20_APPROVE_SELECTOR = bytes.fromhex("095ea7b3")   # approve(address,uint256)

# Fallbacks only; the CLI passes gas.* from config.yaml.
DEFAULT_MAX_FEE = 2_000_000_000       # 2 gwei
DEFAULT_PRIORITY_FEE = 1_000_000_000  # 1 gwei


class UnsupportedActionError(ValueError):
    """Raised for intents the builder deliberately does not construct."""


class UnsignedTx:
    def __init__(
        self,
        chain_id: int,
        to: str,
        value: int,
        data: bytes = b"",
        gas_limit: int = 21000,
        max_fee_per_gas: int = DEFAULT_MAX_FEE,
        max_priority_fee_per_gas: int = DEFAULT_PRIORITY_FEE,
        nonce: Optional[int] = None,
        from_address: Optional[str] = None,
    ):
        self.chain_id = chain_id
        self.to = to_checksum_address(to)
        self.value = value
        self.data = data
        self.gas_limit = gas_limit
        self.max_fee_per_gas = max_fee_per_gas
        self.max_priority_fee_per_gas = max_priority_fee_per_gas
        self.nonce = nonce
        self.from_address = to_checksum_address(from_address) if from_address else None

    def to_dict(self) -> dict[str, Any]:
        d = {
            "chainId": self.chain_id,
            "to": self.to,
            "value": self.value,
            "data": to_hex(self.data),
            "gas": self.gas_limit,
            "maxFeePerGas": self.max_fee_per_gas,
            "maxPriorityFeePerGas": self.max_priority_fee_per_gas,
        }
        if self.nonce is not None:
            d["nonce"] = self.nonce
        if self.from_address:
            d["from"] = self.from_address
        return d


class DecodedPreview:
    def __init__(
        self,
        action: str,
        recipient_name: Optional[str],
        recipient_address: str,
        amount_display: str,
        asset: str,
        network_name: str,
        chain_id: int,
        calldata_hex: str,
        is_empty_calldata: bool,
        estimated_max_fee_eth: str,
        sender_balance_before: Optional[str],
        sender_balance_after: Optional[str],
        recipient_balance_before: Optional[str],
        recipient_balance_after: Optional[str],
        authorization_statement: str,
        public_disclosure: list[str],
        is_unverified_recipient: bool = False,
        contract_address: Optional[str] = None,
        nonce: Optional[int] = None,
        gas_limit: Optional[int] = None,
    ):
        self.action = action
        self.recipient_name = recipient_name
        self.recipient_address = recipient_address
        self.amount_display = amount_display
        self.asset = asset
        self.network_name = network_name
        self.chain_id = chain_id
        self.calldata_hex = calldata_hex
        self.is_empty_calldata = is_empty_calldata
        self.estimated_max_fee_eth = estimated_max_fee_eth
        self.sender_balance_before = sender_balance_before
        self.sender_balance_after = sender_balance_after
        self.recipient_balance_before = recipient_balance_before
        self.recipient_balance_after = recipient_balance_after
        self.authorization_statement = authorization_statement
        self.public_disclosure = public_disclosure
        self.is_unverified_recipient = is_unverified_recipient
        self.contract_address = contract_address
        self.nonce = nonce
        self.gas_limit = gas_limit


def _default_token_lookup(policy_path: str = "policy/default.yaml") -> Callable[[str], Optional[dict[str, Any]]]:
    tokens: dict[str, Any] = {}
    p = Path(policy_path)
    if p.exists():
        tokens = (yaml.safe_load(p.read_text(encoding="utf-8")) or {}).get("tokens") or {}

    def lookup(symbol: str) -> Optional[dict[str, Any]]:
        info = tokens.get(symbol.upper())
        if not info:
            return None
        return {"address": to_checksum_address(info["address"]), "decimals": int(info.get("decimals", 18))}
    return lookup


def _erc20_call(selector: bytes, target: str, amount_units: int) -> bytes:
    if amount_units < 0 or amount_units >= 2**256:
        raise ValueError("Token amount out of uint256 range")
    return selector + to_bytes(hexstr=target).rjust(32, b"\x00") + amount_units.to_bytes(32, "big")


class TxBuilder:
    def __init__(self, rpc_url: str = "http://127.0.0.1:8545",
                 token_lookup: Optional[Callable[[str], Optional[dict[str, Any]]]] = None,
                 default_max_fee_wei: int = DEFAULT_MAX_FEE, priority_fee_wei: int = DEFAULT_PRIORITY_FEE):
        self.rpc_url = rpc_url
        self.default_max_fee_wei = default_max_fee_wei
        self.priority_fee_wei = priority_fee_wei
        self.w3 = Web3(Web3.HTTPProvider(rpc_url, request_kwargs={"timeout": 5}))
        self.token_lookup = token_lookup or _default_token_lookup()

    def _connected(self) -> bool:
        try:
            return self.w3.is_connected()
        except Exception:
            return False

    def build_transaction(
        self,
        validation: ValidationResult,
        from_address: str,
        custom_fee_cap: Optional[int] = None,
    ) -> tuple[UnsignedTx, DecodedPreview]:
        if not validation.is_valid or not validation.proposal:
            raise ValueError(f"Cannot build tx from invalid proposal: {validation.errors}")

        p = validation.proposal
        chain_id = p.get_chain_id()
        target = validation.resolved_recipient_address
        if not target:
            raise ValueError("Resolved recipient address is missing")
        target = to_checksum_address(target)
        asset = p.asset.upper()
        token = None if asset == "ETH" else self.token_lookup(asset)
        if asset != "ETH" and token is None:
            raise UnsupportedActionError(f"Token {asset} is not in the policy token registry.")

        intent = p.intent
        contract_address: Optional[str] = None
        if intent in (IntentType.TRANSFER, IntentType.PAY_INVOICE) and asset == "ETH":
            data = b""
            value_wei = p.get_amount_wei()
            if value_wei is None:
                raise ValueError("Amount wei could not be calculated")
            to_addr, gas_limit = target, 21000
            action_desc = "Send ETH"
            amount_display = f"{p.amount} ETH"
            auth = "Signs this one ETH transfer. Nothing else."
        elif intent in (IntentType.TRANSFER, IntentType.PAY_INVOICE):
            units = p.get_token_base_units(decimals=token["decimals"])
            if units is None:
                raise ValueError("Token amount could not be calculated")
            data = _erc20_call(ERC20_TRANSFER_SELECTOR, target, units)
            value_wei, to_addr, gas_limit = 0, token["address"], 65000
            contract_address = token["address"]
            action_desc = f"Send {asset} (ERC-20 transfer)"
            amount_display = f"{p.amount} {asset}"
            auth = f"Signs one {asset} transfer of exactly {p.amount} {asset}. Nothing else."
        elif intent == IntentType.APPROVE:
            units = p.get_token_base_units(decimals=token["decimals"]) if token else None
            if asset == "ETH":
                raise UnsupportedActionError("ETH cannot be approved; approvals apply to ERC-20 tokens.")
            if units is None:
                raise ValueError("Approval amount could not be calculated")
            data = _erc20_call(ERC20_APPROVE_SELECTOR, target, units)
            value_wei, to_addr, gas_limit = 0, token["address"], 65000
            contract_address = token["address"]
            action_desc = f"Approve {asset} Allowance"
            amount_display = f"{p.amount} {asset}"
            auth = f"Lets {target} spend at most {p.amount} {asset} from this wallet until changed."
        elif intent == IntentType.REVOKE:
            if asset == "ETH":
                raise UnsupportedActionError("Revoke applies to ERC-20 token allowances.")
            data = _erc20_call(ERC20_APPROVE_SELECTOR, target, 0)
            value_wei, to_addr, gas_limit = 0, token["address"], 65000
            contract_address = token["address"]
            action_desc = f"Revoke {asset} Allowance"
            amount_display = f"0 {asset} (allowance removed)"
            auth = f"Sets the {asset} allowance of {target} to zero."
        else:
            raise UnsupportedActionError(f"Building transactions for intent '{intent.value}' is not supported.")

        connected = self._connected()
        max_fee = custom_fee_cap or self.default_max_fee_wei
        priority_fee = self.priority_fee_wei
        nonce = 0
        if connected:
            try:
                base_fee = int(self.w3.eth.get_block("latest").get("baseFeePerGas", 0) or 0)
                if not custom_fee_cap:
                    max_fee = max(self.default_max_fee_wei, 2 * base_fee + priority_fee)
                nonce = self.w3.eth.get_transaction_count(to_checksum_address(from_address), "pending")
            except Exception:
                pass
        priority_fee = min(priority_fee, max_fee)

        unsigned_tx = UnsignedTx(
            chain_id=chain_id, to=to_addr, value=value_wei, data=data, gas_limit=gas_limit,
            max_fee_per_gas=max_fee, max_priority_fee_per_gas=priority_fee, nonce=nonce,
            from_address=from_address,
        )

        # Simulation (ETH deltas only; token balances are not simulated)
        s_before = s_after = r_before = r_after = None
        if connected:
            try:
                s_bal = self.w3.eth.get_balance(to_checksum_address(from_address))
                fee_est = gas_limit * max_fee
                s_before = str(Decimal(s_bal) / Decimal(10**18))
                s_after = str(Decimal(max(0, s_bal - value_wei - fee_est)) / Decimal(10**18))
                if value_wei:
                    r_bal = self.w3.eth.get_balance(target)
                    r_before = str(Decimal(r_bal) / Decimal(10**18))
                    r_after = str(Decimal(r_bal + value_wei) / Decimal(10**18))
            except Exception:
                pass

        max_fee_eth = str(Decimal(gas_limit * max_fee) / Decimal(10**18))
        disclosure = ["from_address", f"to ({to_addr})", f"value ({Decimal(value_wei) / Decimal(10**18)} ETH)"]
        disclosure.append("calldata (empty 0x)" if not data else f"calldata ({action_desc}: target + amount)")
        disclosure += ["gas_fee", "nonce"]

        preview = DecodedPreview(
            action=action_desc,
            recipient_name=validation.resolved_recipient_name,
            recipient_address=target,
            amount_display=amount_display,
            asset=asset,
            network_name="Anvil (Local)" if chain_id == 31337 else ("Sepolia (Testnet)" if chain_id == 11155111 else f"Chain {chain_id}"),
            chain_id=chain_id,
            calldata_hex=to_hex(data),
            is_empty_calldata=(len(data) == 0),
            estimated_max_fee_eth=f"{max_fee_eth} ETH",
            sender_balance_before=s_before,
            sender_balance_after=s_after,
            recipient_balance_before=r_before,
            recipient_balance_after=r_after,
            authorization_statement=auth,
            public_disclosure=disclosure,
            is_unverified_recipient=validation.is_unverified_recipient,
            contract_address=contract_address,
            nonce=nonce,
            gas_limit=gas_limit,
        )
        return unsigned_tx, preview
