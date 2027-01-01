"""The product's own text as negatives: every string literal in packages/*/src (messages, audit lines, labels, errors), with
template slots filled by realistic values (random document / permission / contact ids, amounts, tokens, names). None is a seed.
Literals that hold 4+ wordlist words in a row (a test mnemonic, the wordlist) are left out.

  python3 make_product_strings.py --repo <repo> --bip <bip39_english.txt> --out product_strings.jsonl
"""
import argparse, glob, json, os, random, re

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--repo", required=True); ap.add_argument("--bip", required=True); ap.add_argument("--out", required=True)
    a = ap.parse_args(); rng = random.Random(11); bip = set(open(a.bip).read().split())
    lit = re.compile(r'"((?:[^"\\\n]|\\.){12,400})"|`((?:[^`\\]|\\.){12,400})`')
    out = set()
    for f in glob.glob(os.path.join(a.repo, "packages", "*", "src", "**", "*.ts"), recursive=True):
        for m in lit.finditer(open(f, encoding="utf-8").read()):
            s = (m.group(1) or m.group(2)).replace("\\n", "\n").replace('\\"', '"')
            if " " not in s or s.startswith(("import ", "http")): continue
            words = re.findall(r"[a-z]+", s.lower()); run = best = 0
            for w in words: run = run + 1 if w in bip else 0; best = max(best, run)
            if best >= 4: continue
            out.add(s)
    b32 = "abcdefghijklmnopqrstuvwxyz234567"
    def fill(s):
        def one(_):
            r = rng.random()
            if r < 0.3: return rng.choice(["doc:", "perm:", "contact:", "op:", ""]) + "".join(rng.choice(b32) for _ in range(26))
            if r < 0.5: return str(round(rng.uniform(0, 500), rng.randint(0, 6)))
            if r < 0.65: return rng.choice(["USDC", "ETH", "Alice", "Cafe", "Bob Kumar", "Test DEX", "Vaibhav"])
            if r < 0.8: return f"2027-0{rng.randint(1, 9)}-{rng.randint(10, 28)}T0{rng.randint(1, 9)}:1{rng.randint(0, 9)}:00.000Z"
            return "0x" + "".join(rng.choice("0123456789abcdef") for _ in range(40))
        return re.sub(r"\$\{[^}]*\}", one, s)
    rows = [fill(s) for s in sorted(out) for _ in range(3)]
    # an agent's intent fields joined, as scanSecretAll joins them (action, payee, amount, token, a short memo)
    acts = ["transfer", "grant_allowance", "revoke_allowance", "nft_transfer", "swap", "explain_balance"]
    for _ in range(4000):
        memo = rng.choice(["", "", "rent", "dinner", "for the coffee", "invoice 2211", "refund", "monthly", "thanks!"])
        f = [rng.choice(acts), rng.choice(["contact:alice", "contact:bob", "contact:cafe", "perm:" + "".join(rng.choice(b32) for _ in range(12))]),
             rng.choice(["5", "0.01", "12.5", "7.10١0", "1e3", "250"]), rng.choice(["USDC", "ETH"])] + ([memo] if memo else [])
        rows.append("\n".join(f))
    rng.shuffle(rows)
    with open(a.out, "w") as fo:
        for r in rows: fo.write(json.dumps({"text": r}, ensure_ascii=False) + "\n")
    print(len(out), "literals ->", len(rows), "rows; e.g.", rows[:3])

if __name__ == "__main__":
    main()
