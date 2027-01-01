"""Real source code as negatives: chunks of Python (the standard library and installed packages) and JavaScript / TypeScript
(node_modules). Identifiers such as random, torch, manual, token are BIP-39 words; code is not a seed.

  python3 make_code.py --out code_chunks.jsonl --n 30000
"""
import argparse, glob, json, os, random, sys, sysconfig

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--out", required=True); ap.add_argument("--n", type=int, default=30000)
    ap.add_argument("--node_modules", default=os.path.expanduser("~/al/QUAYLINE/node_modules")); a = ap.parse_args()
    rng = random.Random(7)
    py = glob.glob(os.path.join(sysconfig.get_paths()["stdlib"], "**", "*.py"), recursive=True) + \
         glob.glob(os.path.join(sysconfig.get_paths()["purelib"], "**", "*.py"), recursive=True)
    js = [f for f in glob.glob(os.path.join(a.node_modules, "**", "*.[jt]s"), recursive=True) if ".min." not in f and "/test" not in f]
    files = rng.sample(py, min(len(py), 6000)) + rng.sample(js, min(len(js), 6000))
    out = []
    for f in files:
        try: lines = open(f, encoding="utf-8", errors="ignore").read().split("\n")
        except OSError: continue
        if len(lines) < 5: continue
        for _ in range(3):
            s = rng.randint(0, max(0, len(lines) - 4)); chunk = "\n".join(lines[s: s + rng.randint(3, 15)]).strip()
            if 30 <= len(chunk) <= 900 and "mnemonic" not in chunk.lower() and "seed phrase" not in chunk.lower(): out.append(chunk)
    rng.shuffle(out)
    with open(a.out, "w") as fo:
        for c in out[: a.n]: fo.write(json.dumps({"text": c}) + "\n")
    print(len(py), "py files,", len(js), "js/ts files ->", min(len(out), a.n), "chunks")

if __name__ == "__main__":
    main()
