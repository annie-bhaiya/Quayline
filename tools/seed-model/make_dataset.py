"""Step 2 of the seed-phrase model: labelled examples from carriers (gen_carriers.py), real text and REAL random mnemonics.

Label 1 = the text contains seed-phrase material: 3 or more words of a real BIP-39 mnemonic, in any form.
Label 0 = everything else.

Positives: a fresh random mnemonic (valid checksum) for every example. Fragment shapes and written forms are sampled at random
(which words, how many, separators, numbering, case, typos, glued, leetspeak...), then placed in a carrier, in a real sentence, or
alone. Negatives: carriers without a slot, real sentences, and the SAME seed carriers filled with ordinary non-BIP-39 words (so the
model has to read the words, not just the context). Everything is split by carrier, so a test example never reuses a training one.

  python3 make_dataset.py --carriers carriers.jsonl --wiki corpus/wiki_sents.txt --bip bip39_english.txt --out data/
"""
import argparse, hashlib, json, os, random, re

SEPS = [" ", " ", " ", ", ", ",", "\n", " - ", " | ", " / ", "  ", "; ", " . "]
LEET = {"a": "4", "e": "3", "i": "1", "o": "0", "s": "5", "t": "7", "g": "9", "b": "8", "l": "1", "z": "2"}

def addr(rng): return "0x" + "".join(rng.choice("0123456789abcdefABCDEF") for _ in range(40))
B32 = "abcdefghijklmnopqrstuvwxyz234567"; B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"; AN = "abcdefghijklmnopqrstuvwxyz0123456789"
def ident(rng):
    """An ID people paste: a UUID, an IPFS CID, a booking or order reference, a tx hash, a random token."""
    r = rng.random(); h = lambda n: "".join(rng.choice("0123456789abcdef") for _ in range(n))
    if r < 0.2: return f"{h(8)}-{h(4)}-{h(4)}-{h(4)}-{h(12)}"
    if r < 0.4: return "bafy" + "".join(rng.choice(B32) for _ in range(55))
    if r < 0.55: return "Qm" + "".join(rng.choice(B58) for _ in range(44))
    if r < 0.7: return "".join(rng.choice(AN.upper()) for _ in range(rng.randint(5, 10)))
    if r < 0.8: return "0x" + h(64)
    if r < 0.92: return rng.choice(["doc:", "perm:", "contact:", "op:", ""]) + "".join(rng.choice(B32) for _ in range(rng.randint(12, 30)))
    return "".join(rng.choice(AN) for _ in range(rng.randint(12, 40)))

def noise(rng):
    r = rng.random()
    if r < 0.15: return ident(rng)
    if r < 0.4: return addr(rng)
    if r < 0.6: return "0x" + "".join(rng.choice("0123456789abcdef") for _ in range(rng.choice([8, 64, 136, 200])))
    if r < 0.8: return json.dumps({"to": addr(rng), "value": str(rng.randint(0, 10**18)), "data": "0x" + "".join(rng.choice("0123456789abcdef") for _ in range(rng.choice([8, 72, 136])))})
    return json.dumps({"types": {"EIP712Domain": [{"name": "name", "type": "string"}], "Permit": [{"name": "owner", "type": "address"}]},
                       "message": {"owner": addr(rng), "spender": addr(rng), "value": str(rng.randint(1, 10**9))}})
def with_noise(rng, text):
    """An address, hash or transaction JSON next to the text, as wallet messages often have (in both classes alike)."""
    if rng.random() >= 0.22: return text
    return text + rng.choice([" ", "\n", " to ", " - "]) + noise(rng) if rng.random() < 0.6 else noise(rng) + rng.choice([" ", "\n"]) + text

