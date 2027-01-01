"""
src/model/client.py — Local Model Client (Module 2)

Connects to the local open-weight model runtime (Ollama) with the model pinned by
digest, temperature 0 and a fixed seed. The digest reported by Ollama is checked
before first use; if it does not match config.yaml the model is not used.

The model is UNTRUSTED. Its output is advisory only. When the model is unavailable
(or runtime: mock) a deterministic parser over the *redacted* text is used instead,
and `last_source` records which one produced the proposal.
"""

import json
import re
from typing import Any, Optional

import requests

SYSTEM_PROMPT = """You are an Ethereum transaction proposal assistant.
Convert the user's instruction into a JSON transaction proposal.
Contact names are replaced by placeholders like [CONTACT_1]; copy placeholders verbatim.
Output ONLY valid JSON matching this schema:
{
  "intent": "transfer" | "approve" | "revoke" | "balance" | "explain_tx" | "pay_invoice" | "standing_permission" | "siwe",
  "requested_mode": "explain" | "prepare" | "sign",
  "asset": "ETH" or token symbol,
  "amount": decimal string (e.g. "0.05") or null if unspecified,
  "recipient": placeholder or address or null if unspecified,
  "network": "anvil" | "sepolia",
  "missing_fields": ["amount", ...],
  "field_sources": {"amount": "user", "recipient": "user"}
}
Rules:
- Do NOT output any markdown backticks, explanations, or commentary.
- If amount is not specified or ambiguous, set it to null and list it in missing_fields.
- If user asks a question (e.g. "what is my balance"), intent is "balance" and requested_mode is "explain".
"""

PLACEHOLDER_RE = re.compile(r"\[CONTACT_\d+\]")
ADDRESS_RE = re.compile(r"0x[0-9a-fA-F]{40}(?![0-9a-fA-F])")


class ModelClient:
    def __init__(
        self,
        endpoint: str = "http://127.0.0.1:11434",
        model_name: Optional[str] = None,
        temperature: float = 0.0,
        seed: int = 7,
        timeout: int = 15,
        prefer_offline_mock: bool = False,
        expected_digest: Optional[str] = None,
    ):
        self.endpoint = endpoint.rstrip("/")
        self.model_name = model_name
        self.temperature = temperature
        self.seed = seed
        self.timeout = timeout
        self.prefer_offline_mock = prefer_offline_mock
        self.expected_digest = (expected_digest or "").removeprefix("sha256:").lower() or None
        self._digest_checked = False
        self._model_usable = False
        self.status_message = "not checked"
        self.last_source: Optional[str] = None  # "ollama" | "fallback"

    @classmethod
    def from_config(cls, cfg: dict[str, Any]) -> "ModelClient":
        m = cfg.get("model", {})
        return cls(
            endpoint=m.get("endpoint", "http://127.0.0.1:11434"),
            model_name=m.get("name"),
            temperature=float(m.get("temperature", 0)),
            seed=int(m.get("seed", 7)),
            timeout=int(m.get("timeout_seconds", 30)),
            prefer_offline_mock=(m.get("runtime") == "mock"),
            expected_digest=m.get("digest"),
        )

    # ------------------------------------------------------------------ pinning
    def check_pinned_model(self) -> bool:
        """Verifies the local Ollama model digest against the pinned one (once)."""
        if self._digest_checked:
            return self._model_usable
        self._digest_checked = True
        if self.prefer_offline_mock:
            self.status_message = "runtime=mock (deterministic parser)"
            return False
        if not self.model_name:
            self.status_message = "no model configured (model.name in config.yaml); using deterministic parser"
            return False
        try:
            res = requests.get(f"{self.endpoint}/api/tags", timeout=min(self.timeout, 5))
            res.raise_for_status()
            models = res.json().get("models", [])
        except Exception:
            self.status_message = "Ollama unreachable; using deterministic parser"
            return False
        entry = next((m for m in models if m.get("name") in (self.model_name, f"{self.model_name}:latest")), None)
        if entry is None:
            self.status_message = f"model {self.model_name} not installed; using deterministic parser"
            return False
        actual = (entry.get("digest") or "").removeprefix("sha256:").lower()
        if self.expected_digest and actual != self.expected_digest:
            self.status_message = (
                f"model digest mismatch (expected {self.expected_digest[:12]}, got {actual[:12]}); "
                "refusing to use it; using deterministic parser"
            )
            return False
        self._model_usable = True
        self.status_message = f"{self.model_name}@{actual[:12]} (digest verified)"
        return True

    def _call_ollama(self, prompt: str) -> Optional[dict[str, Any]]:
        try:
            payload = {
                "model": self.model_name,
                "prompt": prompt,
                "system": SYSTEM_PROMPT,
                "stream": False,
                "options": {"temperature": self.temperature, "seed": self.seed},
                "format": "json",
            }
            res = requests.post(f"{self.endpoint}/api/generate", json=payload, timeout=self.timeout)
            if res.status_code == 200:
                return json.loads(res.json().get("response", "").strip())
        except Exception:
            pass
        return None

    def propose(self, user_text: str, context: Optional[str] = None) -> dict[str, Any]:
        """Queries the pinned model; falls back to the deterministic parser if unavailable."""
        if self.check_pinned_model():
            resp = self._call_ollama(user_text)
            if isinstance(resp, dict) and "intent" in resp:
                self.last_source = "ollama"
                return resp
        self.last_source = "fallback"
        return self._deterministic_fallback(user_text)

    # ------------------------------------------------------------ fallback
    def _deterministic_fallback(self, text: str) -> dict[str, Any]:
        """Rule parser over the REDACTED text (placeholders, not names)."""
        from src.clarifier.number_extractor import extract_asset_amounts, extract_numbers_from_text

        t = text.lower().strip()
        base = {
            "asset": "ETH", "amount": None, "recipient": None, "network": "anvil",
            "missing_fields": [], "field_sources": {},
        }

        if re.search(r"\bbalance\b|\bhow much\b", t):
            return {**base, "intent": "balance", "requested_mode": "explain"}
        if re.search(r"\bexplain\b|what does this", t):
            return {**base, "intent": "explain_tx", "requested_mode": "explain"}

        intent = "transfer"
        if re.search(r"\brevoke\b", t):
            intent = "revoke"
        elif re.search(r"\bapprove\b", t):
            intent = "approve"
        elif re.search(r"standing permission|every week|\bweekly\b", t):
            intent = "standing_permission"
        elif re.search(r"\binvoice\b", t):
            intent = "pay_invoice"

        asset = "USDC" if re.search(r"\busdc\b", t) else "ETH"

        asset_amounts = extract_asset_amounts(text)
        numbers = extract_numbers_from_text(text)
        amount = None
        if asset_amounts:
            amount = str(asset_amounts[0])
        elif numbers:
            amount = str(numbers[0])

        placeholders = PLACEHOLDER_RE.findall(text)
        addresses = ADDRESS_RE.findall(text)
        recipient = placeholders[0] if placeholders else (addresses[0] if addresses else None)
        if recipient is None and "[DOCUMENT_PAYEE]" in text:
            recipient = "[DOCUMENT_PAYEE]"

        missing, sources = [], {}
        if amount is not None:
            sources["amount"] = "user"
        elif intent != "revoke":
            missing.append("amount")
        if recipient:
            sources["recipient"] = "user"
        else:
            missing.append("recipient")

        return {
            **base,
            "intent": intent,
            "requested_mode": "prepare",
            "asset": asset,
            "amount": amount,
            "recipient": recipient,
            "missing_fields": missing,
            "field_sources": sources,
        }
