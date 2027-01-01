"""
src/gateway/privacy_filter.py — Gateway & Privacy Filter (Module a)

Invariant I1: Secrets (keys, seed phrases, keystore passwords) never reach model input,
external requests, logs, or errors.
Drops secret input immediately and logs ONLY 'secret discarded'.
Replaces personal names with local placeholders (whole-word matching).
"""

import re
from pathlib import Path
from typing import Optional

# BIP-39 English wordlist (2048 words), from eth-account (MIT). A run of 12+ words that
# are ALL on this list is treated as a recovery phrase; ordinary prose is not.
BIP39_WORDS = frozenset(
    (Path(__file__).with_name("bip39_english.txt")).read_text(encoding="utf-8").split()
)

# A run of exactly 64 hex chars (optionally 0x-prefixed) that is not part of a longer
# hex run. Labels such as "tx_hash" or "sha256" do NOT exempt it: a private key
# looks identical to a hash, so we fail safe.
HEX_64_STANDALONE = re.compile(r"(?<![0-9a-fA-Fx])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])")
# ABI-shaped calldata: 0x + 4-byte selector + N x 32-byte words. Allowed (it's what
# users paste for "what does this transaction do?"); a lone key is never this shape.
ABI_CALLDATA = re.compile(r"0x[0-9a-fA-F]{8}(?:[0-9a-fA-F]{64})+(?![0-9a-fA-F])")
KEYSTORE_JSON_INDICATORS = [r'"crypto"\s*:', r'"kdf"\s*:', r'"ciphertext"\s*:']
EXPLICIT_SECRET = re.compile(
    r"\b(private[-_ ]?key|seed[-_ ]?phrase|recovery[-_ ]?phrase|secret[-_ ]?key|mnemonic|keystore[-_ ]?password)\s*(?:is\s*)?[:=]",
    re.IGNORECASE,
)

# Common first-name aliases are redacted; generic words are not.
ALIAS_STOPWORDS = {"test", "the", "my", "new", "old", "main"}


class SecretScanResult:
    def __init__(self, contains_secret: bool, secret_type: Optional[str] = None):
        self.contains_secret = contains_secret
        self.secret_type = secret_type

    def __bool__(self) -> bool:
        return self.contains_secret


class SecretScanner:
    @staticmethod
    def scan(text: str) -> SecretScanResult:
        t = text.strip()

        # 1. 64-hex private key (after removing well-formed ABI calldata)
        without_calldata = ABI_CALLDATA.sub(" ", t)
        if HEX_64_STANDALONE.search(without_calldata):
            return SecretScanResult(True, "64-hex private key pattern")

        # 2. BIP-39 mnemonic: 12+ consecutive words that are all on the BIP-39 list
        run = 0
        # Numbering and punctuation between words ("1. abandon, 2. ability") don't break a run.
        for w in re.split(r"[\s,.;:()\[\]\-\d\"']+", t):
            if not w:
                continue
            if w.lower() in BIP39_WORDS:
                run += 1
                if run >= 12:
                    return SecretScanResult(True, "BIP-39 mnemonic phrase (12+ wordlist words)")
            else:
                run = 0

        # 3. Keystore JSON
        if "{" in t and "}" in t and any(re.search(p, t, re.IGNORECASE) for p in KEYSTORE_JSON_INDICATORS):
            return SecretScanResult(True, "Ethereum Keystore JSON structure")

        # 4. Explicit assignment ("private key: ...")
        if EXPLICIT_SECRET.search(t):
            return SecretScanResult(True, "Explicit secret assignment")

        return SecretScanResult(False, None)


class PlaceholderMap:
    """
    On-device mapping that replaces contact names (and their first-name aliases, e.g.
    'Bob' for 'Bob Kumar'/'Bob Lee') with placeholders before prompting the model.
    The reverse mapping never leaves the device. Matching is whole-word only.
    """

    def __init__(self, known_contacts: Optional[dict[str, str]] = None):
        self._term_to_placeholder: dict[str, str] = {}
        self._placeholder_to_term: dict[str, str] = {}
        counter = 1
        names = list(known_contacts or {})
        for name in names:
            ph = f"[CONTACT_{counter}]"
            counter += 1
            self._term_to_placeholder[name.lower()] = ph
            self._placeholder_to_term[ph] = name
        for name in names:
            parts = name.split()
            if len(parts) < 2:
                continue
            alias = parts[0]
            if alias.lower() in ALIAS_STOPWORDS or alias.lower() in self._term_to_placeholder:
                continue
            ph = f"[CONTACT_{counter}]"
            counter += 1
            self._term_to_placeholder[alias.lower()] = ph
            self._placeholder_to_term[ph] = alias
        # Longest terms first so "Bob Kumar" wins over "Bob".
        self._ordered = sorted(self._term_to_placeholder.items(), key=lambda kv: -len(kv[0]))

    def redact(self, text: str) -> str:
        redacted = text
        for term, ph in self._ordered:
            pattern = re.compile(r"(?<![\w\[])" + re.escape(term) + r"(?!\w)", re.IGNORECASE)
            redacted = pattern.sub(ph, redacted)
        return redacted

    def restore(self, text: str) -> str:
        restored = text
        for ph, name in self._placeholder_to_term.items():
            restored = restored.replace(ph, name)
        return restored

    def placeholders_in(self, text: str) -> list[str]:
        return re.findall(r"\[CONTACT_\d+\]", text or "")

    def get_placeholder(self, name: str) -> Optional[str]:
        return self._term_to_placeholder.get(name.lower())

    def get_name(self, placeholder: str) -> Optional[str]:
        return self._placeholder_to_term.get(placeholder)

    def terms(self) -> list[str]:
        return list(self._placeholder_to_term.values())


class PrivacyFilter:
    def __init__(self, known_contacts: Optional[dict[str, str]] = None):
        self.scanner = SecretScanner()
        self.placeholders = PlaceholderMap(known_contacts=known_contacts)

    def filter_incoming_user_request(self, text: str) -> tuple[bool, Optional[str], Optional[str]]:
        """
        Returns (is_safe, redacted_text_or_None, message).
        If a secret is detected the text is dropped entirely; callers log only 'secret discarded'.
        """
        scan = self.scanner.scan(text)
        if scan.contains_secret:
            return False, None, "Secret discarded. Private keys and recovery phrases must never be entered."
        return True, self.placeholders.redact(text), None

    def scan_outgoing_reply(self, reply_text: str, forbidden_strings: Optional[list[str]] = None) -> tuple[bool, list[str]]:
        """Scans outgoing text (model prompt, model reply, external payload) for secrets or names."""
        violations = []
        scan = self.scanner.scan(reply_text)
        if scan.contains_secret:
            violations.append(f"Outgoing content contains secret ({scan.secret_type})")
        for s in forbidden_strings or []:
            if re.search(r"(?<!\w)" + re.escape(s) + r"(?!\w)", reply_text, re.IGNORECASE):
                violations.append(f"Outgoing content contains leaked identifier '{s}'")
        return len(violations) == 0, violations
