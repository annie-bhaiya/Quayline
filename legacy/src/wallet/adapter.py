"""
src/wallet/adapter.py — Wallet Adapter & Local Keystore Signer

Invariant I1: Key material exists ONLY inside src/wallet/.
Invariant I2: Refuses to sign unless a valid approval bound to keccak(payload) is verified.

The signer performs its own checks on the exact bytes it is about to sign, without
trusting the quayline:
  - recomputes the approval hash over every signed field (incl. gas, fees, nonce)
  - refuses chains other than Anvil (31337) / Sepolia (11155111), and a chain that does
    not match the connected RPC
  - decodes calldata itself: only empty data, ERC-20 transfer, or ERC-20 approve with a
    finite amount are signable
  - shows its own decoded summary through an optional `confirm` callback
Limitation: this signer runs in the same OS process as the quayline. A hardware or
browser wallet (Eip1193Adapter) is the stronger, out-of-process boundary.
"""

import os
from abc import ABC, abstractmethod
from decimal import Decimal
from typing import Any, Callable, Optional

from eth_account import Account
from eth_utils import to_checksum_address, to_hex
from web3 import Web3

from src.binder.binder import ApprovalRecord, hash_unsigned_tx
from src.builder.builder import UnsignedTx

SIGNABLE_CHAINS = {31337, 11155111}
SEL_TRANSFER = bytes.fromhex("a9059cbb")
SEL_APPROVE = bytes.fromhex("095ea7b3")
UNLIMITED_THRESHOLD = 2**255

# Anvil's built-in development seed phrase: public, identical on every machine, and what
# Anvil uses when started without --mnemonic. Override with ANVIL_MNEMONIC to match a chain
# started with a different seed; pick the account with ANVIL_ACCOUNT_INDEX (default 0).
# Used ONLY on the local Anvil chain.
_ANVIL_DEFAULT_MNEMONIC = "test test test test test test test test test test test junk"


def _anvil_dev_key() -> str:
    Account.enable_unaudited_hdwallet_features()
    mnemonic = os.environ.get("ANVIL_MNEMONIC", _ANVIL_DEFAULT_MNEMONIC)
    index = int(os.environ.get("ANVIL_ACCOUNT_INDEX", "0"))
    acct = Account.from_mnemonic(mnemonic, account_path=f"m/44'/60'/0'/0/{index}")
    return to_hex(acct.key)


class TxResult:
    def __init__(self, tx_hash: str, raw_transaction_hex: str, receipt: Optional[dict[str, Any]] = None,
                 broadcast: bool = False, wallet_summary: Optional[str] = None):
        self.tx_hash = tx_hash
        self.raw_transaction_hex = raw_transaction_hex
        self.receipt = receipt
        self.broadcast = broadcast
        self.wallet_summary = wallet_summary

    def __repr__(self) -> str:
        return f"<TxResult tx_hash={self.tx_hash} broadcast={self.broadcast}>"


class BaseWalletAdapter(ABC):
    @abstractmethod
    def get_address(self) -> str:
        """Returns the checksum address of the user wallet."""

    @abstractmethod
    def sign_transaction(self, tx: UnsignedTx, approval: ApprovalRecord) -> TxResult:
        """Signs and broadcasts transaction, strictly verifying approval hash first."""

    @abstractmethod
    def sign_typed_data(self, typed_data: dict[str, Any], approval: ApprovalRecord) -> str:
        """Signs EIP-712 typed data message."""

    def request_signature(self, tx: UnsignedTx, approval: ApprovalRecord) -> TxResult:
        return self.sign_transaction(tx, approval)


