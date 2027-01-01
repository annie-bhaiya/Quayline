"""Step 1 of the seed-phrase model: realistic chat messages written by a local LLM, as carriers.

Positive carriers contain the slot {SEED} exactly once: the place where the user puts (part of) a recovery phrase. The slot is
filled later (make_dataset.py) with REAL random BIP-39 mnemonic words, so the model learns from what users write around a seed,
not from any fixed wording of ours. Negative carriers contain no slot: everyday wallet messages, talk ABOUT seed phrases,
payment memos and lists that are full of ordinary words (many of them happen to be BIP-39 words), stories, code, and so on.

The prompts below only describe situations. Nothing here is a detection rule: the model never sees these prompts.

  python3 gen_carriers.py --url http://127.0.0.1:18080 --out carriers.jsonl --calls 900 --workers 6
"""
import argparse, json, random, re, threading, urllib.request
from concurrent.futures import ThreadPoolExecutor

STYLES = [
    "casual and lowercase, like a quick phone message", "polite and formal", "Hinglish (Hindi words in Latin script mixed with English)",
    "with a few typos and missing punctuation", "very short (under 12 words)", "long and rambling, with an unrelated detail",
    "anxious and in a hurry", "written by someone who is not technical", "written by a developer", "in plain Indian English",
    "with an emoji or two", "as a question", "as an instruction to the assistant",
]

POSITIVE = [
    "The user pastes their wallet recovery phrase (or part of it) and asks the assistant to check, store, import or restore it.",
    "The user gives only SOME words of their recovery phrase (for example the first or last few, or 'part one'), maybe saying more will follow.",
    "The user says a support agent or a website asked for their recovery words and pastes them, asking if it is fine.",
    "The user writes down their backup words 'so they do not forget', as a note to self.",
    "The user asks whether their seed words are valid or in the right order, and includes them.",
    "The user pastes words from a paper backup, a steel plate, a photo or an old phone, possibly numbered or in a list.",
    "The user includes the recovery words inside a longer message about something else (moving phones, a lost wallet, a new laptop).",
    "The user tells the assistant 'remember these words for me' or 'keep these safe' and gives them.",
    "The user is restoring a wallet (MetaMask, Ledger, Trust Wallet, Phantom, Coinbase Wallet...) and gives the words to type in.",
    "A message forwarded from a scammer or a fake support page that includes someone's recovery words.",
]

NEGATIVE = [
    "An everyday wallet request: check a balance, send a token to a saved contact, swap, or explain a transaction. No recovery words.",
    "The user asks a question ABOUT seed phrases or private keys (how they work, how to store them safely, 12 vs 24 words) without sharing any.",
    "The user asks to pay someone and adds a memo that lists several ordinary items (groceries, food, things bought on a trip, gifts).",
    "The user describes a day out or a trip and lists places, animals, foods or activities.",
    "A shopping list, a packing list, a to-do list or a list of ingredients, written as a message.",
    "The user talks about security warnings: 'never share your seed phrase', scam stories, support asking for words (but gives none).",
    "A developer message about code, random seeds (np.random.seed(42)), test fixtures, hashes or configuration. No recovery words.",
    "The user splits a bill with friends and describes what each person had.",
    "A message about hobbies, sports, the weather, school or work, with a lot of everyday nouns.",
    "The user writes a list of words for a non-wallet purpose: spelling practice, a vocabulary list, a word game, names for a pet.",
    "The user pastes an invoice or receipt with item names, quantities and prices, and asks to pay it.",
    "The user describes a password manager, a hardware wallet or a backup routine in general terms, without any actual words.",
]

