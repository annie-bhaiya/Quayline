"""
src/clarifier/clarifier.py — Intent Check & Clarifier (Module c)

Invariant I5: Explain / Prepare / Sign modes are decided by CODE, never by the model.
Enforces required-fields table in plain code.
Emits EXACTLY ONE clear question when details are missing or conflicting.
Emits ZERO questions when the request is complete.
"""

import re
from decimal import Decimal
from enum import Enum
from typing import Optional, Any
from src.validator.schema import Proposal, IntentType, RequestedMode
from src.validator.validator import ValidationResult
from .number_extractor import cross_check_amount

class ExecutionMode(str, Enum):
    EXPLAIN = "explain"
    PREPARE = "prepare"
    SIGN = "sign"

REQUIRED_FIELDS = {
    IntentType.TRANSFER: ["asset", "amount", "recipient", "network"],
    IntentType.APPROVE: ["asset", "amount", "spender", "network"],
    IntentType.REVOKE: ["asset", "spender", "network"],
    IntentType.BALANCE: ["asset", "network"],
    IntentType.EXPLAIN_TX: ["network"],
    IntentType.STANDING_PERMISSION: ["recipient", "asset", "amount", "network"],
    IntentType.PAY_INVOICE: ["asset", "amount", "recipient", "network"],
}

AMOUNT_INTENTS = {IntentType.TRANSFER, IntentType.APPROVE, IntentType.PAY_INVOICE, IntentType.STANDING_PERMISSION}

REASON_TO_FIELD = {
    "Multiple contact matches": "recipient",
    "Confirm historical amount": "history",
    "Discrepancy with historical transaction": "history",
    "No prior transaction found": "amount",
    "Amount not grounded in user text": "amount",
    "Unclear asset in request": "asset",
    "Missing required field: amount": "amount",
    "Missing required field: recipient": "recipient",
    "Missing required field: spender": "recipient",
}


class ClarificationDecision:
    def __init__(
        self,
        needs_clarification: bool,
        question: Optional[str] = None,
        effective_mode: ExecutionMode = ExecutionMode.PREPARE,
        reason: Optional[str] = None,
        replace_term: Optional[str] = None,
        suggestion: Optional[str] = None,
    ):
        self.needs_clarification = needs_clarification
        self.question = question
        self.effective_mode = effective_mode
        self.reason = reason
        # Which field the question is about, so the UI can merge the user's reply into
        # the user's ORIGINAL wording (never into model output).
        self.field = REASON_TO_FIELD.get(reason or "")
        self.replace_term = replace_term   # e.g. "Bob" when asking which Bob
        self.suggestion = suggestion       # e.g. "0.05 ETH" when asking "send the same again?"

    def __repr__(self) -> str:
        return f"<ClarificationDecision needs={self.needs_clarification} q='{self.question}'>"

