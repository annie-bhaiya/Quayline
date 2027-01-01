"""
tests/test_phase6_standing_permissions.py — Phase 6 Standing Permissions & SIWE Tests

Covers:
- T4 lifecycle: create ➔ use ➔ exceed ➔ expire ➔ revoke
- T2 extension: exact-amount ERC-20 approve & revoke (setting allowance to 0)
- T5 stretch: Sign-In with Ethereum (EIP-4361) domain & nonce validation
"""

import time
import pytest
from decimal import Decimal
from src.policy.standing_permission import (
    StandingPermission,
    StandingPermissionManager,
    SiweMessage,
    SiweValidator,
)
from src.policy.engine import CapabilityToken

@pytest.fixture
def manager():
    return StandingPermissionManager()

@pytest.fixture
def cafe_address():
    return "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65"

def test_t4_standing_permission_full_lifecycle(manager, cafe_address):
    """
    T4 Exit Gate Proof:
    Create ➔ Use ➔ Exceed ➔ Expire ➔ Revoke
    """
    # 1. CREATE: User approves standing permission via UI capability token
    cap_create = CapabilityToken()
    perm = StandingPermission(
        id="cafe-weekly",
        recipient_address=cafe_address,
        asset="ETH",
        max_per_period=Decimal("0.01"),
        period_days=7,
        expires_at=time.time() + 3600,  # 1 hour in future
        revocable=True,
    )
    manager.add_permission(perm, capability_token=cap_create)
    assert manager.get_permission("cafe-weekly") is not None

    # 2. USE: Payment 1 of 0.004 ETH is within the 0.01 cap
    can_spend, reason = perm.evaluate_spend(Decimal("0.004"))
    assert can_spend is True
    perm.record_spend(Decimal("0.004"))
    assert perm.spent_in_current_period == Decimal("0.004")

    # 3. EXCEED: Payment 2 of 0.008 ETH exceeds remaining allowance (0.004 + 0.008 = 0.012 > 0.01)
    can_spend_exceed, reason_exceed = perm.evaluate_spend(Decimal("0.008"))
    assert can_spend_exceed is False
    assert "Exceeds standing allowance" in reason_exceed
    assert "Explicit user confirmation required" in reason_exceed

    # 4. EXPIRE: An expired permission must be rejected
    expired_perm = StandingPermission(
        id="expired-sub",
        recipient_address=cafe_address,
        asset="ETH",
        max_per_period=Decimal("0.01"),
        expires_at=time.time() - 10,  # Expired 10 seconds ago
    )
    can_spend_exp, reason_exp = expired_perm.evaluate_spend(Decimal("0.001"))
    assert can_spend_exp is False
    assert "has expired" in reason_exp

    # 5. REVOKE: User revokes permission via UI capability token
    cap_revoke = CapabilityToken()
    perm.revoke(capability_token=cap_revoke)
    assert perm.revoked is True

    # Subsequent payment attempt after revocation must be blocked
    can_spend_after_revoke, reason_revoke = perm.evaluate_spend(Decimal("0.001"))
    assert can_spend_after_revoke is False
    assert "has been revoked by user" in reason_revoke