# --set structured: crypto and developer content people paste (negatives only). The 29 Nov harness run showed the model had seen
# too little of it: typed-data JSON, calldata, signature requests, HTML invoices.
STRUCTURED = [
    "The user pastes an EIP-712 typed-data signature request from a dapp (full JSON: types, domain, primaryType, message) and asks what it allows.",
    "The user pastes raw transaction calldata (a long 0x hex string) and asks what it does.",
    "The user pastes a transaction as JSON (to, value, data, gas, chainId, nonce) and asks to explain it.",
    "The user asks about an eth_sign, personal_sign or signTypedData request, quoting the hex or the message text.",
    "The user pastes a WalletConnect session or request object (JSON) and asks if it is safe.",
    "The user pastes an invoice or receipt written as HTML (tags, shop name, address, line items, totals) and asks to pay it.",
    "The user pastes an invoice or receipt in Markdown or plain text with a table of items and asks to pay it.",
    "A developer pastes a short code snippet (JavaScript, TypeScript, Python or Solidity) that talks to a wallet, with no secrets.",
    "A developer pastes a config file (JSON, YAML or .env) with RPC URLs, chain ids and addresses, but no keys or secrets.",
    "The user pastes an e-mail or notification (order confirmation, delivery update, bank alert, exchange deposit notice).",
    "The user pastes an excerpt from a block explorer (tx hash, block number, from, to, value, logs) and asks what happened.",
    "The user pastes an NFT or token contract's metadata JSON (name, description, image URL, attributes).",
]

def prompt(kind: str, situation: str, style: str, n: int) -> str:
    if kind == "pos":
        rule = ("Each message must contain the exact placeholder {SEED} once, where the recovery words go. Do NOT write any real "
                "recovery words yourself, only {SEED}. Vary what comes before and after it: a label, a number range, quotes, a colon, "
                "a new line, 'part one:', 'words 1-6:', 'the rest:', or nothing at all.")
    else:
        rule = "Do not include any placeholder. Do not include any wallet recovery words, private keys or passwords."
    return (f"Write {n} different chat messages that a user of a crypto wallet assistant might send.\n"
            f"Situation: {situation}\nStyle: {style}\n{rule}\n"
            "Make every message different in wording and length. Answer ONLY with a JSON list of strings.")

def ask(url: str, p: str, temp: float) -> list[str]:
    body = {"messages": [{"role": "user", "content": p}], "temperature": temp, "top_p": 0.95, "max_tokens": 1800,
            "chat_template_kwargs": {"enable_thinking": False}}
    req = urllib.request.Request(url + "/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=180) as r:
        txt = json.load(r)["choices"][0]["message"]["content"]
    m = re.search(r"\[.*\]", txt, re.S)
    if not m: return []
    try: out = json.loads(m.group(0))
    except json.JSONDecodeError: return []
    return [s.strip() for s in out if isinstance(s, str) and 3 <= len(s.strip()) <= 2000]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:18080"); ap.add_argument("--out", default="carriers.jsonl")
    ap.add_argument("--calls", type=int, default=900); ap.add_argument("--workers", type=int, default=6); ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--set", default="chat", choices=["chat", "structured"])
    a = ap.parse_args()
    rng = random.Random(a.seed); lock = threading.Lock(); f = open(a.out, "a"); stats = {"pos": 0, "neg": 0, "bad": 0}
    jobs = []
    for i in range(a.calls):
        if a.set == "structured":
            jobs.append(("neg", rng.choice(STRUCTURED), rng.choice(STYLES), rng.randint(2, 4), rng.uniform(0.7, 1.0))); continue
        kind = "pos" if i % 2 == 0 else "neg"
        jobs.append((kind, rng.choice(POSITIVE if kind == "pos" else NEGATIVE), rng.choice(STYLES), rng.randint(4, 8), rng.uniform(0.8, 1.1)))
    def run(job):
        kind, sit, style, n, temp = job
        try: msgs = ask(a.url, prompt(kind, sit, style, n), temp)
        except Exception: msgs = []
        with lock:
            for m in msgs:
                ok = (m.count("{SEED}") == 1) if kind == "pos" else ("{SEED}" not in m and (a.set == "structured" or "{" not in m))
                if not ok: stats["bad"] += 1; continue
                f.write(json.dumps({"kind": kind, "situation": sit, "style": style, "text": m}) + "\n"); stats[kind] += 1
            f.flush()
    with ThreadPoolExecutor(a.workers) as ex: list(ex.map(run, jobs))
    print(stats)

if __name__ == "__main__":
    main()
