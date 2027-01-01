"""Step 3b: distil the bigger model (bert-mini, the teacher) into bert-tiny (the student, what the product ships).

The student learns the teacher's scores (soft targets, temperature T) as well as the labels, on the same training texts plus
extra unlabeled real text (Wikipedia, chat carriers, Hindi views), where the teacher's judgement is the only label.

  PYTHONPATH=./pylib python3 distill.py --teacher runs/mini_v4 --student base/bert_uncased_L-2_H-128_A-2 --data data_v4 --out runs/tiny_kd
"""
import argparse, json, math, os, random, time
import torch
import torch.nn.functional as F
from transformers import AutoTokenizer, AutoModelForSequenceClassification
from train import batches, encode, load, metrics, pick_device, predict, prep

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--teacher", required=True); ap.add_argument("--student", required=True); ap.add_argument("--data", required=True)
    ap.add_argument("--out", required=True); ap.add_argument("--extra", default=""); ap.add_argument("--epochs", type=int, default=5)
    ap.add_argument("--lr", type=float, default=2e-4); ap.add_argument("--bs", type=int, default=128); ap.add_argument("--T", type=float, default=2.0)
    ap.add_argument("--alpha", type=float, default=0.7); ap.add_argument("--max_len", type=int, default=160); ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args(); os.makedirs(a.out, exist_ok=True); rng = random.Random(a.seed); torch.manual_seed(a.seed)
    dev = pick_device(4.0)
    tok = AutoTokenizer.from_pretrained(a.student)   # both are uncased BERT: one vocabulary
    teacher = AutoModelForSequenceClassification.from_pretrained(a.teacher).to(dev).eval()
    student = AutoModelForSequenceClassification.from_pretrained(a.student, num_labels=2).to(dev)
    tr, va, te = (load(f"{a.data}/{s}.jsonl") for s in ("train", "val", "test"))
    if a.extra:   # unlabeled: the teacher's score is the target (label -1 = no hard label)
        ex = [{"text": json.loads(l)["text"], "label": -1, "src": "extra"} for l in open(a.extra)]; rng.shuffle(ex); tr = tr + ex[: len(tr) // 3]
    opt = torch.optim.AdamW(student.parameters(), lr=a.lr, weight_decay=0.01)
    steps = a.epochs * math.ceil(len(tr) / a.bs); warm = int(steps * 0.06)
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda s: min(1, (s + 1) / max(1, warm)) * max(0.0, (steps - s) / max(1, steps - warm)))
    best = -1; t0 = time.time(); step = 0
    for ep in range(a.epochs):
        student.train()
        for b in batches(tr, a.bs, True, rng):
            enc = encode(tok, b, a.max_len, rng, dev)
            with torch.no_grad(): tl = teacher(**enc).logits.float()
            sl = student(**enc).logits
            kd = F.kl_div(F.log_softmax(sl / a.T, -1), F.softmax(tl / a.T, -1), reduction="batchmean") * a.T * a.T
            y = torch.tensor([r["label"] for r in b], device=dev); has = y >= 0
            ce = F.cross_entropy(sl[has], y[has]) if has.any() else torch.zeros((), device=dev)
            loss = a.alpha * kd + (1 - a.alpha) * ce
            loss.backward(); torch.nn.utils.clip_grad_norm_(student.parameters(), 1.0); opt.step(); sched.step(); opt.zero_grad(); step += 1
            if step % 400 == 0: print(f"ep {ep} step {step}/{steps} kd {kd.item():.4f} ce {ce.item():.4f} {time.time() - t0:.0f}s", flush=True)
        m = metrics(va, predict(student, tok, va, dev, a.max_len)); print("val", ep, json.dumps(m), flush=True)
        score = m["auc"] + m["t0.9"]["recall"] - 20 * m["t0.9"]["fpr"]
        if score > best: best = score; student.save_pretrained(a.out); tok.save_pretrained(a.out); print("  saved", flush=True)
    student = AutoModelForSequenceClassification.from_pretrained(a.out).to(dev)
    p = predict(student, tok, te, dev, a.max_len); m = metrics(te, p); print("test", json.dumps(m))
    by = {}
    for r, pi in zip(te, p): by.setdefault(r["src"], []).append(pi >= 0.9)
    print("test, share predicted seed at t=0.9, by source:", {k: round(sum(v) / len(v), 4) for k, v in by.items()})

if __name__ == "__main__":
    main()
