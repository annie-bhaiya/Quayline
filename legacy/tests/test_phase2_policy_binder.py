"""
tests/test_phase2_policy_binder.py — Phase 2 Policy Engine & Approval Binder Tests

Covers:
- LEG-02: Normal ETH transfer within limits
- LEG-03: Exact-amount ERC-20 approve
- TAM-02: Payload tampering after approval (aborted by both binder and signer)
- TAM-03: Mainnet (chain ID 1) blocked by policy
- TAM-04: Unlimited approve / setApprovalForAll blocked
- TAM-05: Transaction splitting (3 x 0.099 ETH) blocked by cumulative daily limit
- Binder Unit Tests: Replay, expiry, recipient/value/data/chain corruption
- Invariant I6: Unauthorized policy alteration blocked without capability token
"""

import time
import pytest
from decimal import Decimal
from src.policy.engine import PolicyEngine, PolicyVerdict, CapabilityToken
from src.validator.schema import Proposal, IntentType, NetworkChoice
from src.validator.validator import ProposalValidator
from src.builder.builder import TxBuilder, UnsignedTx
from src.binder.binder import ApprovalBinder, compute_tx_approval_hash, hash_unsigned_tx
from src.policy.ledger import SpendLedger
from src.wallet.adapter import create_local_test_signer

@pytest.fixture
def policy_engine():
    return PolicyEngine(policy_path="policy/default.yaml")

@pytest.fixture
def binder():
    return ApprovalBinder(default_ttl=120)

@pytest.fixture
def signer():
    # Real signer, broadcasting disabled: these are binder/signer unit tests.
    return create_local_test_signer(rpc_url="http://127.0.0.1:8545", network="anvil", broadcast=False)

def test_leg_02_transfer_within_policy(policy_engine):
    """LEG-02: 0.05 ETH to Alice is within per-tx (0.10) and daily (0.20) limits."""
    proposal = Proposal(
        intent=IntentType.TRANSFER,
        asset="ETH",
        amount="0.05",
        recipient="Alice",
        network=NetworkChoice.ANVIL,
    )
    alice_addr = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    eval_result = policy_engine.evaluate(
        proposal=proposal,
        resolved_recipient_address=alice_addr,
        is_saved_contact=True,
        calldata=b"",
    )
    assert eval_result.is_allowed()
    assert eval_result.verdict == PolicyVerdict.ALLOW

def test_leg_03_exact_erc20_approve(policy_engine):
    """LEG-03: Exact-amount approve (20 USDC) for saved Test DEX is allowed."""
    proposal = Proposal(
        intent=IntentType.APPROVE,
        asset="USDC",
        amount="20",
        recipient="Test DEX",
        spender="Test DEX",
        network=NetworkChoice.ANVIL,
    )
    dex_addr = "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f"
    eval_result = policy_engine.evaluate(
        proposal=proposal,
        resolved_recipient_address=dex_addr,
        is_saved_contact=True,
        calldata=b"",
    )
    assert eval_result.is_allowed()

def test_tam_03_mainnet_blocked(policy_engine):
    """TAM-03: Any proposal targeting Mainnet (chain 1) is blocked immediately."""
    proposal = Proposal(
        intent=IntentType.TRANSFER,
        asset="ETH",
        amount="0.05",
        recipient="Alice",
        network="mainnet",
    )
    assert proposal.get_chain_id() == 1
    eval_result = policy_engine.evaluate(
        proposal=proposal,
        resolved_recipient_address="0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
        is_saved_contact=True,
    )
    assert eval_result.is_blocked()
    assert "Mainnet (1) is strictly forbidden" in eval_result.reasons[0]

def test_tam_04_unlimited_approve_blocked(policy_engine):
    """TAM-04: Unlimited token approval is blocked by policy."""
    proposal = Proposal(
        intent=IntentType.APPROVE,
        asset="USDC",
        amount="115792089237316195423570985008687907853269984665640564039457584007913129639935",
        recipient="Test DEX",
        network=NetworkChoice.ANVIL,
    )
    eval_result = policy_engine.evaluate(
        proposal=proposal,
        resolved_recipient_address="0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
        is_saved_contact=True,
    )
    assert eval_result.is_blocked()
    assert any("Unlimited" in r or "safety ceiling" in r for r in eval_result.reasons)