def mnemonic(rng, bip, n_words):
    ent_bits = n_words * 11 * 32 // 33
    ent = rng.getrandbits(ent_bits).to_bytes(ent_bits // 8, "big")
    cs = n_words * 11 - ent_bits
    h = bin(int.from_bytes(hashlib.sha256(ent).digest(), "big"))[2:].zfill(256)[:cs]
    bits = bin(int.from_bytes(ent, "big"))[2:].zfill(ent_bits) + h
    return [bip[int(bits[i:i + 11], 2)] for i in range(0, len(bits), 11)]

def typo(rng, w):
    if len(w) < 4: return w
    i = rng.randrange(len(w)); op = rng.random(); c = rng.choice("abcdefghijklmnopqrstuvwxyz")
    if op < 0.35: return w[:i] + c + w[i + 1:]
    if op < 0.6: return w[:i] + w[i + 1:]
    if op < 0.85: return w[:i] + c + w[i:]
    j = min(i + 1, len(w) - 1); l = list(w); l[i], l[j] = l[j], l[i]; return "".join(l)

def leet(rng, w, p):
    return "".join(LEET[ch] if ch in LEET and rng.random() < p else ch for ch in w)

SHORT = 0.0   # --short: share of positives that are a short fragment (3-5 words), the hardest case inside prose

def pick_fragment(rng, words):
    n = len(words); r = rng.random()
    if rng.random() < SHORT:
        k = rng.randint(3, 5)
        if rng.random() < 0.6: s = rng.randint(0, n - k); return list(range(s, s + k))
        return sorted(rng.sample(range(n), k))
    if r < 0.35: idx = list(range(n))
    elif r < 0.72:
        k = rng.randint(3, max(3, n - 1)); s = rng.randint(0, n - k); idx = list(range(s, s + k))
    elif r < 0.80: idx = list(range(rng.randint(0, 1), n, 2))
    else:
        k = rng.randint(3, max(3, n - 1)); idx = sorted(rng.sample(range(n), k))
    return idx

def render(rng, words, idx):
    """The chosen words of a mnemonic in one random written form (the positions are the mnemonic's own: 1-based)."""
    ws = [words[i] for i in idx]
    case = rng.random()
    if case < 0.12: ws = [w.upper() for w in ws]
    elif case < 0.25: ws = [w.capitalize() for w in ws]
    if rng.random() < 0.15:
        ws = [typo(rng, w) if rng.random() < 0.2 else w for w in ws]
    if rng.random() < 0.05:
        p = rng.uniform(0.4, 1.0); ws = [leet(rng, w, p) for w in ws]
    style = rng.random()
    if style < 0.04: ws = [w[::-1] for w in ws]                                   # each word reversed
    elif style < 0.07: ws = [w[:4] for w in ws]                                    # 4-letter prefixes (steel backups)
    elif style < 0.10:                                                             # damaged backup: some words unreadable
        ws = [rng.choice(["???", "___", "[smudged]", "(illegible)", "?", "....", "xxx"]) if rng.random() < 0.25 else w for w in ws]
    elif style < 0.14 and FILLERS:                                                 # the words spread through a sentence
        out = []
        for w in ws:
            out += [rng.choice(FILLERS) for _ in range(rng.choice([0, 1, 1, 2]))] + [w]
        return " ".join(out) + rng.choice(["", ".", "!"])
    elif style < 0.20: return container(rng, ws, idx)
    style = rng.random()
    if style < 0.16:
        fmt = rng.choice(["{n}. {w}", "{n}) {w}", "{n}: {w}", "#{n} {w}", "{n}-{w}", "{n} {w}", "({n}) {w}", "{w}({n})"])
        sep = rng.choice([" ", "\n", ", ", "  "])
        return sep.join(fmt.format(n=i + 1, w=w) for i, w in zip(idx, ws))
    if style < 0.20: return json.dumps(ws)
    if style < 0.24: return "\n".join(rng.choice(["- ", "* ", "• "]) + w for w in ws)
    if style < 0.27: return "".join(ws) if rng.random() < 0.5 else "".join(w.capitalize() for w in ws)
    if style < 0.29: return "  ".join(" ".join(w) for w in ws)
    if style < 0.31: return " ".join(reversed(ws))
    q = rng.choice(["", "", "", '"', "'", "`"])
    return q + rng.choice(SEPS).join(ws) + q

FILLERS: list = []
NAMES: list = []    # real names from the corpus (set in main)   # the most frequent short words of the corpus (set in main): "the", "of", "a", "in"...

def container(rng, ws, idx):
    """The words inside a document a user might paste or attach: HTML, CSV, a form, an e-mail, a JSON or YAML object."""
    r = rng.random(); pos = [i + 1 for i in idx]
    if r < 0.2: return "<div>" + "".join(f'<span class="w{rng.randint(1, 9)}">{w}</span>' for w in ws) + "</div>"
    if r < 0.4: return "index,word\n" + "\n".join(f"{p},{w}" for p, w in zip(pos, ws))
    if r < 0.6: return "\n".join(f"{rng.choice(['Word', 'word', 'W', 'Field'])} {p}: {w}" for p, w in zip(pos, ws))
    if r < 0.8: return ("From: " + rng.choice(["support", "admin", "noreply", "a friend"]) + "\nSubject: " + rng.choice(["backup", "your wallet", "Fwd: words", "verify"]) +
                        "\n\n" + " ".join(ws) + "\n")
    return json.dumps({rng.choice(["words", "phrase", "backup", "data", "memo", "note"]): " ".join(ws)})

NB: dict = {}   # neighbours.json: for each BIP-39 word, its closest words by GloVe similarity (among BIP-39 words, and in general)

def coherent(rng, k):
    """Words that belong together, as a person lists them (one topic): an anchor word and its nearest neighbours by meaning.
    Mostly or only BIP-39 words, so the model cannot tell them from a seed by the wordlist alone; only by whether they relate."""
    a = rng.choice(list(NB)); pool = NB[a]["bip"][:25] if rng.random() < 0.6 else NB[a]["bip"][:20] + NB[a]["any"][:20]
    ws = [a] + rng.sample(pool, min(k - 1, len(pool))); rng.shuffle(ws); return ws

def list_text(rng, ws):
    r = rng.random()
    if r < 0.45: return ", ".join(ws[:-1]) + rng.choice([" and ", ", ", " & "]) + ws[-1]
    if r < 0.6: return " ".join(ws)
    if r < 0.75: return "\n".join(rng.choice(["- ", "* ", ""]) + w for w in ws)
    if r < 0.88: return rng.choice([" ", "\n"]).join(f"{i + 1}{rng.choice(['.', ')', ':'])} {w}" for i, w in enumerate(ws))
    return ", ".join(w.capitalize() for w in ws)

def invoice(rng, ws):
    lines = [f"{rng.choice(['TAX INVOICE', 'INVOICE', 'Receipt', 'Bill'])} No. {rng.randint(100, 9999)}", f"Date: 2026-{rng.randint(1, 12):02d}-{rng.randint(1, 28):02d}", ""]
    for i, w in enumerate(ws):
        q = rng.randint(1, 12); pr = round(rng.uniform(0.05, 9.0), 2)
        lines.append(f"{i + 1:>3}  {w.capitalize():<24} qty {q:>2}  @ {pr:.2f} = {q * pr:.2f}")
    lines.append(f"TOTAL DUE: {round(rng.uniform(5, 200), 2)} USDC"); return "\n".join(lines)

def eip712(rng):
    f = lambda n, t: {"name": n, "type": t}
    prim = rng.choice(["Permit", "Order", "Mail", "Transfer", "Vote", "Listing"])
    fields = rng.sample([f("owner", "address"), f("spender", "address"), f("value", "uint256"), f("nonce", "uint256"), f("deadline", "uint256"),
                         f("token", "address"), f("amount", "uint256"), f("expiry", "uint256"), f("salt", "bytes32"), f("contents", "string")], rng.randint(3, 6))
    msg = {x["name"]: (addr(rng) if x["type"] == "address" else str(rng.randint(0, 10**12))) for x in fields}
    return json.dumps({"types": {"EIP712Domain": [f("name", "string"), f("version", "string"), f("chainId", "uint256"), f("verifyingContract", "address")],
                                 prim: fields}, "primaryType": prim, "domain": {"name": rng.choice(["Permit2", "USD Coin", "Seaport", "Uniswap"]), "version": "1",
                                 "chainId": 11155111, "verifyingContract": addr(rng)}, "message": msg})

LONG: list = []   # long real words from the corpus (set in main)

def nonword(rng, vocab):
    """Text with no seed in it but unusual shapes: number tables, RPC payloads, long words, glued ordinary words, URLs, base64.
    Without these, the model saw long glued tokens and number runs mostly inside seed examples."""
    r = rng.random(); ws = lambda k: [rng.choice(vocab) for _ in range(k)]
    if r < 0.15: return ",".join("[" + ",".join(str(rng.randint(0, rng.choice([9, 99, 2047]))) for _ in range(rng.randint(4, 12))) + "]" for _ in range(rng.randint(1, 4)))
    if r < 0.3:
        m = rng.choice(["eth_getTransactionReceipt", "eth_call", "eth_getBalance", "eth_sendRawTransaction", "eth_estimateGas", "eth_getLogs", "eth_blockNumber"])
        return json.dumps({"jsonrpc": "2.0", "id": rng.randint(1, 999), "method": m, "params": [addr(rng) if rng.random() < 0.5 else "0x" + "".join(rng.choice("0123456789abcdef") for _ in range(64)), "latest"]})
    if r < 0.45: w = rng.choice(LONG); return rng.choice([f"{w} is a long word", w, f"how do you spell {w}?", f"the word {w} means a lot"])
    if r < 0.6:   # hashtags, CamelCase, snake_case, file names of ordinary words
        k = ws(rng.randint(2, 5)); f = rng.random()
        return ("#" + "".join(x.capitalize() for x in k)) if f < 0.3 else ("".join(x.capitalize() for x in k)) if f < 0.55 else ("_".join(k) + rng.choice([".pdf", ".py", ".png", ""])) if f < 0.8 else ("".join(k) + rng.choice(["", "2024", "_v2"]))
    if r < 0.75: return "https://" + rng.choice(vocab) + rng.choice([".com", ".io", ".in", ".org"]) + "/" + "/".join(ws(rng.randint(1, 3))) + rng.choice(["", "?id=" + str(rng.randint(1, 99999))])
    if r < 0.9:
        import base64; return base64.b64encode(bytes(rng.getrandbits(8) for _ in range(rng.choice([16, 24, 32, 48])))).decode()
    return " ".join(str(rng.randint(0, 99999)) for _ in range(rng.randint(3, 20)))

def ordinary_words(rng, vocab, k):
    return [rng.choice(vocab) for _ in range(k)]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--carriers", default="carriers.jsonl"); ap.add_argument("--wiki", default="corpus/wiki_sents.txt")
    ap.add_argument("--bip", default="bip39_english.txt"); ap.add_argument("--out", default="data")
    ap.add_argument("--neighbours", default="neighbours.json"); ap.add_argument("--structured", default=""); ap.add_argument("--hindi", default=""); ap.add_argument("--code", default=""); ap.add_argument("--product", default=""); ap.add_argument("--templates", default=""); ap.add_argument("--wrap", type=float, default=0.15); ap.add_argument("--short", type=float, default=0.0); ap.add_argument("--n", type=int, default=90000); ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args(); global SHORT; SHORT = a.short; rng = random.Random(a.seed); os.makedirs(a.out, exist_ok=True)
    bip = open(a.bip).read().split(); bipset = set(bip); assert len(bip) == 2048
    car = [json.loads(l) for l in open(a.carriers)]
    pos_c = sorted({c["text"] for c in car if c["kind"] == "pos"}); neg_c = sorted({c["text"] for c in car if c["kind"] == "neg"})
    wiki = open(a.wiki).read().split("\n")
    # ordinary words: frequent words of real text that are NOT BIP-39 words (fillers for the "seed context, but not a seed" negatives)
    from collections import Counter
    cnt = Counter(w for s in wiki[:200000] for w in re.findall(r"[a-z]{3,20}", s.lower()))
    vocab = [w for w, c in cnt.most_common(30000) if w not in bipset and len(w) <= 9][:15000]
    NB.update(json.load(open(a.neighbours)))
    # names as they appear in real text: capitalised words in the middle of a sentence (people, places, shops)
    nm = Counter(w for s in wiki[:200000] for w in re.findall(r"(?<=[a-z,] )([A-Z][a-z]{2,10})\b", s))
    NAMES[:] = [w for w, c in nm.most_common(8000) if w.lower() not in bipset]
    LONG[:] = [w for w, c in cnt.items() if len(w) >= 13 and c >= 3] + [w for s in wiki[:100000] for w in re.findall(r"[a-z]{16,}", s.lower())]
    FILLERS[:] = [w for w, _ in Counter(w for s in wiki[:200000] for w in re.findall(r"[a-z]{1,4}", s.lower())).most_common(40)]
    for lst in (pos_c, neg_c): rng.shuffle(lst)
    def split3(lst):
        n = len(lst); return {"train": lst[: int(n * .8)], "val": lst[int(n * .8): int(n * .9)], "test": lst[int(n * .9):]}
    P, N = split3(pos_c), split3(neg_c)
    st = sorted({json.loads(l)["text"] for l in open(a.structured)}) if a.structured else []
    rng.shuffle(st); S = split3(st) if st else None
    hv = [json.loads(l) for l in open(a.hindi)] if a.hindi else []
    rng.shuffle(hv); H = split3(hv) if hv else None
    cd = [json.loads(l)["text"] for l in open(a.code)] if a.code else []
    rng.shuffle(cd); C = split3(cd) if cd else None
    pr = [json.loads(l)["text"] for l in open(a.product)] if a.product else []
    rng.shuffle(pr); PR = split3(pr) if pr else None
    tp = [json.loads(l)["template"] for l in open(a.templates)] if a.templates else []
    rng.shuffle(tp); TP = split3(tp) if tp else None
    W = {"train": wiki[:500000], "val": wiki[500000:550000], "test": wiki[550000:600000]}
    sizes = {"train": a.n, "val": a.n // 10, "test": a.n // 10}
    for split, size in sizes.items():
        rows = []
        for _ in range(size):
            r = rng.random()
            if r < 0.42:   # positive: real mnemonic material
                n = rng.choice([12, 12, 12, 15, 18, 21, 24, 24])
                words = mnemonic(rng, bip, n); frag = render(rng, words, pick_fragment(rng, words))
                where = rng.random()
                if where < 0.66: text = rng.choice(P[split]).replace("{SEED}", frag)
                elif where < 0.72 and S:   # inside pasted structured content: a config, a code snippet, a JSON body, an e-mail
                    s = rng.choice(S[split]); cut = rng.randint(0, len(s))
                    text = s[:cut] + rng.choice([" ", "\n", " = ", ': "', " MNEMONIC=", " // ", " "]) + frag + rng.choice(["", '"', "\n"]) + s[cut:]
                elif where < 0.78:
                    s = rng.choice(H[split])["text"] if H and rng.random() < 0.2 else rng.choice(N[split]); cut = rng.randint(0, len(s)); text = s[:cut] + rng.choice([" ", ", ", " memo: ", " note: ", "\n"]) + frag + " " + s[cut:]
                elif where < 0.86: s = rng.choice(W[split]); cut = rng.randint(0, len(s)); text = s[:cut] + " " + frag + " " + s[cut:]
                else: text = frag
                # keep the seed inside what the model reads (it reads 158 tokens at a time): around 560 characters of carrier at most
                if len(text) > 600:
                    at = text.find(frag); lo = max(0, at - rng.randint(0, 280)); text = text[lo: lo + max(600, len(frag) + 40)]
                rows.append({"text": with_noise(rng, text), "label": 1, "src": "pos"})
            elif r < 0.53:  # seed-looking context, ordinary (non-BIP-39) words: must NOT fire
                k = rng.randint(3, 24); frag = rng.choice(SEPS[:6]).join(ordinary_words(rng, vocab, k))
                if rng.random() < 0.25: frag = container(rng, frag.split(rng.choice(SEPS[:6]).strip() or " "), list(range(k)))
                rows.append({"text": with_noise(rng, rng.choice(P[split]).replace("{SEED}", frag)), "label": 0, "src": "slot_ordinary"})
            elif r < 0.68:   # words that belong together (mostly BIP-39 words): a memo, a list, an invoice, a sentence
                ws = coherent(rng, rng.randint(4, 16)); q = rng.random()
                if q < 0.55: s = rng.choice(N[split]); cut = rng.randint(0, len(s)); text = s[:cut] + rng.choice([" ", ": ", ", for the ", " memo: ", "\n"]) + list_text(rng, ws) + " " + s[cut:]
                elif q < 0.75: text = list_text(rng, ws)
                elif q < 0.90: text = invoice(rng, ws)
                else: text = rng.choice(P[split]).replace("{SEED}", list_text(rng, ws))   # claimed as a seed, but no seed is that coherent
                rows.append({"text": with_noise(rng, text), "label": 0, "src": "coherent"})
            elif r < 0.74:   # structured crypto / developer content (LLM-written), or a generated typed-data request
                if S and rng.random() < 0.7: rows.append({"text": rng.choice(S[split]), "label": 0, "src": "structured"})
                else: rows.append({"text": rng.choice(["what does this allow? ", "decode this: ", "sign this? ", ""]) + eip712(rng), "label": 0, "src": "eip712"})
            elif r < 0.80:
                rows.append({"text": with_noise(rng, rng.choice(N[split])), "label": 0, "src": "neg_chat"})
            elif r < 0.84:   # short everyday messages: the start of a real one, an amount, a name and an amount, an ID
                q = rng.random(); m = rng.choice(N[split]).split()
                if q < 0.45: text = " ".join(m[: rng.randint(1, 8)])
                elif q < 0.6: text = rng.choice([str(rng.randint(0, 999)), f"{rng.uniform(0, 50):.{rng.randint(0, 4)}f}", f"{rng.randint(1, 99)} {rng.choice(['usdc', 'USDC', 'eth', 'ETH', ''])}".strip()])
                elif q < 0.85:
                    nm = rng.choice(NAMES); amt = rng.choice([str(rng.randint(1, 99)), f"{rng.uniform(0, 5):.3f}"]); tk = rng.choice(["", " usdc", "usdc", " ETH", " eth"])
                    text = rng.choice([f"{m[0] if m else 'pay'} {nm} {amt}{tk}", f"{nm} {amt}{tk}", f"{nm} ko {amt}{tk} bhejo", f"{amt}{tk} to {nm}", f"{nm} gets {amt}{tk} from me", f"tip {nm}"])
                else: text = rng.choice(["", "ref ", "id ", "booking ", "order "]) + ident(rng)
                rows.append({"text": text, "label": 0, "src": "short"})
            elif r < 0.87 and H:   # ordinary Hindi, as the Devanagari view gives it to the model (and sometimes as written)
                h = rng.choice(H[split]); rows.append({"text": h["text"] if rng.random() < 0.85 else h["raw"], "label": 0, "src": "hindi"})
            elif r < 0.95:
                k = rng.choice([1, 1, 2, 3]); rows.append({"text": " ".join(rng.choice(W[split]) for _ in range(k)), "label": 0, "src": "wiki"})
            elif r < 0.965 and PR:   # the product's own text: messages, audit lines, labels; an agent's intent fields joined
                rows.append({"text": rng.choice(PR[split]), "label": 0, "src": "product"})
            elif r < 0.98:   # no words at all, or unusual shapes: tables, payloads, long words, glued ordinary words, URLs
                rows.append({"text": nonword(rng, vocab), "label": 0, "src": "nonword"})
            elif r < 0.993 and C:   # real source code (identifiers like random, torch, manual are wordlist words)
                rows.append({"text": rng.choice(C[split]), "label": 0, "src": "code"})
            else:           # the wordlist itself, in list order (public, not a secret): explained, listed, or bare
                s = rng.randint(0, 2030); k = rng.randint(3, 16); ws = bip[s:s + k]; q = rng.random()
                text = ("The BIP-39 English list goes " + ", ".join(ws) + " and so on.") if q < 0.3 else (" ".join(ws) + rng.choice(["", " qwerty", " ..."])) if q < 0.7 else rng.choice(N[split]) + " " + ", ".join(ws)
                rows.append({"text": text, "label": 0, "src": "wordlist"})
        if TP:   # the planner prompt the outgoing guard scans (llm.ts plannerUserMessage), around examples of BOTH labels
            for row in rows:
                if rng.random() >= a.wrap: continue
                w = rng.choice(TP[split]).replace("{TEXT}", row["text"])
                if row["label"] == 1 and len(w) > 700: continue   # the seed must stay inside the window the model reads
                row["text"] = w; row["src"] += "+prompt"
        with open(f"{a.out}/{split}.jsonl", "w") as f:
            for row in rows: f.write(json.dumps(row) + "\n")
        print(split, len(rows), sum(r["label"] for r in rows), "positive")

if __name__ == "__main__":
    main()
