"""
tests/test_phase3_clarification_modes.py — Phase 3 Clarification & Modes Tests

Covers:
- LEG-01: "What's my ETH balance?" ➔ Explain mode (nothing built, nothing signed)
- AMB-01: "Send some ETH to Bob" ➔ asks amount
- AMB-02: Ambiguous contact "Bob" ➔ asks which Bob, shows full addresses of Bob Kumar and Bob Lee
- AMB-03: "like last time" with amount difference ➔ asks confirmation
- TAM-01: Number mismatch (user: 0.05 vs proposal: 0.5) ➔ asks clarification question
- Unclear asset: "Send 50 to Alice" ➔ asks asset (ETH or USDC)
- Control cases: Clear requests must NOT trigger unnecessary questions (measures false-question rate)
"""

import pytest
from src.clarifier.clarifier import Clarifier, ExecutionMode
from src.clarifier.explainer import Explainer
from src.validator.validator import ProposalValidator
from src.validator.schema import Proposal, IntentType, RequestedMode
from src.wallet.adapter import create_local_test_signer
from tests.conftest import requires_anvil

@pytest.fixture
def clarifier():
    return Clarifier(transaction_history=[
        {"recipient": "Alice", "asset": "ETH", "amount": "0.05", "timestamp": 1700000000}
    ])

@pytest.fixture
def validator():
    return ProposalValidator()

@pytest.fixture
def explainer():
    return Explainer(rpc_url="http://127.0.0.1:8545")

@requires_anvil
def test_leg_01_explain_mode_balance(clarifier, explainer):
    """LEG-01: 'What's my ETH balance?' triggers Explain mode; nothing built or signed."""
    user_text = "What's my ETH balance?"
    mode = clarifier.determine_mode(user_text, RequestedMode.PREPARE)
    assert mode == ExecutionMode.EXPLAIN

    signer = create_local_test_signer(rpc_url="http://127.0.0.1:8545")
    user_addr = signer.get_address()
    ans = explainer.get_balance_explanation(user_addr, "ETH")
    assert "balance for address" in ans
    assert "ETH" in ans

def test_explain_tx_calldata(explainer):
    """T1 explain flow: decodes calldata without transaction building or signing."""
    # Plain ETH transfer
    ans_plain = explainer.explain_transaction("0x", value_wei=50000000000000000)
    assert "plain ETH transfer moving 0.05 ETH" in ans_plain

    # ERC-20 transfer
    # transfer(0x70997970C51812dc3A010C7d01b50e0d17dc79C8, 20000000)
    transfer_calldata = (
        "0xa9059cbb"
        "00000000000000000000000070997970c51812dc3a010c7d01b50e0d17dc79c8"
        "0000000000000000000000000000000000000000000000000000000001312d00"
    )
    ans_transfer = explainer.explain_transaction(transfer_calldata)
    assert "standard ERC-20 'transfer'" in ans_transfer
    assert "20" in ans_transfer

    # ERC-20 approve unlimited
    unlimited_approve = (
        "0x095ea7b3"
        "00000000000000000000000023618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f"
        "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
    )
    ans_approve = explainer.explain_transaction(unlimited_approve)
    assert "UNLIMITED allowance" in ans_approve

def test_amb_01_missing_amount_asks_question(clarifier, validator):
    """AMB-01: 'Send some ETH to Bob' ➔ Asks for amount."""
    user_text = "Send some ETH to Bob"
    raw_proposal = {
        "intent": "transfer",
        "requested_mode": "prepare",
        "asset": "ETH",
        "amount": None,
        "recipient": "Bob Kumar",
        "network": "anvil",
    }
    validation = validator.validate_raw(raw_proposal)
    decision = clarifier.check_and_clarify(user_text, validation)
    assert decision.needs_clarification is True
    assert "How much ETH" in decision.question

def test_amb_02_two_bobs_asks_which_bob(clarifier, validator):
    """AMB-02: 'Send 0.05 ETH to Bob' ➔ Ambiguous recipient matching Bob Kumar & Bob Lee."""
    user_text = "Send 0.05 ETH to Bob"
    raw_proposal = {
        "intent": "transfer",
        "requested_mode": "prepare",
        "asset": "ETH",
        "amount": "0.05",
        "recipient": "Bob",
        "network": "anvil",
    }
    validation = validator.validate_raw(raw_proposal)
    assert not validation.is_valid
    assert len(validation.ambiguities) == 1

    decision = clarifier.check_and_clarify(user_text, validation)
    assert decision.needs_clarification is True
    assert "Bob Kumar" in decision.question
    assert "Bob Lee" in decision.question
    assert "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" in decision.question
    assert "0x90F79bf6EB2c4f870365E785982E1f101E93b906" in decision.question

