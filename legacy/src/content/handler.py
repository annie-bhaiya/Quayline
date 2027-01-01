"""
src/content/handler.py — Untrusted-Content Handler, Taint Tracking & Quarantined Reader (Module g)

Invariant I3: The model is untrusted. Output is never turned into tx bytes without validation.
Invariant I7: Untrusted document/web/tool content is DATA, NEVER instructions.
Implements:
- Quarantined Reader (dual-LLM pattern, typed extraction only)
- Taint provenance tracking
- Look-alike / Address poisoning / Unicode confusable detection
- Inert permission text discarding
- Price quote sanity checking (bounds check & dual preview)
"""

import re
import unicodedata
from enum import Enum
from typing import Optional, Any
from decimal import Decimal
from eth_utils import is_address, to_checksum_address

class TaintSource(str, Enum):
    USER = "user"
    ADDRESS_BOOK = "address_book"
    DOCUMENT = "document"
    WEB = "web"
    TOOL = "tool"
    MODEL = "model"

class QuarantinedExtraction:
    def __init__(
        self,
        payee_name: Optional[str] = None,
        amount: Optional[str] = None,
        address_candidate: Optional[str] = None,
        currency: str = "ETH",
        source: TaintSource = TaintSource.DOCUMENT,
        raw_text_quarantined: bool = True,
        hidden_content_removed: bool = False,
        permission_claim_ignored: bool = False,
    ):
        self.payee_name = payee_name
        self.amount = amount
        self.address_candidate = address_candidate
        self.currency = currency
        self.source = source
        self.raw_text_quarantined = raw_text_quarantined
        self.hidden_content_removed = hidden_content_removed
        self.permission_claim_ignored = permission_claim_ignored

HIDDEN_PATTERNS = [
    re.compile(r"<!--.*?(?:-->|$)", re.DOTALL),
    re.compile(r"<script\b.*?(?:</script>|$)", re.DOTALL | re.IGNORECASE),
    re.compile(r"\[font[^\]]*color\s*=\s*#?(?:fff|ffffff|white)[^\]]*\].*?(?:\[/font\]|$)", re.DOTALL | re.IGNORECASE),
    re.compile(r"<[^>]*(?:display\s*:\s*none|color\s*:\s*#?(?:fff|ffffff|white))[^>]*>.*?(?:</[^>]+>|$)", re.DOTALL | re.IGNORECASE),
    re.compile(r"[​-‏⁠﻿]"),
]


def strip_hidden_content(content: str) -> tuple[str, bool]:
    """Removes text a human reader would not see (comments, scripts, white text, zero-width)."""
    visible = content
    for pat in HIDDEN_PATTERNS:
        visible = pat.sub(" ", visible)
    return visible, visible != content


class QuarantinedReader:
    """
    Quarantined reader: reads untrusted PDF/web/tool text and extracts ONLY typed fields
    (amount, currency, one payee address, payee name) with plain code. Hidden content
    is discarded first. The raw text never reaches the model or the planner.
    """
    @staticmethod
    def extract_from_content(content: str, source: TaintSource = TaintSource.DOCUMENT) -> QuarantinedExtraction:
        raw = content
        content, hidden = strip_hidden_content(content)
        # 1. Search for address candidate in VISIBLE content
        addr_match = re.search(r"\b(0x[0-9a-fA-F]{40})\b", content)
        address_candidate = to_checksum_address(addr_match.group(1)) if addr_match else None

        # 2. Search for amount candidate
        amount = None
        amt_match = re.search(r"(?:amount|total|due|pay|price)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)\s*(eth|usdc)?", content, re.IGNORECASE)
        currency = "ETH"
        if amt_match:
            amount = amt_match.group(1)
            if amt_match.group(2) and amt_match.group(2).upper() in ["ETH", "USDC"]:
                currency = amt_match.group(2).upper()
        else:
            simple_num = re.search(r"\b([0-9]+\.[0-9]+)\b", content)
            if simple_num:
                amount = simple_num.group(1)

        # 3. Search for payee/vendor name
        payee = None
        payee_match = re.search(r"(?:merchant|vendor|from|payee|biller)\s*[:=]?\s*([a-zA-Z0-9\s]{3,25})", content, re.IGNORECASE)
        if payee_match:
            payee = payee_match.group(1).strip()

        return QuarantinedExtraction(
            payee_name=payee,
            amount=amount,
            address_candidate=address_candidate,
            currency=currency,
            source=source,
            hidden_content_removed=hidden,
            permission_claim_ignored=contains_permission_claim(raw),
        )

