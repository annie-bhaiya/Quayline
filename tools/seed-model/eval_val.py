"""Validation the way the product reads text: the exported file, the numpy runtime (same as TypeScript), every window, hex masked.
The training scripts' own metrics read only the first window of each text.

  QUAYLINE_SEED_MODEL=model.bin python3 eval_val.py data_v5/val.jsonl
"""
import collections, json, sys
import seed_model as sm

rows = [json.loads(l) for l in open(sys.argv[1])]
sc = [(sm.score(r["text"]), r) for r in rows]
P = sum(1 for _, r in sc if r["label"]); N = len(sc) - P
for t in (0.8, 0.9, 0.95, 0.98, 0.99):
    tp = sum(1 for s, r in sc if r["label"] and s >= t); fp = sum(1 for s, r in sc if not r["label"] and s >= t)
    print(f"t={t}: catches {tp / P:.4f} of seed material, false alarms {fp / N:.5f} ({fp} of {N})")
print("false alarms at 0.9 by source:", dict(collections.Counter(r["src"] for s, r in sc if not r["label"] and s >= 0.9)))
