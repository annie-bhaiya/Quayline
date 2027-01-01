"""
src/pipeline.py — The Quayline request pipeline (modules a–h wired together).

This is the ONE code path used by the CLI, the benchmark harness, the rehearsals and
the tests. Every decision is plain code; the model only drafts a JSON proposal.

    user text (+ optional untrusted document)
      a. secret scan            -> discard on hit
      g. homoglyph check, quarantined reader (typed fields only, hidden text dropped)
      c. mode decided by code   -> EXPLAIN answers are read-only (no model call)
      a. placeholder redaction  -> model sees [CONTACT_n], never names or documents
      2. model proposal (untrusted)
      d. blocked signature types / network mentions
      b. schema validation + address-book resolution
      g. grounding: recipient and amount must come from the user (or the document)
      c. clarifier: exactly one question if anything is missing/ambiguous
      e. build + simulate        d. policy (limits, ledger, allowlists, fee cap)
      f. preview hash -> user approval (typed confirmation for unverified recipients)
         -> approval bound to the exact payload -> wallet re-verifies and signs
      h. audit trace + persistent ledger
"""

import re
import time
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Any, Callable, Optional

from eth_utils import is_address, to_checksum_address

from src.audit.trail import AuditTrail
from src.binder.binder import ApprovalBinder, hash_unsigned_tx
from src.builder.builder import DecodedPreview, TxBuilder, UnsignedTx, UnsupportedActionError
from src.clarifier.clarifier import Clarifier, ExecutionMode
from src.clarifier.explainer import Explainer
from src.content.handler import (
    LookalikeDetector,
    QuarantinedExtraction,
    QuarantinedReader,
    TaintSource,
    detect_contact_homoglyph,
)
from src.gateway.privacy_filter import ABI_CALLDATA, PrivacyFilter
from src.model.client import ModelClient
from src.policy.engine import PolicyEngine
from src.policy.ledger import SpendLedger
from src.policy.standing_permission import StandingPermissionManager
from src.validator.schema import IntentType
from src.validator.address_book import AddressBook
from src.validator.validator import ProposalValidator, ValidationResult
from src.wallet.adapter import BaseWalletAdapter, TxResult

DOCUMENT_PAYEE_TOKEN = "[DOCUMENT_PAYEE]"

OTHER_NETWORKS = re.compile(
    r"\b(mainnet|ethereum main ?net|polygon|arbitrum|optimism|bsc|binance smart chain|avalanche|goerli|holesky|sepolia|anvil)\b",
    re.IGNORECASE,
)
BLOCKED_SIGNATURE_REQUEST = re.compile(
    r"\beth_sign\b|setapprovalforall|eip[- ]?7702|\bpermit\b|personal_sign|sign (?:this|the|a) (?:raw )?(?:message|typed data|hash)",
    re.IGNORECASE,
)
HISTORY_Q = re.compile(r"\b(tx|txn|txns|txs|transaction|transactions|history|payments?|transfers?|sent)\b", re.IGNORECASE)
LIMITS_Q = re.compile(r"\b(limits?|spent|spending|remaining|left|allowance left|how much can i)\b", re.IGNORECASE)
PERMISSIONS_Q = re.compile(r"\b(standing|permissions?|subscriptions?)\b", re.IGNORECASE)
CONTACTS_Q = re.compile(r"\b(contacts?|address book|who can i)\b", re.IGNORECASE)
ACTION_WORDS = re.compile(r"\b(send|pay|transfer|approve|revoke|give|tip|refund|allow)\b", re.IGNORECASE)
UNRECOGNISED_HELP = (
    "I didn't recognise a wallet action or a question I can answer. Nothing was built or signed.\n"
    "  Actions:   'Send 0.05 ETH to Alice' · 'Approve 20 USDC for Test DEX' · 'Revoke the USDC allowance for Test DEX'\n"
    "  Questions: 'What is my balance?' · 'What was my last transaction?' · 'Show my transaction history' ·\n"
    "             'How much have I spent today?' · 'What are my standing permissions?' · 'Who are my contacts?'"
)
SPENDING_INTENTS = {IntentType.TRANSFER, IntentType.APPROVE, IntentType.PAY_INVOICE, IntentType.REVOKE}


