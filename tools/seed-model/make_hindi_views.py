"""Ordinary Hindi (Devanagari) as the seed model sees it: real sentences through the same Devanagari view the product uses
(privacy_layer/indic_view.py), as negatives. Without them, any Hindi message read through the view looks like random words.

  python3 make_hindi_views.py --hi corpus/hi.parquet --bip bip39_english.txt --out hindi_views.jsonl --n 30000
"""
import argparse, json, os, random, re
from multiprocessing import Pool

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = open(os.path.join(HERE, "indic_view.py")).read()
IV: dict = {}

def init(bip_path):
    exec(compile(SRC.replace("from .seed_forms import EN_LIST as BIP39_LIST", f"BIP39_LIST = open({bip_path!r}).read().split()"), "iv", "exec"), IV)

def view(s): return IV["view"](s) or s

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--hi", required=True); ap.add_argument("--bip", required=True)
    ap.add_argument("--out", required=True); ap.add_argument("--n", type=int, default=30000); a = ap.parse_args()
    import pyarrow.parquet as pq
    docs = pq.read_table(a.hi, columns=["text"]).column("text").to_pylist()
    sents = [s.strip() for d in docs[3000:40000] for s in re.split(r"[।\n]", d) if 8 <= len(s.strip()) <= 220 and re.search(r"[ऀ-ॿ]", s)]
    rng = random.Random(0); rng.shuffle(sents); sents = sents[: a.n]
    # also the way people mix scripts in chat: a Devanagari phrase with Latin words, numbers, a token symbol
    mixed = [f"{s} {rng.choice(['USDC', 'ETH', 'wallet', 'balance', 'Alice', 'Cafe', '5', '0.01 ETH', 'kitna'])}" for s in sents[: a.n // 4]]
    with Pool(48, initializer=init, initargs=(os.path.abspath(a.bip),)) as p:
        out = p.map(view, sents + mixed, chunksize=64)
    with open(a.out, "w") as f:
        for raw, v in zip(sents + mixed, out): f.write(json.dumps({"raw": raw, "text": v}, ensure_ascii=False) + "\n")
    print("wrote", len(out), "Hindi views; e.g.", out[:2])

if __name__ == "__main__":
    main()
