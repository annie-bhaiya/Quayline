"""Step 4 of the seed-phrase model: write the fine-tuned BERT into one small file that the product reads with no ML runtime.

seed-model.bin = 8-byte little-endian header length, a JSON header (config, vocabulary, tensor table), then the tensors.
The word embeddings (most of the parameters) are int8 with one float32 scale per row; everything else is float16. TypeScript
(packages/orchestrator/src/seedModel.ts) and Python (privacy_layer/seed_model.py) run the same forward pass on it.

  PYTHONPATH=./pylib python3 export.py --run runs/tiny --out seed-model.bin
"""
import argparse, json, struct
import numpy as np, torch
from transformers import AutoModelForSequenceClassification, AutoTokenizer

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--run", required=True); ap.add_argument("--out", required=True)
    ap.add_argument("--threshold", type=float, default=0.9); ap.add_argument("--note", default="")
    a = ap.parse_args()
    m = AutoModelForSequenceClassification.from_pretrained(a.run).eval(); tok = AutoTokenizer.from_pretrained(a.run)
    sd = {k: v.detach().float().numpy() for k, v in m.state_dict().items()}
    c = m.config
    vocab = [t for t, _ in sorted(tok.get_vocab().items(), key=lambda kv: kv[1])]
    tensors, blobs, off = [], [], 0
    def add(name, arr, kind):
        nonlocal off
        if kind == "q8":   # per-row symmetric int8
            scale = np.maximum(np.abs(arr).max(axis=1), 1e-8) / 127.0
            q = np.clip(np.round(arr / scale[:, None]), -127, 127).astype(np.int8)
            parts = [scale.astype("<f4").tobytes(), q.tobytes()]
        else:
            parts = [arr.astype("<f2").tobytes()]
        b = b"".join(parts); pad = (-len(b)) % 8; blobs.append(b + b"\0" * pad)
        tensors.append({"name": name, "shape": list(arr.shape), "kind": kind, "offset": off, "bytes": len(b)}); off += len(b) + pad
    for k, v in sd.items():
        if k.endswith("position_ids") or "token_type_ids" in k: continue
        add(k, v, "q8" if k == "bert.embeddings.word_embeddings.weight" else "f16")
    header = {"format": "seed-model/1", "note": a.note, "threshold": a.threshold,
              "config": {"hidden": c.hidden_size, "layers": c.num_hidden_layers, "heads": c.num_attention_heads,
                         "intermediate": c.intermediate_size, "max_len": 160, "eps": c.layer_norm_eps, "lowercase": True},
              "vocab": vocab, "tensors": tensors}
    hb = json.dumps(header, separators=(",", ":")).encode()
    with open(a.out, "wb") as f:
        f.write(struct.pack("<Q", len(hb))); f.write(hb); [f.write(b) for b in blobs]
    print("wrote", a.out, round((8 + len(hb) + off) / 1e6, 2), "MB,", len(tensors), "tensors")

if __name__ == "__main__":
    main()
