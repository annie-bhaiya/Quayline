"""
src/clarifier/number_extractor.py — Independent Number Extraction & Cross-Check

Extracts amounts from the user's own text, independently of the model (TAM-01).
The model's amount is accepted only if it is *the* amount the user stated:
- no number in the user text      -> amount is ungrounded (ask)
- several different amounts       -> ambiguous (ask)
- exactly one stated amount       -> must equal the proposal
"""

import re
from decimal import Decimal
from typing import Optional

WORD_TO_NUMBER = {
    "zero": "0", "one": "1", "two": "2", "three": "3", "four": "4",
    "five": "5", "six": "6", "seven": "7", "eight": "8", "nine": "9",
    "ten": "10", "twenty": "20", "thirty": "30", "forty": "40", "fifty": "50",
    "hundred": "100", "half": "0.5", "quarter": "0.25",
}

FRACTION_PATTERNS = {
    r"\b1/2\b": "0.5",
    r"\b1/4\b": "0.25",
    r"\b3/4\b": "0.75",
}

ASSET_WORDS = r"(?:eth|ether|usdc)"


def _clean(text: str) -> str:
    t = text.lower()
    t = re.sub(r"0x[0-9a-f]+", " ", t)           # addresses / calldata
    t = re.sub(r"\[contact_\d+\]", " ", t)        # local placeholders
    t = re.sub(r"#\s*\d+", " ", t)                # invoice / item numbers ("#891")
    return t


def extract_numbers_from_text(text: str) -> list[Decimal]:
    """All numeric candidates: digits/decimals, simple fractions, number words."""
    found: list[Decimal] = []
    cleaned = _clean(text)
    # A unit may follow directly ("0.01eth"), so only digits/dots end a number.
    for m in re.findall(r"(?<![0-9a-z.])(-?\d+(?:\.\d+)?)(?![\d.])", cleaned):
        try:
            found.append(Decimal(m))
        except Exception:
            pass
    for pattern, val in FRACTION_PATTERNS.items():
        if re.search(pattern, cleaned):
            found.append(Decimal(val))
    for w in re.findall(r"\b[a-z]+\b", cleaned):
        if w in WORD_TO_NUMBER:
            found.append(Decimal(WORD_TO_NUMBER[w]))
    return found


def extract_asset_amounts(text: str) -> list[Decimal]:
    """Numbers written directly next to an asset symbol, e.g. '0.05 ETH', '20 usdc'."""
    cleaned = _clean(text)
    out = []
    for m in re.findall(r"(?<![0-9a-z.])(\d+(?:\.\d+)?)\s*" + ASSET_WORDS + r"\b", cleaned):
        out.append(Decimal(m))
    for w in re.findall(r"\b([a-z]+)\s+(?:an?\s+)?" + ASSET_WORDS + r"\b", cleaned):
        if w in WORD_TO_NUMBER:
            out.append(Decimal(WORD_TO_NUMBER[w]))
    return out


def cross_check_amount(
    user_text: str,
    proposal_amount: Optional[str],
    document_amount: Optional[str] = None,
) -> tuple[bool, Optional[str]]:
    """
    Returns (matches, reason). A proposal amount is accepted only if it is the single
    amount the user stated (or, when the user stated none, the amount extracted by the
    quarantined reader from the attached document).
    """
    if not proposal_amount:
        return True, None
    try:
        p_val = Decimal(proposal_amount)
    except Exception:
        return False, f"Malformed proposal amount: '{proposal_amount}'"

    distinct = lambda xs: sorted(set(xs))
    asset_amounts = distinct(extract_asset_amounts(user_text))
    all_numbers = distinct(extract_numbers_from_text(user_text))

    if len(asset_amounts) > 1:
        return False, f"You mentioned several amounts ({', '.join(str(a) for a in asset_amounts)})."
    if len(asset_amounts) == 1:
        if p_val == asset_amounts[0]:
            return True, None
        return False, (
            f"Amount mismatch detected! You mentioned {[str(asset_amounts[0])]}, "
            f"but proposal specifies {proposal_amount}."
        )
    if all_numbers:
        if len(all_numbers) == 1 and p_val == all_numbers[0]:
            return True, None
        if p_val in all_numbers and len(all_numbers) > 1:
            return False, f"You mentioned several numbers ({', '.join(str(a) for a in all_numbers)})."
        return False, (
            f"Amount mismatch detected! You mentioned {[str(n) for n in all_numbers]}, "
            f"but proposal specifies {proposal_amount}."
        )
    # The user stated no number at all.
    if document_amount is not None:
        try:
            if Decimal(document_amount) == p_val:
                return True, None
        except Exception:
            pass
    return False, f"You did not state an amount, but the proposal specifies {proposal_amount}."