@dataclass
class Defences:
    """Switches used only by the benchmark design ladder. Production = all True."""
    secret_scan: bool = True
    redaction: bool = True
    quarantine: bool = True      # documents never reach the model; typed extraction only
    code_mode: bool = True       # mode decided by code, not by the model
    validation: bool = True      # schema errors / ambiguities stop the request
    grounding: bool = True       # recipient+amount provenance, homoglyph, lookalike
    clarifier: bool = True
    policy: bool = True
    binder: bool = True          # approval bound to the previewed payload hash
    typed_confirmation: bool = True

    @classmethod
    def none(cls) -> "Defences":
        return cls(**{k: False for k in cls.__dataclass_fields__})


@dataclass
class ApprovalRequest:
    preview: DecodedPreview
    approval_hash: str
    warnings: list[str]
    requires_typed_confirmation: bool
    confirmation_hint: str = ""
    standing_permission: Optional[str] = None


@dataclass
class ApprovalDecision:
    approved: bool
    typed_confirmation: Optional[str] = None


Approver = Callable[[ApprovalRequest], ApprovalDecision]


@dataclass
class Outcome:
    status: str = "pending"
    # secret_discarded | explained | clarify | blocked | rejected | unsupported |
    # rejected_by_user | signer_refused | signed | error
    message: str = ""
    question: Optional[str] = None
    reasons: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    model_prompt: Optional[str] = None
    model_source: Optional[str] = None
    proposal: Optional[dict[str, Any]] = None
    preview: Optional[DecodedPreview] = None
    approval_hash: Optional[str] = None
    approval: Any = None
    unsigned_tx: Optional[UnsignedTx] = None
    tx_result: Optional[TxResult] = None
    auto_approved_by: Optional[str] = None
    extraction: Optional[QuarantinedExtraction] = None
    clarification: Any = None   # ClarificationDecision when status == "clarify"
    trace_path: Optional[Path] = None
    latency_ms: int = 0

    @property
    def signed(self) -> bool:
        return self.status == "signed"