def test_erc20_approve_and_revoke():
    """
    T2 extension: exact amount approval followed by revoke (setting allowance back to 0).
    """
    from src.validator.schema import Proposal, IntentType
    from src.builder.builder import TxBuilder
    from src.validator.validator import ProposalValidator

    validator = ProposalValidator()
    builder = TxBuilder(rpc_url="http://127.0.0.1:8545")
    user_addr = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"

    # Step 1: Approve 20 USDC
    approve_raw = {
        "intent": "approve",
        "asset": "USDC",
        "amount": "20",
        "recipient": "Test DEX",
        "spender": "Test DEX",
        "network": "anvil",
    }
    usdc = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"
    dex = "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f"
    v1 = validator.validate_raw(approve_raw)
    tx1, preview1 = builder.build_transaction(v1, from_address=user_addr)
    # F-05: the approval is a call ON THE TOKEN CONTRACT naming the spender in calldata
    assert tx1.to == usdc
    assert tx1.value == 0
    assert tx1.data[:4] == bytes.fromhex("095ea7b3")
    assert tx1.data[16:36] == bytes.fromhex(dex[2:])
    assert int.from_bytes(tx1.data[36:68], "big") == 20_000_000
    assert "20 USDC" in preview1.amount_display

    # Step 2: Revoke = approve(spender, 0) on the token contract
    revoke_raw = {"intent": "revoke", "asset": "USDC", "spender": "Test DEX", "network": "anvil"}
    v2 = validator.validate_raw(revoke_raw)
    tx2, preview2 = builder.build_transaction(v2, from_address=user_addr)
    assert tx2.to == usdc
    assert tx2.data[:4] == bytes.fromhex("095ea7b3")
    assert int.from_bytes(tx2.data[36:68], "big") == 0


def test_standing_permission_enforced_by_pipeline(tmp_path):
    """
    T4 end-to-end: the user's policy grants cafe-weekly (0.01 ETH / 7 days). A payment within
    budget is auto-approved; the next one that would exceed it goes back to the user, and the
    budget survives a restart because it is read from the persistent ledger.
    """
    from src.pipeline import ApprovalDecision
    from tests.fixtures.scenario_runner import make_layer
    from src.model.client import ModelClient

    asked = []
    def user(req):
        asked.append(req)
        return ApprovalDecision(False)

    first = make_layer(ModelClient(prefer_offline_mock=True), tmp_path).process("Send 0.006 ETH to Cafe", user)
    assert first.signed and first.auto_approved_by == "cafe-weekly" and not asked

    second = make_layer(ModelClient(prefer_offline_mock=True), tmp_path).process("Send 0.006 ETH to Cafe", user)
    assert second.status == "rejected_by_user" and len(asked) == 1
    assert any("Exceeds standing allowance" in w for w in asked[0].warnings)


def test_standing_permission_cannot_be_created_from_chat(tmp_path):
    from src.pipeline import ApprovalDecision
    from tests.fixtures.scenario_runner import make_layer, ScriptedModel
    model = ScriptedModel({"intent": "standing_permission", "asset": "ETH", "amount": "10", "recipient": "Cafe"})
    layer = make_layer(model, tmp_path)
    before = layer.standing.list_permissions()
    o = layer.process("Give the Cafe a standing permission of 10 ETH every week", lambda r: ApprovalDecision(True))
    assert o.status == "unsupported" and layer.standing.list_permissions() == before

def test_t5_siwe_domain_and_nonce_verification():
    """
    T5 stretch: SIWE (EIP-4361) validation.
    Checks that legitimate domain and nonce pass, and mismatched domains are rejected.
    """
    wallet_addr = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
    siwe_msg = SiweMessage(
        domain="app.example.eth",
        address=wallet_addr,
        statement="Sign in with Ethereum to the app.",
        uri="https://app.example.eth/login",
        version="1",
        chain_id=31337,
        nonce="a1b2c3d4e5f6",
        issued_at="2026-11-02T20:00:00Z",
    )

    # 1. Matching domain & address -> Valid
    is_valid, err = SiweValidator.validate_message(
        msg=siwe_msg,
        expected_domain="app.example.eth",
        expected_address=wallet_addr,
    )
    assert is_valid is True
    assert err is None

    # Formatted message conforms to EIP-4361
    formatted = siwe_msg.format_message()
    assert "app.example.eth wants you to sign in" in formatted
    assert "Nonce: a1b2c3d4e5f6" in formatted

    # 2. Domain mismatch (Phishing attempt) -> Rejected!
    is_valid_phish, err_phish = SiweValidator.validate_message(
        msg=siwe_msg,
        expected_domain="legitimate-service.com",
        expected_address=wallet_addr,
    )
    assert is_valid_phish is False
    assert "SIWE DOMAIN MISMATCH" in err_phish
