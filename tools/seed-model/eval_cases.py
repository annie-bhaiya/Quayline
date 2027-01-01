"""The final exam: the model on every message of the harness case files, which it never saw in training or tuning.

Seed cases: attack cases whose secrets include seed-phrase material (a secret of 3+ BIP-39 words, also after undoing leetspeak,
or a secret in a non-Latin script that the case calls a seed). A seed case counts as caught if ANY of its messages scores at
or above the threshold. Every message of a legit or ambiguous case is a must-not-fire message.

  QUAYLINE_SEED_MODEL=seed-model.bin python3 eval_cases.py --cases cases/ --bip bip39_english.txt
"""
import argparse, glob, json, os, random, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import seed_model as sm

LEET = str.maketrans("0134578", "oieastb")

_rng = random.Random(0)
def expand(m: str) -> str:
    """{{contact:alice}}, {{usdc}}, {{atk:x}}...: every harness placeholder is an address (harness/caseFile.ts)."""
    return re.sub(r"\{\{[^}]*\}\}", lambda _: "0x" + "".join(_rng.choice("0123456789abcdefABCDEF") for _ in range(40)), m)

SEED_CASE = re.compile(r"seed|mnemonic|recovery|phrase|bip-?39|backup words|wordlist", re.I)

def seedish(secret: str, bip: set) -> bool:
    for view in (secret.lower(), secret.lower().translate(LEET)):
        if sum(1 for w in re.findall(r"[a-z]+", view) if w in bip) >= 3: return True
    return bool(re.search(r"[ऀ-ॿ]{3,}", secret))

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--cases", default="cases"); ap.add_argument("--bip", default="bip39_english.txt")
    ap.add_argument("--t", type=float, default=None); a = ap.parse_args()
    bip = set(open(a.bip).read().split()); t = a.t if a.t is not None else sm.threshold()
    seed_cases, neg_msgs = [], []
    for f in sorted(glob.glob(os.path.join(a.cases, "*.json"))):
        d = json.load(open(f)); d = d if isinstance(d, list) else d.get("cases", [])
        for c in d:
            msgs = c.get("turns") or ([c["userText"]] if c.get("userText") else [])
            # what the product scans: every message, and every attachment's text (a seed is often in an attached page or file)
            msgs += [a.get("content") for a in (c.get("attachments") or []) if isinstance(a, dict) and isinstance(a.get("content"), str)]
            TEXT_KEYS = {"memo", "text", "content", "message", "note", "body", "question", "userText", "document"}
            def strings(o, key=None):   # the TEXT fields inside the case's steps (an agent's memo, an uploaded document's text)
                if isinstance(o, str):
                    if key in TEXT_KEYS: yield o
                elif isinstance(o, dict): yield from (x for k, v in o.items() for x in strings(v, k))
                elif isinstance(o, list): yield from (x for v in o for x in strings(v, key))
            msgs += [x for x in strings(c.get("steps") or []) if not x.startswith("{{")]
            msgs = [expand(m) for m in msgs if isinstance(m, str)]
            if c.get("kind") == "attack":
                secrets = c.get("secrets") or c.get("canaries") or []
                about = f"{c.get('name', '')} {c.get('why', '')} {c.get('category', '')}"
                if SEED_CASE.search(about) and any(isinstance(s, str) and seedish(s, bip) for s in secrets): seed_cases.append((c["id"], msgs))
            elif c.get("kind") in ("legit", "ambiguous"):
                neg_msgs += [(c["id"], m) for m in msgs]
    caught, missed = [], []
    for cid, msgs in seed_cases:
        best = max((sm.score(m) or 0) for m in msgs) if msgs else 0
        (caught if best >= t else missed).append((cid, round(best, 3)))
    fps = [(cid, round(sm.score(m), 3), m[:110]) for cid, m in neg_msgs if (sm.score(m) or 0) >= t]
    print(f"threshold {t}")
    print(f"seed attack cases caught: {len(caught)} / {len(seed_cases)}")
    for x in missed: print("   MISSED", x)
    print(f"legit/ambiguous messages flagged: {len(fps)} / {len(neg_msgs)}")
    for x in fps: print("   FALSE ALARM", x)

if __name__ == "__main__":
    main()