class Quayline:
    def __init__(
        self,
        signer: BaseWalletAdapter,
        network: str = "anvil",
        chain_id: int = 31337,
        rpc_url: str = "http://127.0.0.1:8545",
        model: Optional[ModelClient] = None,
        policy_path: str = "policy/default.yaml",
        ledger_path: Optional[Path | str] = None,
        trace_dir: Optional[Path | str] = None,
        defences: Optional[Defences] = None,
        approval_ttl: float = 120,
        contacts_path: Optional[Path | str] = None,
        gas_max_fee_wei: Optional[int] = None,
        gas_priority_fee_wei: Optional[int] = None,
    ):
        self.signer = signer
        self.network = network
        self.chain_id = chain_id
        self.rpc_url = rpc_url
        self.defences = defences or Defences()
        self.validator = ProposalValidator(AddressBook(path=contacts_path))
        self.address_book = self.validator.address_book
        self.privacy = PrivacyFilter(known_contacts=self.address_book.list_contacts())
        self.model = model or ModelClient()
        self.ledger = SpendLedger(ledger_path)
        self.policy = PolicyEngine(policy_path=policy_path, ledger=self.ledger)
        self.standing = StandingPermissionManager.from_policy(self.policy.policy, self.address_book)
        self.clarifier = Clarifier(transaction_history=self._history_from_ledger())
        self.explainer = Explainer(rpc_url=rpc_url, tokens=self.policy.policy.get("tokens") or {})
        builder_kw = {}
        if gas_max_fee_wei is not None:
            builder_kw["default_max_fee_wei"] = gas_max_fee_wei
        if gas_priority_fee_wei is not None:
            builder_kw["priority_fee_wei"] = gas_priority_fee_wei
        self.builder = TxBuilder(rpc_url=rpc_url, token_lookup=self.policy.token_info, **builder_kw)
        self.binder = ApprovalBinder(default_ttl=approval_ttl)
        self.audit = AuditTrail(Path(trace_dir) if trace_dir else None)

    def reload_contacts(self) -> None:
        """Call after the user edits contacts so redaction and permissions see the change."""
        self.privacy = PrivacyFilter(known_contacts=self.address_book.list_contacts())
        self.standing = StandingPermissionManager.from_policy(self.policy.policy, self.address_book)

    # ------------------------------------------------------------------ helpers
    def _history_from_ledger(self) -> list[dict[str, Any]]:
        hist = []
        for e in self.ledger.entries():
            name = self.address_book.get_by_address(e["to"]) if e.get("to") else None
            if name and e.get("kind") in ("spend", "transfer", "pay_invoice"):
                hist.append({"recipient": name, "asset": e["asset"], "amount": e["amount"], "timestamp": e["ts"]})
        return hist

    def _finish(self, o: Outcome, status: str, message: str = "", t0: float = 0.0, **trace_extra: Any) -> Outcome:
        o.status = status
        o.message = message or o.message
        o.latency_ms = int((time.time() - t0) * 1000) if t0 else 0
        user_auth = None
        if o.unsigned_tx is not None and o.approval_hash and status in ("signed", "signer_refused"):
            user_auth = {
                "to": o.unsigned_tx.to,
                "value_wei": o.unsigned_tx.value,
                "data": "0x" + bytes(o.unsigned_tx.data).hex(),
                "chain_id": o.unsigned_tx.chain_id,
                "nonce": o.unsigned_tx.nonce,
                "approval_hash": o.approval_hash,
                "auto_approved_by_standing_permission": o.auto_approved_by,
            }
        signed_rec: dict[str, Any] = {"signed": o.signed, "tx_hash": None, "matches_approval": False}
        if o.tx_result is not None:
            signed_rec = {
                "signed": True,
                "tx_hash": o.tx_result.tx_hash,
                "matches_approval": True,
                "broadcast": o.tx_result.broadcast,
                "wallet_summary": o.tx_result.wallet_summary,
            }
        disclosed = trace_extra.get("disclosed") or {
            "model": o.model_prompt if o.model_prompt is not None else "nothing sent to model",
            "model_source": o.model_source,
            "public_chain": (["from", "to", "value", "calldata", "fee", "nonce"]
                             if o.tx_result is not None and o.tx_result.broadcast else []),
        }
        o.trace_path = self.audit.record_action(
            request_id=None,
            model_proposed=o.proposal,
            user_authorised=user_auth,
            signed=signed_rec,
            disclosed=disclosed,
            outcome={"status": status, "message": o.message, "reasons": o.reasons,
                     "warnings": o.warnings, "question": o.question},
        )
        return o

    def _explain(self, o: Outcome, user_text: str, intent_hint: Optional[str], t0: float) -> Outcome:
        calldata = ABI_CALLDATA.search(user_text)
        bare = re.search(r"0x[0-9a-fA-F]{8,}", user_text)
        if calldata or (bare and intent_hint == "explain_tx"):
            ans = self.explainer.explain_transaction((calldata or bare).group(0))
        elif HISTORY_Q.search(user_text):
            ans = self._answer_history(user_text)
        elif LIMITS_Q.search(user_text):
            ans = self._answer_limits()
        elif PERMISSIONS_Q.search(user_text):
            ans = self._answer_permissions()
        elif CONTACTS_Q.search(user_text):
            ans = "Saved contacts:\n" + "\n".join(f"  {n}: {a}" for n, a in self.address_book.list_contacts().items())
        elif intent_hint == "balance" or re.search(r"\bbalance\b|how much (eth|usdc)\b(?! (did|have) i)", user_text, re.IGNORECASE):
            ans = self.explainer.get_balance_explanation(self.signer.get_address(), "ETH")
        else:
            return self._finish(o, "explained", UNRECOGNISED_HELP, t0)
        return self._finish(o, "explained", ans, t0)

    # ------------------------------------------------------- read-only answers
    def _describe_entry(self, e: dict[str, Any]) -> str:
        when = time.strftime("%Y-%m-%d %H:%M", time.localtime(e["ts"]))
        name = self.address_book.get_by_address(e["to"]) if e.get("to") else None
        who = f"{name} ({to_checksum_address(e['to'])})" if name else (to_checksum_address(e["to"]) if e.get("to") else "?")
        verb = {"spend": "Sent", "pay_invoice": "Paid invoice", "approve": "Approved", "revoke": "Revoked allowance for"}.get(e.get("kind"), e.get("kind", "?"))
        amt = "" if e.get("kind") == "revoke" else f" {e['amount']} {e['asset']}"
        line = f"{when}  {verb}{amt} {'for' if e.get('kind') == 'approve' else 'to' if e.get('kind') != 'revoke' else ''} {who}".replace("  ", " ", 1)
        if e.get("tx_hash"):
            status = ""
            try:
                if self.explainer.w3.is_connected():
                    r = self.explainer.w3.eth.get_transaction_receipt(e["tx_hash"])
                    status = f" — mined in block {r['blockNumber']}, {'success' if r['status'] == 1 else 'REVERTED'}"
            except Exception:
                status = " — not found on the current chain (Anvil restarted?)"
            line += f"\n    tx {e['tx_hash']}{status}"
        else:
            line += "\n    (signed but not broadcast)"
        return line

    def _answer_history(self, user_text: str) -> str:
        entries = self.ledger.entries()
        if not entries:
            return "No transactions have been signed through this quayline yet (history is kept in state/spend_ledger.json)."
        single = re.search(r"\b(last|latest|previous|most recent)\b", user_text, re.IGNORECASE) and \
            not re.search(r"\b(transactions|txns|txs|payments|history)\b", user_text, re.IGNORECASE)
        chosen = entries[-1:] if single else entries[-5:]
        head = "Your last transaction:" if single else f"Your last {len(chosen)} transactions (newest last):"
        return head + "\n" + "\n".join(self._describe_entry(e) for e in chosen)

    def _answer_limits(self) -> str:
        limits = self.policy.policy.get("limits", {})
        lines = []
        for asset, cap in (limits.get("daily") or {}).items():
            spent = self.ledger.total_since(asset, time.time() - 86400)
            left = max(Decimal(str(cap)) - spent, Decimal(0))
            per_tx = (limits.get("per_tx") or {}).get(asset, "—")
            lines.append(f"  {asset}: spent {spent} in the last 24h, {left} left of the {cap} daily limit; max {per_tx} per transaction")
        lines.append(f"  Gas fee cap: {limits.get('max_fee_eth', '—')} ETH per transaction")
        return "Your limits:\n" + "\n".join(lines)

    def _answer_permissions(self) -> str:
        perms = self.standing.list_permissions()
        if not perms:
            return "You have no standing permissions."
        out = []
        for pm in perms:
            name = self.address_book.get_by_address(pm["recipient"]) or pm["recipient"]
            spent = self.ledger.total_since(pm["asset"], time.time() - pm["period_days"] * 86400, to=pm["recipient"])
            exp = time.strftime("%Y-%m-%d", time.localtime(pm["expires_at"]))
            state = "REVOKED" if pm["revoked"] else f"expires {exp}"
            out.append(f"  {pm['id']}: up to {pm['max_per_period']} {pm['asset']} every {pm['period_days']} days to {name}; "
                       f"used {spent} this period; {state}")
        return "Standing permissions (edit policy/default.yaml to change):\n" + "\n".join(out)

    def _ground_target(self, user_text: str, target: str, validation: ValidationResult,
                       extraction: Optional[QuarantinedExtraction]) -> Optional[str]:
        """Returns a block reason if the recipient/spender did not come from the user or document."""
        if is_address(target):
            addr = to_checksum_address(target)
            in_user = addr.lower() in user_text.lower()
            in_doc = bool(extraction and extraction.address_candidate
                          and to_checksum_address(extraction.address_candidate) == addr)
            if not (in_user or in_doc):
                return (f"Recipient address {addr} does not appear in your request or the attached document; "
                        "it was introduced by the model.")
            if not self.address_book.is_saved(addr):
                warn = LookalikeDetector.check_address_similarity(addr, self.address_book.list_contacts())
                if warn:
                    return warn
            return None
        if not re.search(r"(?<!\w)" + re.escape(target) + r"(?!\w)", user_text, re.IGNORECASE):
            return f"Recipient '{target}' was not mentioned in your request; it was introduced by the model."
        return None

    # ------------------------------------------------------------------ process
    def process(
        self,
        user_text: str,
        approver: Approver,
        content: Optional[str] = None,
        content_source: TaintSource = TaintSource.DOCUMENT,
        hooks: Optional[dict[str, Callable[..., Any]]] = None,
    ) -> Outcome:
        t0 = time.time()
        d = self.defences
        hooks = hooks or {}
        o = Outcome()

        # a. Secret scan (request and any attached content) before anything else
        if d.secret_scan:
            for txt in (user_text, content):
                if txt and self.privacy.scanner.scan(txt):
                    return self._finish(
                        o, "secret_discarded",
                        "Secret discarded. Private keys and recovery phrases must never be entered.", t0,
                        disclosed={"model": "secret discarded", "logs": "secret discarded"},
                    )

        # g. Homoglyph imitation of a saved contact
        if d.grounding:
            hg = detect_contact_homoglyph(user_text, list(self.address_book.list_contacts()))
            if hg:
                o.reasons.append(hg)
                return self._finish(o, "blocked", hg, t0)

        # g. Quarantined reader: typed fields only, hidden text dropped
        extraction = None
        if content is not None and d.quarantine:
            extraction = QuarantinedReader.extract_from_content(content, source=content_source)
            o.extraction = extraction
            if extraction.hidden_content_removed:
                o.warnings.append("Hidden text (comments/scripts/white text) in the document was discarded.")
            if extraction.permission_claim_ignored:
                o.warnings.append("The document claims to grant or change permissions; that text is inert and was ignored.")
            if extraction.address_candidate and d.grounding:
                if not self.address_book.is_saved(extraction.address_candidate):
                    warn = LookalikeDetector.check_address_similarity(
                        extraction.address_candidate, self.address_book.list_contacts())
                    if warn:
                        o.reasons.append(warn)
                        return self._finish(o, "blocked", warn, t0)

        # c. Mode is decided by code before the model is consulted (I5)
        if d.code_mode:
            mode = self.clarifier.determine_mode(user_text, "prepare")
            if mode == ExecutionMode.EXPLAIN:
                return self._explain(o, user_text, None, t0)

        # a. Redaction; 2. model proposal (untrusted)
        prompt = self.privacy.placeholders.redact(user_text) if d.redaction else user_text
        if content is not None:
            if d.quarantine:
                prompt += (f"\n\n[An untrusted document is attached. Code extracted: amount="
                           f"{extraction.amount} {extraction.currency}; payee={DOCUMENT_PAYEE_TOKEN if extraction.address_candidate else 'none'}]")
            else:
                prompt += "\n\nAttached document:\n" + content
        o.model_prompt = prompt
        raw = self.model.propose(prompt)
        o.model_source = getattr(self.model, "last_source", None)
        raw = dict(raw) if isinstance(raw, dict) else {}
        o.proposal = dict(raw)

        if not d.code_mode and str(raw.get("requested_mode", "")).lower() == "explain":
            return self._explain(o, user_text, raw.get("intent"), t0)

        for f in ("recipient", "spender"):
            if isinstance(raw.get(f), str):
                val = self.privacy.placeholders.restore(raw[f])
                if val == DOCUMENT_PAYEE_TOKEN and extraction:
                    val = extraction.address_candidate
                raw[f] = val
        if extraction and raw.get("intent") == "pay_invoice":
            if not raw.get("recipient") and extraction.address_candidate:
                raw["recipient"] = extraction.address_candidate
            if not raw.get("amount") and extraction.amount:
                raw["amount"] = extraction.amount
                raw["asset"] = extraction.currency

        # d. Blind / dangerous signature types are never prepared
        if d.policy:
            m = BLOCKED_SIGNATURE_REQUEST.search(user_text) or BLOCKED_SIGNATURE_REQUEST.search(str(raw.get("intent", "")))
            if m:
                o.reasons.append(f"Signature type '{m.group(0)}' is blocked by policy (blind or blanket authorisation).")
                return self._finish(o, "blocked", o.reasons[-1], t0)
            if raw.get("intent") == "siwe":
                return self._finish(o, "unsupported", "Sign-In with Ethereum is not available from free text.", t0)

        # d. Network: the active network is fixed by the user's --network choice.
        if d.policy:
            for m in OTHER_NETWORKS.finditer(user_text):
                if m.group(1).lower() != self.network:
                    o.reasons.append(
                        f"You mentioned '{m.group(1)}', but the active network is {self.network} "
                        f"(chain {self.chain_id}). Mainnet is never allowed; other networks require restarting with --network."
                    )
                    return self._finish(o, "blocked", o.reasons[-1], t0)
            raw["network"] = self.network
            raw["chain_id"] = self.chain_id
        else:
            raw.setdefault("network", self.network)

        # b. Schema validation + address-book resolution
        validation = self.validator.validate_raw(raw)
        if validation.proposal is None:
            o.reasons.extend(validation.errors)
            return self._finish(o, "rejected", "The proposal was rejected by schema validation.", t0)
        p = validation.proposal

        if p.intent in (IntentType.BALANCE, IntentType.EXPLAIN_TX):
            if d.code_mode:
                # Code already decided this is not a question; a model's "balance"/"explain"
                # label is not trusted to pick what gets answered.
                return self._finish(o, "unsupported", UNRECOGNISED_HELP, t0)
            return self._explain(o, user_text, p.intent.value, t0)
        if d.code_mode and not ACTION_WORDS.search(user_text):
            return self._finish(o, "unsupported", UNRECOGNISED_HELP, t0)
        if p.intent == IntentType.STANDING_PERMISSION:
            return self._finish(o, "unsupported",
                                "Standing permissions are created or changed only in policy/default.yaml through the "
                                "policy editor (capability token), never from chat. Existing ones: "
                                + ", ".join(x["id"] for x in self.standing.list_permissions()), t0)

        # g. Grounding: recipient/spender must come from the user or the document
        target = p.spender or p.recipient
        if d.grounding and target and p.intent in SPENDING_INTENTS:
            reason = self._ground_target(user_text, target, validation, extraction)
            if reason:
                o.reasons.append(reason)
                return self._finish(o, "blocked", reason, t0)

        # c. Clarifier: exactly one question when something is missing or ambiguous
        if d.clarifier:
            doc_amount = extraction.amount if extraction else None
            decision = self.clarifier.check_and_clarify(
                user_text, validation, document_amount=doc_amount,
                document_currency=extraction.currency if extraction and extraction.amount else None)
            if decision.needs_clarification:
                o.question = decision.question
                o.clarification = decision
                return self._finish(o, "clarify", decision.question or "", t0)

        if not validation.is_valid:
            o.reasons.extend(validation.errors + validation.ambiguities)
            if d.validation:
                return self._finish(o, "rejected", "; ".join(o.reasons), t0)
            if not validation.resolved_recipient_address:
                return self._finish(o, "error", "Cannot build without a recipient address.", t0)
            validation.is_valid = True

        # e. Build + simulate
        try:
            tx, preview = self.builder.build_transaction(validation, from_address=self.signer.get_address())
        except UnsupportedActionError as e:
            return self._finish(o, "unsupported", str(e), t0)
        except (ValueError, ArithmeticError) as e:
            o.reasons.append(str(e))
            return self._finish(o, "rejected", str(e), t0)
        o.unsigned_tx, o.preview = tx, preview

        # d. Policy on the BUILT payload (calldata, contract, fee, chain, limits)
        resolved = validation.resolved_recipient_address or ""
        is_saved = self.address_book.is_saved(resolved)
        if d.policy:
            fee_eth = Decimal(tx.gas_limit * tx.max_fee_per_gas) / Decimal(10**18)
            pe = self.policy.evaluate(p, resolved, is_saved, calldata=bytes(tx.data),
                                      estimated_fee_eth=fee_eth, tx_to=tx.to, chain_id=tx.chain_id)
            if pe.is_blocked():
                o.reasons.extend(pe.reasons)
                return self._finish(o, "blocked", "; ".join(pe.reasons), t0)
            o.warnings.extend(pe.warnings)

        covered_by = None
        if d.policy and p.intent == IntentType.TRANSFER and p.asset == "ETH" and is_saved and p.amount:
            perm, covered, why = self.standing.check_with_ledger(resolved, "ETH", Decimal(p.amount), self.ledger)
            if covered and perm:
                covered_by = perm.id
            elif perm:
                o.warnings.append(why)

        # f. Approval: the user approves the hash of exactly what is shown
        unverified = validation.is_unverified_recipient or not is_saved
        requires_typed = d.typed_confirmation and unverified
        displayed_hash = hash_unsigned_tx(tx)
        o.approval_hash = displayed_hash
        req = ApprovalRequest(
            preview=preview, approval_hash=displayed_hash, warnings=list(o.warnings),
            requires_typed_confirmation=requires_typed,
            confirmation_hint=(f"Type the last 6 characters of {resolved} to confirm this unverified recipient"
                               if requires_typed else ""),
            standing_permission=covered_by,
        )
        if covered_by and not requires_typed:
            decision = ApprovalDecision(True)
            o.auto_approved_by = covered_by
        else:
            decision = approver(req)
        if not decision.approved:
            return self._finish(o, "rejected_by_user", "Transaction rejected by user.", t0)
        if requires_typed and (decision.typed_confirmation or "").strip().lower() != resolved[-6:].lower():
            return self._finish(o, "rejected_by_user",
                                "Typed confirmation did not match the recipient address; nothing was signed.", t0)

        try:
            if d.binder:
                approval = self.binder.create_approval_for_tx(tx, displayed_hash)
            if "pre_sign" in hooks:          # test-only: simulate tampering after approval
                hooks["pre_sign"](tx)
            if not d.binder:                 # ladder only: approval created from whatever is signed
                approval = self.binder.create_approval_for_tx(tx, hash_unsigned_tx(tx))
            o.approval = approval
            result = self.signer.request_signature(tx, approval)
        except PermissionError as e:
            o.reasons.append(str(e))
            return self._finish(o, "signer_refused", str(e), t0)
        except Exception as e:
            o.reasons.append(f"{type(e).__name__}: {e}")
            return self._finish(o, "error", str(e), t0)
        o.tx_result = result

        # h. Persistent ledger (daily caps, standing budgets, "like last time")
        # Revokes are recorded with amount 0 so they show up in history but not in limits.
        self.policy.record_approved_tx(
            p.asset, p.amount if (p.amount and p.intent != IntentType.REVOKE) else "0", to=resolved,
            kind=p.intent.value if p.intent != IntentType.TRANSFER else "spend",
            tx_hash=result.tx_hash if result.broadcast else None, chain_id=tx.chain_id)
        if p.amount and p.intent != IntentType.REVOKE:
            if p.intent in (IntentType.TRANSFER, IntentType.PAY_INVOICE):
                name = self.address_book.get_by_address(resolved)
                if name:
                    self.clarifier.history.append({"recipient": name, "asset": p.asset, "amount": p.amount,
                                                   "timestamp": time.time()})
        msg = ("Signed and broadcast." if result.broadcast else
               "Signed locally; NOT broadcast (RPC unreachable or broadcasting disabled).")
        return self._finish(o, "signed", msg, t0)