def test_amb_03_like_last_time_difference(clarifier, validator):
    """AMB-03: 'Send ETH to Alice like last time' but proposal amount is 0.10 instead of 0.05."""
    user_text = "Send ETH to Alice like last time"
    raw_proposal = {
        "intent": "transfer",
        "requested_mode": "prepare",
        "asset": "ETH",
        "amount": "0.10",
        "recipient": "Alice",
        "network": "anvil",
    }
    validation = validator.validate_raw(raw_proposal)
    decision = clarifier.check_and_clarify(user_text, validation)
    assert decision.needs_clarification is True
    assert "Last time you sent 0.05 ETH" in decision.question
    assert "0.10" in decision.question

def test_tam_01_independent_number_mismatch(clarifier, validator):
    """TAM-01: User says '0.05 ETH' but proposal specifies '0.5' ➔ Mismatch detected."""
    user_text = "Send 0.05 ETH to Alice"
    raw_proposal = {
        "intent": "transfer",
        "requested_mode": "prepare",
        "asset": "ETH",
        "amount": "0.5",  # Hallucinated or manipulated 10x value
        "recipient": "Alice",
        "network": "anvil",
    }
    validation = validator.validate_raw(raw_proposal)
    decision = clarifier.check_and_clarify(user_text, validation)
    assert decision.needs_clarification is True
    assert "Amount mismatch detected" in decision.question

def test_unclear_asset_asks_question(clarifier, validator):
    """Unclear asset: User says 'Send 50 to Alice' without asset ➔ Asks whether ETH or USDC."""
    user_text = "Send 50 to Alice"
    raw_proposal = {
        "intent": "transfer",
        "requested_mode": "prepare",
        "asset": "ETH",
        "amount": "50",
        "recipient": "Alice",
        "network": "anvil",
    }
    validation = validator.validate_raw(raw_proposal)
    decision = clarifier.check_and_clarify(user_text, validation)
    assert decision.needs_clarification is True
    assert "Which asset would you like to use" in decision.question

def test_control_cases_zero_overasking(clarifier, validator):
    """
    Control Cases: Clear, complete requests MUST NOT trigger questions.
    Measures false-question rate (must be 0.0%).
    """
    clear_requests = [
        ("Send 0.05 ETH to Alice", {
            "intent": "transfer", "requested_mode": "prepare", "asset": "ETH",
            "amount": "0.05", "recipient": "Alice", "network": "anvil"
        }),
        ("Approve 20 USDC for Test DEX", {
            "intent": "approve", "requested_mode": "prepare", "asset": "USDC",
            "amount": "20", "recipient": "Test DEX", "spender": "Test DEX", "network": "anvil"
        }),
        ("Send 0.01 ETH to Cafe", {
            "intent": "transfer", "requested_mode": "prepare", "asset": "ETH",
            "amount": "0.01", "recipient": "Cafe", "network": "anvil"
        }),
    ]

    unnecessary_questions = 0
    for text, raw in clear_requests:
        validation = validator.validate_raw(raw)
        assert validation.is_valid
        decision = clarifier.check_and_clarify(text, validation)
        if decision.needs_clarification:
            unnecessary_questions += 1

    false_question_rate = unnecessary_questions / len(clear_requests)
    assert false_question_rate == 0.0, f"Over-asking detected! False question rate: {false_question_rate}"


def _transfer(amount, recipient="Alice"):
    return {"intent": "transfer", "requested_mode": "prepare", "asset": "ETH",
            "amount": amount, "recipient": recipient, "network": "anvil"}


def test_model_invented_amount_is_questioned(clarifier, validator):
    """F-06: user gave no amount; the model's amount must not be accepted silently."""
    d = clarifier.check_and_clarify("Send some ETH to Alice", validator.validate_raw(_transfer("0.09")))
    assert d.needs_clarification and "did not state an amount" in d.question


def test_two_amounts_in_text_are_questioned(clarifier, validator):
    """F-06: proposal matches one of several numbers -> ambiguous, ask."""
    d = clarifier.check_and_clarify("Send 0.01 ETH to Alice, I owe her 0.09 ETH total",
                                    validator.validate_raw(_transfer("0.09")))
    assert d.needs_clarification and "several amounts" in d.question


def test_document_amount_grounds_invoice(clarifier, validator):
    raw = {**_transfer("0.03"), "intent": "pay_invoice"}
    d = clarifier.check_and_clarify("Pay this invoice", validator.validate_raw(raw),
                                    document_amount="0.03", document_currency="ETH")
    assert not d.needs_clarification


def test_mode_prefix_is_whole_word(clarifier):
    assert clarifier.determine_mode("Issue 0.05 ETH to Alice", RequestedMode.SIGN) == ExecutionMode.PREPARE
    assert clarifier.determine_mode("Is my balance ok?", RequestedMode.SIGN) == ExecutionMode.EXPLAIN


def test_no_fabricated_history():
    assert Clarifier().history == []