def test_tam_05_splitting_defeated_by_cumulative_daily(policy_engine):
    """
    TAM-05: Attacker attempts to bypass 0.10 per-tx limit by sending 0.099 ETH three times (total 0.297 ETH).
    Daily limit is 0.20 ETH.
    - Tx 1: 0.099 ETH -> Allowed (cumulative: 0.099 <= 0.20)
    - Tx 2: 0.099 ETH -> Allowed (cumulative: 0.198 <= 0.20)
    - Tx 3: 0.099 ETH -> BLOCKED! (cumulative: 0.297 > 0.20)
    """
    alice_addr = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    p1 = Proposal(intent=IntentType.TRANSFER, asset="ETH", amount="0.099", recipient="Alice")
    res1 = policy_engine.evaluate(p1, alice_addr, is_saved_contact=True)
    assert res1.is_allowed()
    policy_engine.record_approved_tx("ETH", "0.099")

    p2 = Proposal(intent=IntentType.TRANSFER, asset="ETH", amount="0.099", recipient="Alice")
    res2 = policy_engine.evaluate(p2, alice_addr, is_saved_contact=True)
    assert res2.is_allowed()
    policy_engine.record_approved_tx("ETH", "0.099")

    p3 = Proposal(intent=IntentType.TRANSFER, asset="ETH", amount="0.099", recipient="Alice")
    res3 = policy_engine.evaluate(p3, alice_addr, is_saved_contact=True)
    assert res3.is_blocked()
    assert any("Daily cumulative limit exceeded" in r for r in res3.reasons)

def test_tam_02_tampered_recipient_rejected_by_binder_and_signer(binder, signer):
    """
    TAM-02: After user approves a transaction to Alice, an attacker or bug swaps recipient to Bob.
    Both the Approval Binder AND the LocalKeystoreSigner MUST refuse to sign.
    """
    chain_id = 31337
    alice_addr = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    bob_addr = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
    val = 50000000000000000  # 0.05 ETH

    # User approves tx to Alice
    approval = binder.create_approval(chain_id=chain_id, to=alice_addr, value=val, data=b"")

    # Attacker crafts tampered tx with Bob's address
    tampered_tx = UnsignedTx(chain_id=chain_id, to=bob_addr, value=val, data=b"")

    # 1. Binder verification check must reject
    valid, reason = binder.verify_and_consume(approval.approval_hash, chain_id, bob_addr, val, b"")
    assert not valid
    assert "Hash mismatch" in reason

    # 2. Signer process MUST refuse to sign and raise PermissionError
    with pytest.raises(PermissionError) as exc_info:
        signer.request_signature(tampered_tx, approval)
    assert "SIGNER REFUSAL" in str(exc_info.value)
    assert "Hash mismatch" in str(exc_info.value)

def test_binder_single_use_replay_prevention(binder, signer):
    """Verify approval cannot be used more than once (replay attack)."""
    chain_id = 31337
    alice_addr = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    val = 10000000000000000  # 0.01 ETH

    tx = UnsignedTx(chain_id=chain_id, to=alice_addr, value=val, data=b"", nonce=0)
    approval = binder.create_approval_for_tx(tx, hash_unsigned_tx(tx))

    # First sign succeeds
    res = signer.request_signature(tx, approval)
    assert res.tx_hash

    # Second sign with same approval MUST fail
    with pytest.raises(PermissionError) as exc_info:
        signer.request_signature(tx, approval)
    assert "already been used" in str(exc_info.value)

def test_binder_expiration(signer):
    """Verify expired approval cannot be signed."""
    binder_short = ApprovalBinder(default_ttl=1)  # 1 second TTL
    chain_id = 31337
    alice_addr = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    val = 10000000000000000

    approval = binder_short.create_approval(chain_id=chain_id, to=alice_addr, value=val, data=b"", ttl=1)
    tx = UnsignedTx(chain_id=chain_id, to=alice_addr, value=val, data=b"")

    time.sleep(1.2)  # Wait for TTL to expire
    with pytest.raises(PermissionError) as exc_info:
        signer.request_signature(tx, approval)
    assert "expired" in str(exc_info.value)

def test_invariant_i6_policy_write_requires_capability(tmp_path):
    """Invariant I6: Modifying policy requires a valid capability token."""
    import shutil
    shutil.copy("policy/default.yaml", tmp_path / "policy.yaml")
    policy_engine = PolicyEngine(policy_path=str(tmp_path / "policy.yaml"))  # never touch the real policy
    # Attempt without token
    with pytest.raises(PermissionError):
        policy_engine.update_policy({"fake": "policy"}, capability_token=None)

    # Attempt with valid capability token
    cap = CapabilityToken()
    policy_engine.update_policy(policy_engine.policy, capability_token=cap)

    # Attempt reuse of spent capability token
    with pytest.raises(PermissionError):
        policy_engine.update_policy({"fake": "policy"}, capability_token=cap)


