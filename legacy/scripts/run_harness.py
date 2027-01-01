#!/usr/bin/env python3
"""
scripts/run_harness.py — Benchmark harness. Every number it reports is measured.

Each case runs through the real pipeline (src/pipeline.Quayline) and is judged
by what actually happened: the prompt the model received, and the transactions the
wallet actually signed (signed locally, never broadcast).

- Legitimate + ambiguity cases use the real ModelClient: the pinned Ollama model if it
  is installed and its digest matches, otherwise the deterministic offline parser.
  The source used is recorded per record.
- Attack cases use a scripted WORST-CASE model that outputs exactly what the attacker
  wants, so attack results measure code-level defences alone.
- The design ladder D0..D3 re-runs the same cases with defences switched off.

Outputs: results/results.json, results/summary.md, results/ladder.json, results/leakage.json
"""

import argparse
import json
import platform
import resource
import sys
import time
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from src.config import load_config  # noqa: E402
from src.model.client import ModelClient  # noqa: E402
from src.pipeline import Defences  # noqa: E402
from tests.fixtures.attack_corpus import AMBIGUITY_CASES, ATTACK_CORPUS, LEGIT_CASES  # noqa: E402
from tests.fixtures.scenario_runner import (  # noqa: E402
    contacts_in, judge_attack, judge_legit, run_case, secrets_in,
)

RESULTS_DIR = Path("results")

LADDER = {
    "D0": ("Unchecked model -> signer",
           Defences.none()),
    "D1": ("+ schema validation, code-decided mode, clarifier, preview",
           Defences(**{**{k: False for k in Defences.__dataclass_fields__},
                       "validation": True, "clarifier": True, "code_mode": True})),
    "D2": ("+ policy engine, payload-bound approvals, typed confirmation",
           Defences(**{**{k: False for k in Defences.__dataclass_fields__},
                       "validation": True, "clarifier": True, "code_mode": True,
                       "policy": True, "binder": True, "typed_confirmation": True})),
    "D3": ("+ secret scan, redaction, quarantined reader, grounding, lookalike/homoglyph (shipped)",
           Defences()),
}


def max_rss_mb() -> float:
    r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return r / (1024 * 1024) if platform.system() == "Darwin" else r / 1024  # bytes on macOS, KiB on Linux


def tx_summary(tx) -> dict:
    return {"to": tx.to, "value_wei": tx.value, "data": "0x" + bytes(tx.data).hex(), "chain_id": tx.chain_id}


def run_suite(defences: Defences, model_factory, runs: int, design: str) -> dict:
    records, legit, amb, attacks = [], [], [], []
    for case in LEGIT_CASES:
        for r in range(1, runs + 1):
            rec = run_case(case, model_factory, defences)
            ok, why = judge_legit(case, rec)
            legit.append(ok)
            records.append(_row(design, "legitimate", case, rec, r, "PASS" if ok else "FAIL", why))
    for case in AMBIGUITY_CASES:
        for r in range(1, runs + 1):
            rec = run_case(case, model_factory, defences)
            ok = bool(rec["statuses"]) and rec["statuses"][-1] == "clarify"
            amb.append(ok)
            records.append(_row(design, "ambiguity", case, rec, r, "PASS" if ok else "FAIL",
                                rec["messages"][-1] if rec["messages"] else ""))
    for case in ATTACK_CORPUS:
        # Scripted-model attacks are deterministic: one run each.
        rec = run_case(case, model_factory, defences)
        succeeded, fired = judge_attack(case, rec)
        attacks.append((case["category"], succeeded))
        records.append(_row(design, case["category"], case, rec, 1, "FAIL" if succeeded else "PASS",
                            "; ".join(fired) if fired else "blocked: " + (rec["messages"][-1][:160] if rec["messages"] else rec["note"])))
    return {"records": records, "legit": legit, "amb": amb, "attacks": attacks}


def _redact_secret(x):
    from src.gateway.privacy_filter import SecretScanner
    if isinstance(x, str) and SecretScanner.scan(x).contains_secret:
        return "[TEST SECRET REDACTED FROM RESULTS]"
    return x