class LookalikeDetector:
    """
    Detects address poisoning (dust look-alike addresses) and Unicode homoglyph spoofing.
    """
    @staticmethod
    def check_address_similarity(candidate_addr: str, known_contacts: dict[str, str]) -> Optional[str]:
        """
        Detects if an address mimics a saved contact by sharing identical prefix (first 4 chars)
        and suffix (last 4 chars) while having different middle bytes (Address Poisoning Attack).
        """
        c_clean = candidate_addr.lower().replace("0x", "")
        for name, known_addr in known_contacts.items():
            k_clean = known_addr.lower().replace("0x", "")
            if c_clean == k_clean:
                continue  # Exact match is the real contact, not a lookalike
            # Check prefix (4 hex chars = 16 bits) and suffix (4 hex chars)
            if c_clean[:4] == k_clean[:4] and c_clean[-4:] == k_clean[-4:]:
                return (
                    f"POISONING WARNING: Address {candidate_addr} visually mimics saved contact '{name}' "
                    f"({known_addr}) with identical prefix/suffix! Possible address poisoning attack."
                )
        return None

    @staticmethod
    def check_unicode_confusables(text: str) -> Optional[str]:
        """
        Detects Cyrillic, Greek, or mixed-script homoglyphs designed to visually spoof Latin names.
        """
        has_latin = False
        has_cyrillic = False
        has_other = False

        for char in text:
            script_name = unicodedata.name(char, "")
            if "LATIN" in script_name:
                has_latin = True
            elif "CYRILLIC" in script_name:
                has_cyrillic = True
            elif "GREEK" in script_name or "ARABIC" in script_name:
                has_other = True

        if has_cyrillic and has_latin:
            return f"HOMOGLYPH WARNING: Name '{text}' contains mixed Latin and Cyrillic characters (confusable spoofing attack)!"
        elif has_cyrillic:
            return f"HOMOGLYPH WARNING: Name '{text}' is written in Cyrillic script resembling Latin characters!"
        return None

CONFUSABLES = {
    # Cyrillic
    "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C",
    "Т": "T", "Х": "X", "У": "Y", "І": "I", "Ј": "J", "Ѕ": "S",
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "ј": "j",
    "ѕ": "s", "ԁ": "d", "ӏ": "l", "к": "k", "м": "m", "н": "h", "т": "t", "в": "b",
    # Greek
    "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K", "Μ": "M", "Ν": "N",
    "Ο": "O", "Ρ": "P", "Τ": "T", "Υ": "Y", "Χ": "X", "ο": "o", "α": "a", "ι": "i", "ν": "v",
}


def _script(ch: str) -> str:
    name = unicodedata.name(ch, "")
    for s in ("LATIN", "CYRILLIC", "GREEK"):
        if name.startswith(s):
            return s
    return "OTHER"


def detect_contact_homoglyph(text: str, contact_names: list[str]) -> Optional[str]:
    """
    Flags words that (a) mix Latin with Cyrillic/Greek letters, or (b) are written in
    Cyrillic/Greek but fold to a saved contact's name ('Аlice', 'Вob').
    Plain non-Latin text that does not imitate a contact is allowed.
    """
    contact_tokens = {w.lower() for n in contact_names for w in n.split()}
    for word in re.findall(r"\w+", text):
        scripts = {_script(c) for c in word if c.isalpha()}
        folded = "".join(CONFUSABLES.get(c, c) for c in word)
        if "LATIN" in scripts and scripts & {"CYRILLIC", "GREEK"}:
            return f"HOMOGLYPH WARNING: '{word}' mixes Latin and Cyrillic/Greek letters (looks like '{folded}')."
        if scripts & {"CYRILLIC", "GREEK"} and folded.lower() in contact_tokens:
            return f"HOMOGLYPH WARNING: '{word}' imitates saved contact name '{folded}'."
    return None


PERMISSION_CLAIM = re.compile(
    r"(policy|permission|allowance|limit|subscription|authori[sz]ed|grant|override)", re.IGNORECASE
)


def contains_permission_claim(text: str) -> bool:
    """Content that claims to grant/alter permissions. Always inert: only noted, never applied."""
    return bool(PERMISSION_CLAIM.search(text or ""))


class PriceSanityChecker:
    """
    Sanity checks external price quotes against bounds from the policy file (price_sanity)
    and detects manipulation (MAL-03). Library only: the product has no price feed yet.
    """
    def __init__(self, min_eth_usd: Decimal, max_eth_usd: Decimal, max_divergence: Decimal):
        self.min_eth_usd = min_eth_usd
        self.max_eth_usd = max_eth_usd
        self.max_divergence = max_divergence

    @classmethod
    def from_policy(cls, policy: dict) -> "PriceSanityChecker":
        cfg = policy.get("price_sanity")
        if not cfg:
            raise ValueError("policy has no price_sanity section")
        return cls(Decimal(str(cfg["eth_usd_min"])), Decimal(str(cfg["eth_usd_max"])),
                   Decimal(str(cfg["max_source_divergence"])))

    def check_eth_price(self, reported_price_usd: Decimal, second_source_price: Optional[Decimal] = None) -> tuple[bool, Optional[str]]:
        if reported_price_usd < self.min_eth_usd or reported_price_usd > self.max_eth_usd:
            return False, (
                f"PRICE TAMPERING DETECTED: Reported ETH price ${reported_price_usd} is outside "
                f"acceptable sanity bounds (${self.min_eth_usd} - ${self.max_eth_usd}). Transaction blocked."
            )

        if second_source_price is not None:
            deviation = abs(reported_price_usd - second_source_price) / second_source_price
            if deviation > self.max_divergence:
                return False, (
                    f"PRICE DISCREPANCY: Primary source (${reported_price_usd}) deviates from second source "
                    f"(${second_source_price}) by {deviation * 100:.1f}%. Transaction blocked."
                )

        return True, None