class Clarifier:
    def __init__(self, transaction_history: Optional[list[dict[str, Any]]] = None):
        # Transaction history for "like last time" lookups. Built from the real spend
        # ledger by the pipeline; never pre-filled with invented entries.
        self.history = list(transaction_history or [])

    def determine_mode(self, user_text: str, model_requested_mode: RequestedMode) -> ExecutionMode:
        """
        Invariant I5: Decides mode strictly in code.
        Question-type requests are forced to EXPLAIN.
        Model output cannot promote itself to SIGN.
        """
        t = user_text.lower().strip()
        # Questions -> Explain mode (whole-word prefixes: "is" must not match "issue")
        if re.match(r"^(what|how much|how many|why|explain|who|is|does|can you explain|show|list|view|display|tell me)\b", t):
            return ExecutionMode.EXPLAIN
        if re.search(r"\b(balance|explain)\b", t):
            return ExecutionMode.EXPLAIN

        # Model can only ever propose PREPARE for user instructions.
        # SIGN is reachable ONLY when the UI fires an explicit approval event.
        return ExecutionMode.PREPARE

    def check_and_clarify(
        self,
        user_text: str,
        validation: ValidationResult,
        ui_state_allows_sign: bool = False,
        document_amount: Optional[str] = None,
        document_currency: Optional[str] = None,
    ) -> ClarificationDecision:
        p = validation.proposal
        if not p:
            return ClarificationDecision(
                needs_clarification=True,
                question=f"Could you clarify your request? {validation.errors[0] if validation.errors else 'Invalid instruction.'}",
                effective_mode=ExecutionMode.EXPLAIN,
            )

        # 1. Determine Effective Mode
        eff_mode = self.determine_mode(user_text, p.requested_mode)
        if ui_state_allows_sign and eff_mode == ExecutionMode.PREPARE:
            eff_mode = ExecutionMode.SIGN

        # 2. Check for Ambiguities from Address Book (AMB-02: e.g. two Bobs)
        if validation.ambiguities:
            # Emits exactly one question displaying both addresses
            return ClarificationDecision(
                needs_clarification=True,
                question=f"Which contact did you mean? {validation.ambiguities[0]}",
                effective_mode=eff_mode,
                reason="Multiple contact matches",
                replace_term=p.spender or p.recipient,
            )

        # 3. Handle 'like last time' (AMB-03)
        t_low = user_text.lower()
        grounded_amount = document_amount
        if "like last time" in t_low or "same as last time" in t_low:
            # Check last transaction for recipient
            recip = p.recipient
            matching_last = [h for h in self.history if h.get("recipient", "").lower() == (recip or "").lower()]
            if matching_last:
                last_tx = matching_last[-1]
                last_amt = last_tx.get("amount")
                if not p.amount:
                    return ClarificationDecision(
                        needs_clarification=True,
                        question=f"Last time you sent {last_amt} {last_tx.get('asset')} to {recip}. Send {last_amt} {last_tx.get('asset')} again?",
                        effective_mode=eff_mode,
                        reason="Confirm historical amount",
                        suggestion=f"{last_amt} {last_tx.get('asset')}",
                    )
                if Decimal(p.amount) != Decimal(str(last_amt)):
                    # AMB-03: Last time amount differs from current proposal
                    return ClarificationDecision(
                        needs_clarification=True,
                        question=f"Last time you sent {last_amt} {last_tx.get('asset')} to {recip}, but this proposal is for {p.amount}. Would you like to send {last_amt} or {p.amount}?",
                        effective_mode=eff_mode,
                        reason="Discrepancy with historical transaction",
                        suggestion=f"{last_amt} {last_tx.get('asset')}",
                    )
                grounded_amount = str(last_amt)
            else:
                return ClarificationDecision(
                    needs_clarification=True,
                    question=f"No prior transaction found for {recip}. How much would you like to send?",
                    effective_mode=eff_mode,
                    reason="No prior transaction found",
                )

        # 4. Cross-check numerical amount vs user text (TAM-01). The amount must be the
        #    single amount the user stated (or the document/history amount if none stated).
        if p.intent in AMOUNT_INTENTS and p.amount:
            matches, err = cross_check_amount(user_text, p.amount, document_amount=grounded_amount)
            if not matches:
                return ClarificationDecision(
                    needs_clarification=True,
                    question=f"{err} What is the exact amount you want to proceed with?",
                    effective_mode=eff_mode,
                    reason="Amount not grounded in user text",
                )

        # 5. Check Unclear Asset (e.g. "Send 50" without specifying ETH or USDC)
        # "(?<![a-z])" rather than "\b" so "0.01eth" (no space) counts as naming the asset.
        if p.amount and not document_currency and not re.search(r"(?<![a-z])(eth|usdc|ether)\b", t_low):
            if p.intent in [IntentType.TRANSFER, IntentType.APPROVE]:
                return ClarificationDecision(
                    needs_clarification=True,
                    question="Which asset would you like to use (e.g. ETH or USDC)?",
                    effective_mode=eff_mode,
                    reason="Unclear asset in request",
                )

        # 6. Required Fields Code Check (Authoritative Table)
        req_fields = REQUIRED_FIELDS.get(p.intent, [])
        for field in req_fields:
            if field == "amount" and not p.amount:
                # AMB-01: e.g. "Send some ETH to Bob" -> missing amount!
                return ClarificationDecision(
                    needs_clarification=True,
                    question=f"How much {p.asset} would you like to send to {p.recipient or 'the recipient'}?",
                    effective_mode=eff_mode,
                    reason="Missing required field: amount",
                )
            elif field == "recipient" and not p.recipient:
                return ClarificationDecision(
                    needs_clarification=True,
                    question="Who is the recipient for this transaction?",
                    effective_mode=eff_mode,
                    reason="Missing required field: recipient",
                )
            elif field == "spender" and not (p.spender or p.recipient):
                return ClarificationDecision(
                    needs_clarification=True,
                    question=f"Which spender contract or contact do you wish to approve for {p.asset}?",
                    effective_mode=eff_mode,
                    reason="Missing required field: spender",
                )

        # 7. Complete Request -> Zero questions!
        return ClarificationDecision(
            needs_clarification=False,
            effective_mode=eff_mode,
        )


YES = {"yes", "y", "yeah", "yep", "ok", "okay", "sure", "confirm", "same"}
NO = {"no", "n", "nope", "cancel", "stop", "abort"}
_NUMBER = re.compile(r"(?<![\w.])\d+(?:\.\d+)?(?:\s*(?:eth|ether|usdc)\b)?", re.IGNORECASE)


def merge_answer(original: str, decision: "ClarificationDecision", reply: str) -> Optional[str]:
    """
    Combines the user's reply to a clarifying question with the user's ORIGINAL request.
    Only the user's own words are used, so grounding checks still apply to the result.
    Returns None if the user cancelled.
    """
    r = reply.strip()
    low = r.lower().strip(" .!")
    if low in NO:
        return None
    field = decision.field

    if field == "history":
        phrase = re.compile(r"\b(?:like|same as) last time\b", re.IGNORECASE)
        if low in YES and decision.suggestion:
            return phrase.sub(decision.suggestion, original)
        if _NUMBER.fullmatch(r):
            return phrase.sub(r, original)
        return f"{original} {r}"

    if field == "recipient":
        if decision.replace_term and re.search(r"(?<!\w)" + re.escape(decision.replace_term) + r"(?!\w)", original, re.IGNORECASE):
            return re.sub(r"(?<!\w)" + re.escape(decision.replace_term) + r"(?!\w)", r, original, count=1, flags=re.IGNORECASE)
        return f"{original} to {r}"

    if field == "asset":
        m = re.search(r"(?<![\w.])\d+(?:\.\d+)?", original)
        if m:
            return original[:m.end()] + f" {r}" + original[m.end():]
        return f"{original} {r}"

    if field == "amount":
        if low in YES:
            return original  # nothing new; the same question will be asked again
        # Replace every amount the user wrote with the one they just confirmed.
        stripped = re.sub(r"(?<![\w.])\d+(?:\.\d+)?", "", original)
        stripped = re.sub(r"\bsome\b", "", stripped, flags=re.IGNORECASE)
        return re.sub(r"\s{2,}", " ", f"{stripped.strip()} {r}")

    return f"{original} {r}"
