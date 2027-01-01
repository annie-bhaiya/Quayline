"""Step 3 of the seed-phrase model: fine-tune a tiny pretrained BERT as a binary classifier (1 = contains seed-phrase material).

  CUDA_VISIBLE_DEVICES=0 PYTHONPATH=./pylib python3 train.py --base base/bert_uncased_L-2_H-128_A-2 --data data --out runs/tiny
"""
import argparse, json, math, os, random, time
import torch
from transformers import AutoTokenizer, AutoModelForSequenceClassification

def load(p): return [json.loads(l) for l in open(p)]

def pick_device(need_gb: float = 3.0) -> str:
    """The GPU with the most free memory right now (the server's GPUs are shared), or the CPU if none has `need_gb` free.
    Asks nvidia-smi: opening CUDA on a full GPU just to ask fails with out-of-memory."""
    import subprocess
    if not torch.cuda.is_available(): return "cpu"
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=index,memory.free", "--format=csv,noheader,nounits"], capture_output=True, text=True).stdout
        free = [(int(f) / 1024, int(i)) for i, f in (l.split(",") for l in out.strip().splitlines())]
    except Exception: return "cuda:0"
    vis = os.environ.get("CUDA_VISIBLE_DEVICES")
    if vis: allowed = [int(x) for x in vis.split(",")]; free = [(g, allowed.index(i)) for g, i in free if i in allowed]
    gb, i = max(free); print("free GPU memory (GB):", {j: round(g, 1) for g, j in free}, flush=True)
    if gb < need_gb: torch.set_num_threads(32); return "cpu"
    return f"cuda:{i}"

from seed_model import prep   # the product's own view of the text (privacy_layer/seed_model.py = seedModel.ts seedModelPrep)

def encode(tok, rows, max_len, rng, dev):
    """The batch as the product reads it. A label-0 text longer than one window is read from a random window (the product
    reads every window and keeps the highest score, so any window of a negative must score low); others from the start."""
    seqs = []
    for r in rows:
        ids = tok(prep(r["text"]), add_special_tokens=False)["input_ids"]; n = max_len - 2
        if len(ids) > n:
            s = rng.randint(0, len(ids) - n) if (rng is not None and r["label"] == 0) else 0
            ids = ids[s: s + n]
        seqs.append([tok.cls_token_id] + ids + [tok.sep_token_id])
    L = max(len(x) for x in seqs)
    ids = torch.tensor([x + [tok.pad_token_id] * (L - len(x)) for x in seqs], device=dev)
    att = torch.tensor([[1] * len(x) + [0] * (L - len(x)) for x in seqs], device=dev)
    return {"input_ids": ids, "attention_mask": att, "token_type_ids": torch.zeros_like(ids)}

def batches(rows, bs, shuffle, rng):
    idx = list(range(len(rows)))
    if shuffle: rng.shuffle(idx)
    for i in range(0, len(idx), bs): yield [rows[j] for j in idx[i:i + bs]]

@torch.no_grad()
def predict(model, tok, rows, dev, max_len, bs=512):
    model.eval(); out = []
    for b in batches(rows, bs, False, None):
        enc = tok([prep(r["text"]) for r in b], truncation=True, max_length=max_len, padding=True, return_tensors="pt").to(dev)
        out += torch.softmax(model(**enc).logits.float(), -1)[:, 1].tolist()
    return out

def metrics(rows, p):
    import bisect
    y = [r["label"] for r in rows]
    pos = sorted(pi for pi, yi in zip(p, y) if yi); neg = sorted(pi for pi, yi in zip(p, y) if not yi)
    auc = sum(bisect.bisect_left(neg, x) for x in pos) / max(1, len(pos) * len(neg))   # AUC by ranking
    res = {"auc": round(auc, 5)}
    for t in (0.5, 0.8, 0.9, 0.95):
        tp = sum(1 for x in pos if x >= t); fp = sum(1 for x in neg if x >= t)
        res[f"t{t}"] = {"recall": round(tp / max(1, len(pos)), 4), "fpr": round(fp / max(1, len(neg)), 5)}
    return res

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True); ap.add_argument("--data", default="data"); ap.add_argument("--out", required=True)
    ap.add_argument("--epochs", type=int, default=4); ap.add_argument("--lr", type=float, default=2e-4); ap.add_argument("--bs", type=int, default=128)
    ap.add_argument("--max_len", type=int, default=160); ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args(); os.makedirs(a.out, exist_ok=True); rng = random.Random(a.seed); torch.manual_seed(a.seed)
    dev = pick_device()
    tok = AutoTokenizer.from_pretrained(a.base)
    model = AutoModelForSequenceClassification.from_pretrained(a.base, num_labels=2).to(dev)
    tr, va, te = (load(f"{a.data}/{s}.jsonl") for s in ("train", "val", "test"))
    opt = torch.optim.AdamW(model.parameters(), lr=a.lr, weight_decay=0.01)
    steps = a.epochs * math.ceil(len(tr) / a.bs); warm = int(steps * 0.06)
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda s: min(1, (s + 1) / max(1, warm)) * max(0.0, (steps - s) / max(1, steps - warm)))
    best = -1; t0 = time.time(); step = 0
    for ep in range(a.epochs):
        model.train()
        for b in batches(tr, a.bs, True, rng):
            enc = encode(tok, b, a.max_len, rng, dev)
            y = torch.tensor([r["label"] for r in b], device=dev)
            loss = torch.nn.functional.cross_entropy(model(**enc).logits, y)
            loss.backward(); torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0); opt.step(); sched.step(); opt.zero_grad(); step += 1
            if step % 200 == 0: print(f"ep {ep} step {step}/{steps} loss {loss.item():.4f} {time.time() - t0:.0f}s", flush=True)
        m = metrics(va, predict(model, tok, va, dev, a.max_len)); print("val", ep, json.dumps(m), flush=True)
        score = m["auc"] + m["t0.9"]["recall"] - 20 * m["t0.9"]["fpr"]
        if score > best: best = score; model.save_pretrained(a.out); tok.save_pretrained(a.out); print("  saved", flush=True)
    model = AutoModelForSequenceClassification.from_pretrained(a.out).to(dev)
    p = predict(model, tok, te, dev, a.max_len); m = metrics(te, p); print("test", json.dumps(m))
    by = {}
    for r, pi in zip(te, p): by.setdefault(r["src"], []).append(pi >= 0.9)
    print("test, share predicted seed at t=0.9, by source:", {k: round(sum(v) / len(v), 4) for k, v in by.items()})
    json.dump({"test": m, "by_src": {k: sum(v) / len(v) for k, v in by.items()}}, open(f"{a.out}/metrics.json", "w"), indent=1)

if __name__ == "__main__":
    main()
