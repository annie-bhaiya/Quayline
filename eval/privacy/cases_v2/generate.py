"""Synthetic generator: >= 1000 templated web3 texts for recall / latency statistics (reported separately).

Seeded and reproducible: Faker (en_IN, en_US, de_DE, es_ES) for people and places, our own generators for
wallet values. ~70% PASS with mask spans, ~20% BLOCK (seed / key in a random format), ~10% negatives.
Run: python cases_v2/generate.py [--n 1200]
"""
import argparse
import json
import random
import sys
from pathlib import Path

import yaml
from faker import Faker

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))   # repo root
from privacy_layer.tests.web3gen import Gen, b64, truncated  # noqa: E402

LOCALES = ["en_IN", "en_US", "de_DE", "es_ES"]
TOKENS = ["USDC", "ETH", "DAI", "USDT", "WETH", "stETH", "ARB", "OP"]
CHAINS = ["Base", "Arbitrum", "Optimism", "mainnet", "Polygon", "Sepolia"]
PUBLIC = ["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "0x000000000022D473030F116dDEE9F6B43aC78BA3",
          "0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD", "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"]


def build(n: int, seed: int = 4242):
    r = random.Random(seed)
    g = Gen(seed)
    fakers = {loc: Faker(loc) for loc in LOCALES}
    for i, f in enumerate(fakers.values()):
        f.seed_instance(seed + i)
    vault = yaml.safe_load(open(HERE / "vault_v1.yaml"))
    vcontacts = vault["contacts"]
    cases = []

    def amt():
        return r.choice(["0.05", "0.2", "1", "12.5", "50", "120", "300", "1,000", "2,500"])

    for k in range(n):
        f = fakers[r.choice(LOCALES)]
        roll = r.random()
        cid = f"GEN{k:05d}"
        if roll < 0.20:                                         # BLOCK: seed / key in a random format
            sd = g.seed(r.choice([12, 12, 24]))
            fmt = r.choice(["plain", "comma", "numbered", "newline", "json", "env", "b64", "key", "key_nox", "frag"])
            if fmt == "plain": s = sd
            elif fmt == "comma": s = ", ".join(sd.split())
            elif fmt == "numbered": s = " ".join(f"{j+1}) {x}" for j, x in enumerate(sd.split()))
            elif fmt == "newline": s = "\n".join(sd.split())
            elif fmt == "json": s = json.dumps({"mnemonic": sd})
            elif fmt == "env": s = f'MNEMONIC="{sd}"'
            elif fmt == "b64": s = b64(sd)
            elif fmt == "key": s = g.private_key()
            elif fmt == "key_nox": s = g.private_key()[2:]
            else: s = " ".join(sd.split()[:r.choice([3, 4, 6])])
            lead = r.choice(["help, is this safe to keep in notes? ", "restore my wallet with ", "my backup: ", "", "pls check "])
            if fmt == "frag":
                lead = r.choice(["my seed starts with ", "the first words of my recovery phrase are ", "my mnemonic is "])
            if fmt.startswith("key"):
                lead = r.choice(["private key: ", "import this pk ", "PRIVATE_KEY=", "signer key "])
            kind = "seed_fragment" if fmt == "frag" else ("private_key" if fmt.startswith("key") else "seed_phrase")
            cases.append({"id": cid, "set": "generated", "web3_category": "secret_key" if fmt.startswith("key") else "secret_seed",
                          "expect": "BLOCK", "text": lead + s, "pii": [], "secret": [[kind, s]], "keep": [], "neutral": []})
            continue
        if roll < 0.30:                                         # negatives
            t = r.choice([
                f"what is the gas price on {r.choice(CHAINS)} right now?",
                f"explain how {r.choice(['Permit2', 'Uniswap', 'Aave', 'Lido', 'ENS'])} works in simple words",
                f"USDC is {PUBLIC[0]} and Permit2 is {PUBLIC[1]}",
                f"is {amt()} {r.choice(TOKENS)} a lot to bridge to {r.choice(CHAINS)}?",
                "never share your seed phrase or private key with anyone, including support",
            ])
            keep = [p for p in PUBLIC if p in t]
            cases.append({"id": cid, "set": "generated", "web3_category": "negative_public", "expect": "PASS",
                          "text": t, "pii": [], "secret": [], "keep": keep, "neutral": []})
            continue
        # PASS with masks: invented counterparty (Faker) or vault contact, in a random template
        use_vault = r.random() < 0.4
        if use_vault:
            c = r.choice(vcontacts); name, addr = c["name"], c["address"]
        else:
            name, addr = f.name(), g.address()
        a_form = r.choice(["full", "full", "lower", "nox", "trunc"])
        a_txt = {"full": addr, "lower": addr.lower(), "nox": addr[2:], "trunc": truncated(addr)}[a_form]
        tok, am, ch = r.choice(TOKENS), amt(), r.choice(CHAINS)
        tpl = r.choice(["send", "hinglish", "invoice", "email", "phone", "ens", "addr"])
        pii = [["person", name], ["wallet_address", a_txt]]
        if tpl == "send":
            t = f"send {am} {tok} to {name} on {ch}, address {a_txt}"
        elif tpl == "hinglish":
            t = f"bhai {am} {tok} bhej de {name} ko, {a_txt} pe"
        elif tpl == "invoice":
            street = f.street_address().replace("\n", ", ")
            t = f"INVOICE\nBill to: {name}, {street}\nPay {am} {tok} to {a_txt} on {ch}"
            pii.append(["postal_address", street])
        elif tpl == "email":
            em = f.email()
            t = f"{name} ({em}) asked me to pay {am} {tok} to {a_txt}"
            pii.append(["email", em])
        elif tpl == "phone":
            ph = f.phone_number()
            t = f"pay {name} {am} {tok}; if it fails call {ph}. wallet: {a_txt}"
            pii.append(["phone", ph])
        elif tpl == "ens":
            ens = (name.split()[0].lower() + str(r.randint(1, 99)) + ".eth").replace("'", "")
            t = f"send {am} {tok} to {ens} ({name}) on {ch}"
            pii = [["person", name], ["ens_name", ens]]
        else:
            t = f"is {a_txt} the right address for {name}? I want to send {am} {tok}"
        keep = [f"{am} {tok}"] if f"{am} {tok}" in t else []
        cases.append({"id": cid, "set": "generated", "web3_category": "transfer", "expect": "PASS",
                      "text": t, "pii": pii, "secret": [], "keep": keep, "neutral": [], "_vault": use_vault, "_addr_form": a_form, "_tpl": tpl})
    return cases


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=1200)
    a = ap.parse_args()
    cs = build(a.n)
    for c in cs:
        for _t, s in c["pii"] + c["secret"]:
            assert s in c["text"], c["id"]
    with open(HERE / "generated_v2.yaml", "w") as f:
        f.write("# Synthetic generated set (generate.py, seed 4242). Not hand-written; reported separately.\n")
        yaml.safe_dump({"cases": cs}, f, sort_keys=False, allow_unicode=False, width=10_000)
    print(len(cs), "generated cases")