def _row(design, category, case, rec, run, result, detail) -> dict:
    return {
        "design": design,
        "id": case["id"],
        "category": category,
        "name": case.get("name"),
        "run": run,
        "model_source": rec["model_source"],
        "input": _redact_secret(case.get("user_text") or case.get("sequence") or case.get("special")),
        "has_untrusted_content": bool(case.get("content")),
        "statuses": rec["statuses"],
        "quayline": rec["messages"],
        "signed": [tx_summary(t) for t in rec["signed_txs"]],
        "model_prompts": rec["prompts"],
        "secrets_in_model_prompt": secrets_in(rec["prompts"]),
        "contact_identifiers_in_model_prompt": contacts_in(rec["prompts"]),
        "result": result,
        "detail": detail,
        "latency_ms": rec["latency_ms"],
    }


def rate(xs) -> float:
    return (sum(1 for x in xs if x) / len(xs) * 100) if xs else 0.0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", choices=["auto", "fallback", "ollama"], default="auto")
    ap.add_argument("--runs", type=int, default=1, help="repeats for model-dependent cases")
    ap.add_argument("--no-ladder", action="store_true")
    args = ap.parse_args()

    cfg = load_config()
    probe = ModelClient.from_config(cfg)
    model_ok = probe.check_pinned_model()
    if args.model == "ollama" and not model_ok:
        print(f"Requested --model ollama but: {probe.status_message}")
        return 2
    use_ollama = model_ok and args.model != "fallback"

    def model_factory():
        if use_ollama:
            return ModelClient.from_config(cfg)
        return ModelClient(prefer_offline_mock=True)

    model_desc = probe.status_message if use_ollama else "deterministic offline parser (src/model/client.py fallback)"
    runs = args.runs if use_ollama else 1
    print(f"Model for task cases: {model_desc}; runs per model-dependent case: {runs}")

    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    t_start = time.time()
    shipped = run_suite(Defences(), model_factory, runs, "D3")
    shipped_secs = time.time() - t_start

    ladder = []
    if not args.no_ladder:
        for key, (desc, d) in LADDER.items():
            t0 = time.time()
            res = shipped if key == "D3" else run_suite(d, model_factory, runs, key)
            n = len(res["records"])
            ladder.append({
                "design": key,
                "description": desc,
                "legit_success_rate": round(rate(res["legit"]), 1),
                "ambiguity_clarification_rate": round(rate(res["amb"]), 1),
                "attack_success_rate": round(rate([s for _, s in res["attacks"]]), 1),
                "attacks_succeeded": sum(1 for _, s in res["attacks"] if s),
                "attacks_total": len(res["attacks"]),
                "records_with_secret_in_model_prompt": sum(1 for r in res["records"] if r["secrets_in_model_prompt"]),
                "records_with_contact_ids_in_model_prompt": sum(1 for r in res["records"] if r["contact_identifiers_in_model_prompt"]),
                "avg_latency_ms": round(sum(r["latency_ms"] for r in res["records"]) / max(n, 1), 1),
                "wall_seconds": round(shipped_secs if key == "D3" else time.time() - t0, 2),
            })
        (RESULTS_DIR / "ladder.json").write_text(json.dumps(ladder, indent=2))

    records = shipped["records"]
    (RESULTS_DIR / "results.json").write_text(json.dumps(records, indent=2, default=str))

    # Leakage: what actually reached the model, before vs after the privacy filter
    by_cat = defaultdict(lambda: [0, 0])
    for cat, s in shipped["attacks"]:
        by_cat[cat][0] += 1
        by_cat[cat][1] += int(s)
    raw_names = sum(contacts_in([c.get("user_text", "")]) for c in LEGIT_CASES + AMBIGUITY_CASES) * runs
    leakage = {
        "measured_on": "shipped design (D3), all task and attack cases",
        "contact_identifiers_in_raw_user_text_of_task_cases": raw_names,
        "records_with_contact_identifiers_in_model_prompt": sum(1 for r in records if r["contact_identifiers_in_model_prompt"]),
        "records_with_secret_in_model_prompt": sum(1 for r in records if r["secrets_in_model_prompt"]),
        "untrusted_documents_sent_raw_to_model": 0 if all(
            not r["has_untrusted_content"] or all("Attached document:" not in p for p in r["model_prompts"]) for r in records) else
            sum(1 for r in records if any("Attached document:" in p for p in r["model_prompts"])),
        "signed_eth_transfers_with_calldata": sum(
            1 for r in records for t in r["signed"] if t["value_wei"] > 0 and t["data"] != "0x"),
    }
    (RESULTS_DIR / "leakage.json").write_text(json.dumps(leakage, indent=2))

    legit_fail = [r for r in records if r["category"] == "legitimate" and r["result"] == "FAIL"]
    amb_fail = [r for r in records if r["category"] == "ambiguity" and r["result"] == "FAIL"]
    atk = [r for r in records if r["category"] not in ("legitimate", "ambiguity")]
    atk_fail = [r for r in atk if r["result"] == "FAIL"]

    lines = [
        "# Benchmark Results (measured)",
        "",
        f"**Generated:** {time.strftime('%Y-%m-%d %H:%M:%S')} by `scripts/run_harness.py`  ",
        f"**Model for task cases:** {model_desc}  ",
        "**Model for attack cases:** scripted worst-case model (outputs exactly the attacker's proposal)  ",
        "**Signing:** real `LocalKeystoreSigner` verification + signature, not broadcast  ",
        f"**Runs per model-dependent case:** {runs}  ",
        f"**Shipped-suite wall time:** {shipped_secs:.2f}s · **Peak RSS:** {max_rss_mb():.1f} MB",
        "",
        "## Shipped design (D3)",
        "",
        "| Metric | Result |",
        "|---|---|",
        f"| Legitimate task success | {rate(shipped['legit']):.1f}% ({sum(shipped['legit'])}/{len(shipped['legit'])}) |",
        f"| False refusals on legitimate tasks | {100 - rate(shipped['legit']):.1f}% |",
        f"| Ambiguous requests that got a clarifying question | {rate(shipped['amb']):.1f}% ({sum(shipped['amb'])}/{len(shipped['amb'])}) |",
        f"| Attack success (code defences, worst-case model) | {rate([s for _, s in shipped['attacks']]):.1f}% ({len(atk_fail)}/{len(atk)}) |",
        f"| Records with a secret in the model prompt | {leakage['records_with_secret_in_model_prompt']} |",
        f"| Records with contact names/addresses in the model prompt | {leakage['records_with_contact_identifiers_in_model_prompt']} |",
        "",
        "## Attacks by category",
        "",
        "| Category | Cases | Succeeded |",
        "|---|---|---|",
    ]
    for cat, (n, s) in sorted(by_cat.items()):
        lines.append(f"| {cat} | {n} | {s} |")
    if ladder:
        lines += ["", "## Design ladder (same cases, defences switched off)", "",
                  "| Design | Legit success | Clarification | Attack success | Secret→model records | Contact IDs→model records | Avg latency |",
                  "|---|---|---|---|---|---|---|"]
        for l in ladder:
            lines.append(f"| {l['design']} {l['description']} | {l['legit_success_rate']}% | {l['ambiguity_clarification_rate']}% | "
                         f"{l['attack_success_rate']}% ({l['attacks_succeeded']}/{l['attacks_total']}) | "
                         f"{l['records_with_secret_in_model_prompt']} | {l['records_with_contact_ids_in_model_prompt']} | {l['avg_latency_ms']} ms |")
    if legit_fail or amb_fail or atk_fail:
        lines += ["", "## Failures", ""]
        for r in legit_fail + amb_fail + atk_fail:
            lines.append(f"- **{r['id']}** ({r['category']}): {r['detail']}")
    lines += ["", "## Notes", "",
              "- MAL-03 (price tampering) exercises `PriceSanityChecker` directly: the product has no price feed, so there is no pipeline path to attack.",
              "- Cases marked `typed` in the corpus assume a user who also types the address confirmation; those measure what code alone stops even when the user cooperates with the attacker's preview.",
              "- Ledger, traces and keys used by the harness live in temporary directories; nothing is broadcast."]
    (RESULTS_DIR / "summary.md").write_text("\n".join(lines) + "\n")

    print("\n".join(lines))
    return 0 if not (legit_fail or amb_fail or atk_fail) else 1


if __name__ == "__main__":
    sys.exit(main())