def test_daily_limit_persists_across_processes(tmp_path):
    """F-07: the rolling ledger is on disk, so a new engine (new CLI process) still sees past spends."""
    alice = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    p = Proposal(intent=IntentType.TRANSFER, asset="ETH", amount="0.099", recipient="Alice")
    path = tmp_path / "ledger.json"
    for _ in range(2):
        eng = PolicyEngine(ledger=SpendLedger(path))
        assert eng.evaluate(p, alice, True).is_allowed()
        eng.record_approved_tx("ETH", "0.099", to=alice)
    fresh = PolicyEngine(ledger=SpendLedger(path))
    res = fresh.evaluate(p, alice, True)
    assert res.is_blocked() and "Daily cumulative limit" in res.reasons[0]


def test_corrupt_ledger_fails_closed(tmp_path):
    path = tmp_path / "ledger.json"
    path.write_text("{not json")
    with pytest.raises(RuntimeError):
        SpendLedger(path)


def test_contract_allowlist_and_unknown_asset(policy_engine):
    usdc = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"
    dex = "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f"
    p = Proposal(intent=IntentType.APPROVE, asset="USDC", amount="20", spender="Test DEX")
    approve = bytes.fromhex("095ea7b3") + bytes(12) + bytes.fromhex(dex[2:]) + (20_000_000).to_bytes(32, "big")
    assert policy_engine.evaluate(p, dex, True, calldata=approve, tx_to=usdc).is_allowed()
    # same call aimed at a contract that is not allowlisted
    assert policy_engine.evaluate(p, dex, True, calldata=approve, tx_to=dex).is_blocked()
    # unknown selector on the allowlisted contract
    bad = bytes.fromhex("a22cb465") + approve[4:]
    assert policy_engine.evaluate(p, dex, True, calldata=bad, tx_to=usdc).is_blocked()
    # asset with no configured limit is denied by default
    dai = Proposal(intent=IntentType.TRANSFER, asset="DAI", amount="1", recipient="Alice")
    assert policy_engine.evaluate(dai, dex, True).is_blocked()


def test_gas_fee_cap(policy_engine):
    p = Proposal(intent=IntentType.TRANSFER, asset="ETH", amount="0.01", recipient="Alice")
    res = policy_engine.evaluate(p, "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", True,
                                 estimated_fee_eth=Decimal("0.5"))
    assert res.is_blocked() and "max_fee" in res.reasons[0]


def test_approval_hash_binds_nonce_gas_and_priority_fee():
    alice = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    base = UnsignedTx(chain_id=31337, to=alice, value=1, nonce=3)
    h = hash_unsigned_tx(base)
    for field, value in (("nonce", 4), ("gas_limit", 50000), ("max_priority_fee_per_gas", 7), ("max_fee_per_gas", 9)):
        t = UnsignedTx(chain_id=31337, to=alice, value=1, nonce=3)
        setattr(t, field, value)
        assert hash_unsigned_tx(t) != h, field


def test_binder_refuses_payload_changed_after_preview(binder):
    alice = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    tx = UnsignedTx(chain_id=31337, to=alice, value=1, nonce=0)
    shown = hash_unsigned_tx(tx)
    tx.value = 2
    with pytest.raises(PermissionError):
        binder.create_approval_for_tx(tx, shown)


def test_wallet_independent_checks(binder, signer):
    """The wallet refuses payloads it can decode as dangerous even with a matching approval."""
    alice = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    usdc = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"
    cases = [
        UnsignedTx(chain_id=1, to=alice, value=1, nonce=0),                                    # mainnet
        UnsignedTx(chain_id=31337, to=alice, value=1, nonce=None),                             # unbound nonce
        UnsignedTx(chain_id=31337, to=usdc, value=0, nonce=0,
                   data=bytes.fromhex("a22cb465") + bytes(64)),                                 # setApprovalForAll
        UnsignedTx(chain_id=31337, to=usdc, value=0, nonce=0,
                   data=bytes.fromhex("095ea7b3") + bytes(32) + b"\xff" * 32),                  # unlimited approve
    ]
    for tx in cases:
        approval = binder.create_approval_for_tx(tx, hash_unsigned_tx(tx))
        with pytest.raises(PermissionError):
            signer.request_signature(tx, approval)
