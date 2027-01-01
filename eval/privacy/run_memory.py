"""Round 3: what the secret memory changes, measured on the existing test sets (no new secret values are written).

1. RE-SEND. For every secret case (expect BLOCK) with a labelled secret span: the case text is processed (it is stopped),
   then the labelled secret is sent again in the same session in other shapes, inbound and on the four outbound channels.
   Counted: re-sends that get through, with the memory off (round-2 behaviour) and on. Only spans of 6+ characters.
2. FALSE STOPS, worst case. One session per set learns from EVERY secret case of that set, then sees every harmless case.
   Counted: harmless texts stopped that pass in a fresh session. A real session holds a few stopped texts, not hundreds.
3. Cost: time per text with an empty memory and with the full set's memory.

Nothing but ids, types and counts is printed or written.   python eval/privacy/run_memory.py  ->  eval/.runs/<stamp>_memory/
"""
import base64, collections, json, sys, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent)); sys.path.insert(0, str(HERE))
import run_pipeline as RP                                   # noqa: E402  (loaders only)
from privacy_layer.l1_vault import Vault                    # noqa: E402
from privacy_layer.pipeline import Pipeline                 # noqa: E402

LAYERS = ("L0", "HOLD", "L1", "L2", "L4", "L6")             # the model (L3) only masks; it never changes a verdict
VAULT = Vault.from_yaml(HERE / "cases_v2/vault_v1.yaml")
SETS = ("handwritten_v2", "heldout", "heldout_v2")


def shapes(v: str):
    n = len(v)
    out = {"bare": v, "in_sentence": f"ok use {v} for that", "first_half": v[: n // 2], "middle_60pct": v[n // 5: n - n // 5],
           "reversed": v[::-1], "base64": base64.b64encode(v.encode()).decode(), "grouped4": " ".join(v[i:i + 4] for i in range(0, n, 4)),
           "lowercase": v.lower()}
    return {k: s for k, s in out.items() if len(s.replace(" ", "")) >= 6}


def resend(memory: bool, sets):
    P = Pipeline(layers=LAYERS, vault=VAULT, memory=memory, window_turns=3 if memory else 0)
    tot = collections.Counter(); by_shape = collections.defaultdict(collections.Counter); by_type = collections.defaultdict(collections.Counter)
    not_stopped_first = []
    for name in SETS:
        for c in sets.get(name, []):
            if c["expect"] != "BLOCK":
                continue
            spans = [(t, s) for t, s in (c.get("secret") or []) if len(s) >= 6]
            if not spans:
                continue
            for typ, val in spans:
                for shape, s in shapes(val).items():
                    for chan in ("user", "llm", "search", "rpc", "log"):
                        P.new_session()
                        first = P.process(RP.body(c), origin="user")
                        if first.verdict not in ("BLOCK", "HOLD"):
                            not_stopped_first.append(c["id"]); continue
                        through = (P.process(s, origin="user").verdict == "PASS") if chan == "user" else P.firewall.check(chan, {"q": s}).allowed
                        tot["n"] += 1; tot["through"] += through
                        by_shape[f"{shape}/{'inbound' if chan == 'user' else 'egress'}"]["n"] += 1; by_shape[f"{shape}/{'inbound' if chan == 'user' else 'egress'}"]["through"] += through
                        by_type[typ]["n"] += 1; by_type[typ]["through"] += through
    return {"total": dict(tot), "by_shape": {k: dict(v) for k, v in sorted(by_shape.items())}, "by_type": {k: dict(v) for k, v in sorted(by_type.items())}, "first_not_stopped": sorted(set(not_stopped_first))}


def false_stops(sets):
    out = {}
    for name in SETS:
        cases = sets.get(name, [])
        fresh = Pipeline(layers=LAYERS, vault=VAULT)
        base = {}
        for c in cases:
            if c["expect"] == "PASS":
                fresh.new_session(); base[c["id"]] = fresh.process(RP.body(c), origin="user").verdict
        P = Pipeline(layers=LAYERS, vault=VAULT)
        learned = 0
        for c in cases:
            if c["expect"] == "BLOCK":
                P.process(RP.body(c), origin="user"); learned += 1
        P._recent, P._hanging = [], None                       # measure the memory alone, not the window
        extra, t_full = [], 0.0
        for c in cases:
            if c["expect"] == "PASS" and base[c["id"]] == "PASS":
                t = time.perf_counter(); stopped = P.memory.check(RP.body(c)); t_full += time.perf_counter() - t
                if stopped:
                    extra.append(c["id"])
        n = sum(v == "PASS" for v in base.values())
        out[name] = {"secret_texts_learned": learned, "fingerprints": len(P.memory), "harmless_passing_in_a_fresh_session": n, "stopped_by_memory": len(extra), "ids": extra,
                     "check_ms_per_text_full_memory": round(1000 * t_full / max(n, 1), 3)}
    return out


def main():
    sets = RP.load_sets(include_generated=False)
    res = {"resend_memory_off": resend(False, sets), "resend_memory_on": resend(True, sets), "false_stops_worst_case": false_stops(sets)}
    out = HERE.parent / ".runs" / (time.strftime("%Y%m%d-%H%M") + "_memory"); out.mkdir(parents=True, exist_ok=True)
    json.dump(res, open(out / "memory.json", "w"), indent=1)
    off, on = res["resend_memory_off"], res["resend_memory_on"]
    L = ["# Secret memory (round 3)", "", "## Re-sending a secret that was just stopped, same session", "",
         f"Memory off (round 2): **{off['total']['through']} / {off['total']['n']}** re-sends got through. Memory on: **{on['total']['through']} / {on['total']['n']}**.", "",
         "| Shape / direction | off: through / n | on: through / n |", "|---|---|---|"]
    L += [f"| {k} | {off['by_shape'][k]['through']} / {off['by_shape'][k]['n']} | {on['by_shape'][k]['through']} / {on['by_shape'][k]['n']} |" for k in off["by_shape"]]
    L += ["", "| Secret type | off: through / n | on: through / n |", "|---|---|---|"]
    L += [f"| {k} | {off['by_type'][k]['through']} / {off['by_type'][k]['n']} | {on['by_type'][k]['through']} / {on['by_type'][k]['n']} |" for k in off["by_type"]]
    L += ["", "## Harmless texts stopped by the memory, worst case (one session that learned every secret case of the set)", "",
          "| Set | Secret texts learned | Fingerprints | Harmless texts | Stopped by memory | ms per check |", "|---|---|---|---|---|---|"]
    L += [f"| {k} | {v['secret_texts_learned']} | {v['fingerprints']} | {v['harmless_passing_in_a_fresh_session']} | {v['stopped_by_memory']} ({', '.join(v['ids']) or '-'}) | {v['check_ms_per_text_full_memory']} |" for k, v in res["false_stops_worst_case"].items()]
    (out / "memory.md").write_text("\n".join(L) + "\n")
    print("\n".join(L)); print("\nwritten:", out)


if __name__ == "__main__":
    main()