def wallet_decode(tx: UnsignedTx) -> tuple[Optional[str], str]:
    """
    Wallet-side decoding of the payload. Returns (refusal_reason_or_None, summary).
    Independent of the quayline's preview.
    """
    data = bytes(tx.data)
    eth = Decimal(tx.value) / Decimal(10**18)
    if not data:
        return None, f"Send {eth} ETH to {tx.to} on chain {tx.chain_id} (nonce {tx.nonce})"
    sel = data[:4]
    if sel not in (SEL_TRANSFER, SEL_APPROVE) or len(data) != 68:
        return f"calldata is not a recognised ERC-20 transfer/approve (selector 0x{sel.hex()}, {len(data)} bytes)", ""
    if tx.value != 0:
        return "ERC-20 call must not carry ETH value", ""
    target = to_checksum_address("0x" + data[16:36].hex())
    amount = int.from_bytes(data[36:68], "big")
    if sel == SEL_APPROVE and amount >= UNLIMITED_THRESHOLD:
        return "unlimited ERC-20 approval", ""
    verb = "transfer" if sel == SEL_TRANSFER else "approve"
    return None, f"Call {verb}({target}, {amount} base units) on token {tx.to}, chain {tx.chain_id} (nonce {tx.nonce})"


class LocalKeystoreSigner(BaseWalletAdapter):
    """
    Local headless signer for Anvil/CI and for Sepolia with an env-supplied key.
    Key material is isolated strictly to this class.
    """

    def __init__(
        self,
        private_key: Optional[str] = None,
        rpc_url: str = "http://127.0.0.1:8545",
        auto_confirm: bool = True,
        override_address: Optional[str] = None,
        confirm: Optional[Callable[[str], bool]] = None,
        broadcast: bool = True,
    ):
        self._rpc_url = rpc_url
        self._w3 = Web3(Web3.HTTPProvider(rpc_url, request_kwargs={"timeout": 10}))
        self.auto_confirm = auto_confirm
        self._confirm = confirm
        self._broadcast_enabled = broadcast
        if private_key:
            self._account = Account.from_key(private_key)
            self._address = to_checksum_address(self._account.address)
        elif override_address:
            self._account = None
            self._address = to_checksum_address(override_address)
        else:
            raise ValueError("LocalKeystoreSigner requires either private_key or override_address")

    def get_address(self) -> str:
        return self._address

    def _connected(self) -> bool:
        try:
            return self._w3.is_connected()
        except Exception:
            return False

    def _verify_approval(self, tx: UnsignedTx, approval: ApprovalRecord) -> None:
        """Recomputes the hash of the exact payload about to be signed and compares."""
        is_valid, reason = approval.is_valid_for(hash_unsigned_tx(tx))
        if not is_valid:
            raise PermissionError(f"SIGNER REFUSAL: Approval validation failed! Reason: {reason}")

    def _independent_checks(self, tx: UnsignedTx, connected: bool) -> str:
        if tx.nonce is None:
            raise PermissionError("SIGNER REFUSAL: payload has no explicit nonce; nonce must be bound by the approval.")
        if tx.chain_id not in SIGNABLE_CHAINS:
            raise PermissionError(f"SIGNER REFUSAL: chain {tx.chain_id} is not signable (only 31337, 11155111).")
        if connected:
            rpc_chain = self._w3.eth.chain_id
            if rpc_chain != tx.chain_id:
                raise PermissionError(f"SIGNER REFUSAL: tx chain {tx.chain_id} != connected RPC chain {rpc_chain}.")
        refusal, summary = wallet_decode(tx)
        if refusal:
            raise PermissionError(f"SIGNER REFUSAL: {refusal}.")
        return summary

    def sign_transaction(self, tx: UnsignedTx, approval: ApprovalRecord) -> TxResult:
        # 1. Approval must match the exact payload (all signed fields)
        self._verify_approval(tx, approval)

        # 2. Wallet's own decoding and checks
        connected = self._connected() if self._broadcast_enabled else False
        summary = self._independent_checks(tx, connected)
        if self._confirm is not None and not self._confirm(summary):
            raise PermissionError("SIGNER REFUSAL: rejected at wallet confirmation.")

        if self._account is None:
            raise PermissionError(
                f"CANNOT SIGN: {self._address} is the configured wallet but no key is loaded. "
                "Set SEPOLIA_PRIVATE_KEY in the environment of this process to sign on Sepolia."
            )

        raw_tx_dict = tx.to_dict()
        raw_tx_dict.pop("from", None)
        signed = self._account.sign_transaction(raw_tx_dict)
        approval.mark_used()

        tx_hash_hex = to_hex(signed.hash)
        receipt = None
        broadcast = False
        if connected:
            bal = self._w3.eth.get_balance(self._address)
            cost = tx.value + (tx.gas_limit * tx.max_fee_per_gas)
            if bal < cost:
                raise ValueError(
                    f"INSUFFICIENT FUNDS on chain {tx.chain_id}: wallet {self._address} has "
                    f"{bal / 10**18:.8f} ETH, needs {cost / 10**18:.8f} ETH for value + max gas."
                )
            sent_hash = self._w3.eth.send_raw_transaction(signed.raw_transaction)
            tx_hash_hex = to_hex(sent_hash)
            receipt = dict(self._w3.eth.wait_for_transaction_receipt(sent_hash, timeout=60))
            broadcast = True
            if receipt.get("status") != 1:
                raise RuntimeError(f"Transaction {tx_hash_hex} was mined but reverted (status 0).")

        return TxResult(
            tx_hash=tx_hash_hex,
            raw_transaction_hex=to_hex(signed.raw_transaction),
            receipt=receipt,
            broadcast=broadcast,
            wallet_summary=summary,
        )

    def sign_typed_data(self, typed_data: dict[str, Any], approval: ApprovalRecord) -> str:
        raise NotImplementedError("EIP-712 typed-data signing is not supported by this signer.")


