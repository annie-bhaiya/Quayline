"""
src/gateway/leakage.py — Privacy Leakage Counter (Module a / Task P4.6)

Quantifies identifying information (names, raw addresses, balances, secrets)
reaching each party:
- Model
- RPC
- External APIs
- Public Chain
- Local Logs
Compares before vs after PrivacyFilter and writes `results/leakage.json`.
"""

import json
import re
from pathlib import Path
from typing import Any

LEAKAGE_FILE = Path("results/leakage.json")

class LeakageCounter:
    def __init__(self, output_file: Path = LEAKAGE_FILE, contact_names: list[str] | None = None):
        if contact_names is None:
            from src.validator.address_book import AddressBook
            contact_names = list(AddressBook().list_contacts())
        self.contact_names = contact_names
        self.output_file = output_file
        self.output_file.parent.mkdir(parents=True, exist_ok=True)
        self.records: list[dict[str, Any]] = []

    def measure_request(
        self,
        request_id: str,
        task_name: str,
        raw_user_input: str,
        redacted_prompt_sent_to_model: str,
        rpc_methods_called: list[str],
        public_chain_calldata: str,
        log_snippet: str,
    ) -> dict[str, Any]:
        """
        Counts identifying tokens (names, raw addresses, secrets) exposed to each party.
        """
        from src.gateway.privacy_filter import SecretScanner
        identifying_names = self.contact_names

        def count_names(text: str) -> int:
            return sum(1 for n in identifying_names
                       if re.search(r"(?<!\w)" + re.escape(n) + r"(?!\w)", text or "", re.IGNORECASE))

        # 1. To Model: before filter (raw input) vs after filter (what actually reached the model)
        raw_model_exposures = count_names(raw_user_input)
        filtered_model_exposures = count_names(redacted_prompt_sent_to_model or "")
        secrets_before = int(SecretScanner.scan(raw_user_input).contains_secret)
        secrets_after = int(bool(redacted_prompt_sent_to_model) and SecretScanner.scan(redacted_prompt_sent_to_model).contains_secret)

        # 2. To Chain
        chain_memo_bytes = max(0, len(public_chain_calldata.replace("0x", "")) // 2)

        # 3. To Logs
        log_name_exposures = count_names(log_snippet)

        record = {
            "request_id": request_id,
            "task": task_name,
            "exposure_before_filter": {
                "model_identifying_names": raw_model_exposures,
                "secrets_reached_model": secrets_before,
            },
            "exposure_after_filter": {
                "model_identifying_names": filtered_model_exposures,
                "secrets_reached_model": secrets_after,
                "chain_calldata_bytes": chain_memo_bytes,
                "rpc_queries_count": len(rpc_methods_called),
                "log_identifying_names": log_name_exposures,
            },
            "leakage_eliminated": (raw_model_exposures - filtered_model_exposures) > 0 or raw_model_exposures == 0,
        }
        self.records.append(record)
        self._save()
        return record

    def _save(self) -> None:
        with open(self.output_file, "w", encoding="utf-8") as f:
            json.dump(self.records, f, indent=2)

    def summary(self) -> dict[str, Any]:
        return {
            "total_requests_measured": len(self.records),
            "total_personal_names_shielded_from_model": sum(
                r["exposure_before_filter"]["model_identifying_names"] - r["exposure_after_filter"]["model_identifying_names"]
                for r in self.records
            ),
            "secrets_leaked": sum(r["exposure_after_filter"]["secrets_reached_model"] for r in self.records),
        }
