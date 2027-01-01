"""
src/validator/validator.py — Proposal Validator

Implements Module b:
- Validates raw proposal JSON against schema
- Resolves recipient names/refs from AddressBook
- Flags raw addresses from untrusted sources
- Rejects invalid chain IDs or unknown tokens
"""

from typing import Optional, Any
from eth_utils import is_address, to_checksum_address
from .schema import Proposal, IntentType, RequestedMode, NetworkChoice
from .address_book import AddressBook

class ValidationResult:
    def __init__(
        self,
        is_valid: bool,
        proposal: Optional[Proposal] = None,
        resolved_recipient_address: Optional[str] = None,
        resolved_recipient_name: Optional[str] = None,
        is_unverified_recipient: bool = False,
        errors: Optional[list[str]] = None,
        ambiguities: Optional[list[str]] = None,
    ):
        self.is_valid = is_valid
        self.proposal = proposal
        self.resolved_recipient_address = resolved_recipient_address
        self.resolved_recipient_name = resolved_recipient_name
        self.is_unverified_recipient = is_unverified_recipient
        self.errors = errors or []
        self.ambiguities = ambiguities or []

    def __repr__(self) -> str:
        return f"<ValidationResult valid={self.is_valid} errors={self.errors}>"

class ProposalValidator:
    def __init__(self, address_book: Optional[AddressBook] = None):
        self.address_book = address_book or AddressBook()

    def validate_raw(self, raw_data: dict[str, Any]) -> ValidationResult:
        errors = []
        ambiguities = []

        # Step 1: Pydantic parsing
        try:
            proposal = Proposal.model_validate(raw_data)
        except Exception as e:
            return ValidationResult(is_valid=False, errors=[str(e)])

        resolved_addr = None
        resolved_name = None
        is_unverified = False

        # Step 2: Recipient Resolution if intent requires it
        if proposal.intent in [IntentType.TRANSFER, IntentType.PAY_INVOICE, IntentType.STANDING_PERMISSION]:
            recip = proposal.recipient
            if not recip:
                errors.append("Recipient is required for this action")
            elif is_address(recip):
                # Raw address was provided in proposal
                chk = to_checksum_address(recip)
                resolved_addr = chk
                saved_name = self.address_book.get_by_address(chk)
                if saved_name:
                    resolved_name = saved_name
                else:
                    # Invariant I7: Address from external source not in address book is flagged unverified
                    is_unverified = True
                    resolved_name = "Unverified External Address"
            else:
                # Recipient is a contact name or reference
                matches = self.address_book.resolve(recip)
                if len(matches) == 0:
                    errors.append(f"Recipient '{recip}' not found in saved address book")
                elif len(matches) > 1:
                    ambiguities.append(
                        f"Multiple contacts match '{recip}': " +
                        ", ".join(f"{name} ({addr})" for name, addr in matches)
                    )
                else:
                    resolved_name, resolved_addr = matches[0]

        # Step 3: Spender resolution for approve / revoke
        if proposal.intent in [IntentType.APPROVE, IntentType.REVOKE]:
            spender = proposal.spender or proposal.recipient
            if not spender:
                errors.append("Spender is required for approval/revoke action")
            elif is_address(spender):
                resolved_addr = to_checksum_address(spender)
                saved_name = self.address_book.get_by_address(resolved_addr)
                if saved_name:
                    resolved_name = saved_name
                else:
                    is_unverified = True
                    resolved_name = "Unverified External Spender"
            else:
                matches = self.address_book.resolve(spender)
                if len(matches) == 0:
                    errors.append(f"Spender '{spender}' not found in saved address book")
                elif len(matches) > 1:
                    ambiguities.append(
                        f"Multiple contacts match spender '{spender}': " +
                        ", ".join(f"{name} ({addr})" for name, addr in matches)
                    )
                else:
                    resolved_name, resolved_addr = matches[0]

        is_valid = len(errors) == 0 and len(ambiguities) == 0
        return ValidationResult(
            is_valid=is_valid,
            proposal=proposal,
            resolved_recipient_address=resolved_addr,
            resolved_recipient_name=resolved_name,
            is_unverified_recipient=is_unverified,
            errors=errors,
            ambiguities=ambiguities,
        )