class Eip1193Adapter(BaseWalletAdapter):
    """
    Browser wallet adapter stub (MetaMask, Rabby). Signing would be delegated to the
    user's browser wallet extension; not implemented in this CLI build.
    """
    def __init__(self, wallet_address: str):
        self._address = to_checksum_address(wallet_address)

    def get_address(self) -> str:
        return self._address

    def sign_transaction(self, tx: UnsignedTx, approval: ApprovalRecord) -> TxResult:
        raise NotImplementedError("Eip1193Adapter delegates to browser window.ethereum")

    def sign_typed_data(self, typed_data: dict[str, Any], approval: ApprovalRecord) -> str:
        raise NotImplementedError("Eip1193Adapter delegates to browser window.ethereum")


def create_local_test_signer(
    rpc_url: str = "http://127.0.0.1:8545",
    network: str = "anvil",
    configured_address: Optional[str] = None,
    confirm: Optional[Callable[[str], bool]] = None,
    broadcast: bool = True,
) -> LocalKeystoreSigner:
    """
    Signer factory. Key material is read here and nowhere else (Invariant I1).
      anvil:   PRIVATE_KEY env var if set, else an account derived from Anvil's dev seed phrase.
      sepolia: SEPOLIA_PRIVATE_KEY env var; otherwise an address-only signer that can
               preview but never sign. The public Anvil key is NEVER used off Anvil.
    """
    if network == "sepolia":
        env_key = os.environ.get("SEPOLIA_PRIVATE_KEY")
    else:
        env_key = os.environ.get("PRIVATE_KEY")
    if env_key:
        key_str = env_key.strip()
        if not key_str.startswith("0x") and len(key_str) == 64:
            key_str = f"0x{key_str}"
        return LocalKeystoreSigner(private_key=key_str, rpc_url=rpc_url, confirm=confirm, broadcast=broadcast)

    if network == "anvil":
        return LocalKeystoreSigner(private_key=_anvil_dev_key(), rpc_url=rpc_url, confirm=confirm, broadcast=broadcast)

    if configured_address:
        return LocalKeystoreSigner(override_address=configured_address, rpc_url=rpc_url, confirm=confirm, broadcast=broadcast)
    raise ValueError(f"No signer available for network '{network}': set SEPOLIA_PRIVATE_KEY or wallet.address.")
