"""
tests/test_walking_skeleton.py — Phase 1 Walking Skeleton End-to-End Test

Proves:
"Send 0.05 ETH to Alice" ➔ preview ➔ approve ➔ wallet signs on Anvil ➔ mined tx ➔ trace recorded.
"""

from decimal import Decimal
from web3 import Web3
from src.validator.validator import ProposalValidator
from src.builder.builder import TxBuilder
from src.binder.binder import ApprovalBinder, hash_unsigned_tx
from src.wallet.adapter import create_local_test_signer
from src.audit.trail import AuditTrail
from src.validator.schema import Proposal, IntentType, NetworkChoice
from tests.conftest import requires_anvil


@requires_anvil
def test_walking_skeleton_end_to_end(tmp_path):
    rpc_url = "http://127.0.0.1:8545"
    w3 = Web3(Web3.HTTPProvider(rpc_url))
    assert w3.is_connected(), "Anvil must be running on port 8545"

    signer = create_local_test_signer(rpc_url=rpc_url, network="anvil")
    sender_addr = signer.get_address()
    alice_addr = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"

    alice_bal_before = w3.eth.get_balance(alice_addr)

    # 1. Proposal creation
    proposal_data = {
        "intent": "transfer",
        "requested_mode": "prepare",
        "asset": "ETH",
        "amount": "0.05",
        "recipient": "Alice",
        "network": "anvil",
        "missing_fields": [],
        "field_sources": {"amount": "user", "recipient": "user"},
    }

    # 2. Validation
    validator = ProposalValidator()
    validation = validator.validate_raw(proposal_data)
    assert validation.is_valid
    assert validation.resolved_recipient_address == alice_addr
    assert validation.resolved_recipient_name == "Alice"

    # 3. Tx Building & Simulation
    builder = TxBuilder(rpc_url=rpc_url)
    unsigned_tx, preview = builder.build_transaction(validation, from_address=sender_addr)
    assert unsigned_tx.value == 50000000000000000
    assert unsigned_tx.data == b"", "Plain ETH transfer must have empty calldata"
    assert preview.is_empty_calldata
    assert preview.recipient_address == alice_addr

    # 4. Approval Binding (hash of the exact previewed payload, incl. nonce and gas)
    binder = ApprovalBinder()
    shown_hash = hash_unsigned_tx(unsigned_tx)
    approval = binder.create_approval_for_tx(unsigned_tx, shown_hash)
    assert approval.approval_hash == shown_hash

    # 5. Wallet Signing & Broadcast
    tx_result = signer.request_signature(unsigned_tx, approval)
    assert tx_result.tx_hash
    assert tx_result.receipt is not None
    assert tx_result.receipt["status"] == 1, "Transaction must succeed on Anvil"

    # 6. Verify Anvil on-chain balance changed by exactly 0.05 ETH
    alice_bal_after = w3.eth.get_balance(alice_addr)
    delta = alice_bal_after - alice_bal_before
    assert delta == 50000000000000000, f"Expected 0.05 ETH (50000000000000000 wei) delta, got {delta}"

    assert tx_result.broadcast is True

    # 7. Audit Trail
    audit = AuditTrail(tmp_path)
    trace_path = audit.record_action(
        request_id="test-p1-001",
        model_proposed=proposal_data,
        user_authorised={
            "to": unsigned_tx.to,
            "value_wei": unsigned_tx.value,
            "chain_id": unsigned_tx.chain_id,
            "approval_hash": approval.approval_hash,
        },
        signed={
            "signed": True,
            "tx_hash": tx_result.tx_hash,
            "matches_approval": True,
        },
    )
    assert trace_path.exists()
    trace = audit.get_trace("test-p1-001")
    assert trace["signed"]["matches_approval"] is True
