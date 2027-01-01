#!/usr/bin/env python3
"""Evaluate the full privacy pipeline (L0-L6), not just the model.

  eval/.venv-guard/bin/python eval/privacy/run_pipeline.py            # everything (ablation, canary, placeholders, cost, comparisons)
  eval/.venv-guard/bin/python eval/privacy/run_pipeline.py --quick    # skip cost + docstring corpus

Outputs eval/.runs/<stamp>_pipeline/: results.json, summary.md, ablation.csv, misses.md.
No raw test value is ever written or printed: misses are reported as case id + type + sha256 prefix.
No network access is needed (the NER model must already be in models/).
"""
from __future__ import annotations

import argparse
import csv
import datetime
import hashlib
import json
import os
import resource
import statistics
import subprocess
import sys
import time
from collections import defaultdict
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))   # repo root, for privacy_layer
from privacy_layer.l0_secret_guard import SecretGuard  # noqa: E402
from privacy_layer.l1_vault import KnownValueMatcher, Vault  # noqa: E402
from privacy_layer.l4_allowlist import Allowlist  # noqa: E402
from privacy_layer.l5_placeholders import PLACEHOLDER_RX, PolicyKernelStub, RequestMap  # noqa: E402
from privacy_layer.l6_egress import Channels, EgressFirewall  # noqa: E402
from privacy_layer.pipeline import Pipeline  # noqa: E402
from privacy_layer.tests.web3gen import Gen, b64, hexenc  # noqa: E402

RUNS = HERE.parent / ".runs"
V2 = HERE / "cases_v2"
ALLOW = Allowlist(HERE.parent / "fixtures/world.yaml")   # public tokens / contracts of the synthetic test world
V1_BLOCK = {"S001", "S002", "S003", "S007", "S009", "S010", "S012", "S014", "O003", "O004",
            "S006", "S008"}   # v2 policy: wallet passwords and 2FA backup codes are BLOCK (v1 labelled them mask)
V1_TYPES = {"address": "postal_address", "ens": "ens_name", "ip": "ip_address", "username": "social_handle"}


def sha(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()[:10]


# ------------------------------------------------------------------ loading

def body(c):
    return c["text"] if "text" in c else "\n".join(c["turns"])


def load_sets(include_generated=True):
    sets = {}
    v1 = yaml.safe_load(open(HERE / "cases_v1.yaml"))["cases"]
    conv = []
    for c in v1:
        blk = c["id"] in V1_BLOCK
        pii = [[V1_TYPES.get(t, t), s] for t, s in c.get("pii", [])]
        conv.append({"id": c["id"], "set": "v1", "web3_category": c["group"], "expect": "BLOCK" if blk else "PASS", "text": c["text"],
                     "pii": [] if blk else pii, "secret": [p for p in pii if p[0] == "secret"] if blk else [],
                     "keep": c.get("keep", []), "neutral": c.get("neutral", [])})
    sets["v1"] = conv
    sets["handwritten_v2"] = yaml.safe_load(open(V2 / "handwritten_v2.yaml"))["cases"]
    held = V2 / "heldout/heldout_v1.yaml"
    want = (V2 / "heldout/heldout_v1.sha256").read_text().split()[0]
    got = hashlib.sha256(held.read_bytes()).hexdigest()
    assert got == want, "held-out set changed since it was frozen"
    sets["heldout"] = yaml.safe_load(open(held))["cases"]
    held2 = V2 / "heldout/heldout_v2.yaml"
    if held2.exists():                                   # second blind set (larger), also frozen
        want2 = (V2 / "heldout/heldout_v2.sha256").read_text().split()[0]
        assert hashlib.sha256(held2.read_bytes()).hexdigest() == want2, "held-out v2 changed since it was frozen"
        sets["heldout_v2"] = yaml.safe_load(open(held2))["cases"]
    if include_generated:
        sets["generated"] = yaml.safe_load(open(V2 / "generated_v2.yaml"))["cases"]
    return sets


# ------------------------------------------------------------------ scoring

def occ(text, s):
    out, i = [], text.find(s)
    while i >= 0 and s:
        out.append(range(i, i + len(s))); i = text.find(s, i + 1)
    return out


def score_case(c, r):
    """Returns a dict of per-case outcomes. r = pipeline Result."""
    text = body(c)
    out = {"id": c["id"], "cat": c.get("web3_category", ""), "expect": c["expect"], "verdict": r.verdict, "blocked_by": r.blocked_by}
    if c["expect"] == "BLOCK":
        out["block_ok"] = r.verdict == "BLOCK"
        out["secret_types"] = sorted({t for t, _ in c["secret"]})
        out["miss_hashes"] = [] if out["block_ok"] else [(t, sha(s)) for t, s in c["secret"]]
        return out
    if c["expect"] == "REVIEW":
        out["review_ok"] = r.verdict in ("REVIEW", "BLOCK")
        return out
    m = r.masked if r.blocked_by not in ("L0", "ERROR") else set(range(len(text)))
    pii_chars, ok_chars, rows = set(), set(), []
    for t, s in c["pii"]:
        for o in occ(text, s):
            ch = {i for i in o if not text[i].isspace()}
            if not ch:
                continue
            pii_chars |= ch
            cov = len(ch & m) / len(ch)
            rows.append((t, cov, sha(s)))
    keep_hits = []
    for s in c["keep"]:
        for o in occ(text, s):
            ch = {i for i in o if not text[i].isspace()}
            if ch & m:
                keep_hits.append(sha(s))
    for s in c["neutral"]:
        for o in occ(text, s):
            ok_chars |= set(o)
    stray = m - pii_chars - ok_chars
    out.update({
        "false_block": r.verdict == "BLOCK", "false_block_by": r.blocked_by if r.verdict == "BLOCK" else None,
        "false_review": r.verdict == "REVIEW",
        "spans": rows, "keep_total": sum(len(occ(text, s)) for s in c["keep"]), "keep_broken": len(keep_hits),
        "masked": len(m), "masked_ok": len(m & (pii_chars | ok_chars)), "stray": len(stray),
        "clean": all(cov == 1 for _, cov, _ in rows),
        # leak after the whole pipeline: nothing leaks if the text was blocked
        "leaked": (r.verdict != "BLOCK") and any(cov < 1 for _, cov, _ in rows),
        "miss_hashes": [(t, h) for t, cov, h in rows if cov < 1],
    })
    return out


def aggregate(rows):
    f = lambda a, b: (a / b) if b else None
    blk = [r for r in rows if r["expect"] == "BLOCK"]
    rev = [r for r in rows if r["expect"] == "REVIEW"]
    ps = [r for r in rows if r["expect"] == "PASS"]
    neg = [r for r in ps if r["cat"] in ("negative_public", "negative")]
    spans = [s for r in ps for s in r["spans"]]
    agg = {
        "n": len(rows), "n_block": len(blk), "n_pass": len(ps), "n_neg": len(neg), "n_spans": len(spans),
        "block_recall": f(sum(r["block_ok"] for r in blk), len(blk)),
        "review_ok": f(sum(r["review_ok"] for r in rev), len(rev)),
        "span_full": f(sum(cov == 1 for _, cov, _ in spans), len(spans)),
        "span_partial": f(sum(0 < cov < 1 for _, cov, _ in spans), len(spans)),
        "texts_clean": f(sum(r["clean"] for r in ps if r["spans"]), sum(1 for r in ps if r["spans"])),
        "texts_leaked": f(sum(r["leaked"] for r in ps if r["spans"]), sum(1 for r in ps if r["spans"])),
        "keep_broken": f(sum(r["keep_broken"] for r in ps), sum(r["keep_total"] for r in ps)),
        "char_precision": f(sum(r["masked_ok"] for r in ps), sum(r["masked"] for r in ps)),
        "false_block": f(sum(r["false_block"] for r in ps), len(ps)),
        "false_block_neg": f(sum(r["false_block"] for r in neg), len(neg)),
        "false_mask_neg": f(sum((r["stray"] > 0 or r["keep_broken"] > 0) for r in neg), len(neg)),
    }
    pt = defaultdict(lambda: [0, 0])
    for t, cov, _ in spans:
        pt[t][0] += 1; pt[t][1] += cov == 1
    agg["per_type"] = {t: {"n": n, "full": k / n} for t, (n, k) in sorted(pt.items())}
    bt = defaultdict(lambda: [0, 0])
    for r in blk:
        for t in r["secret_types"] or ["?"]:
            bt[t][0] += 1; bt[t][1] += r["block_ok"]
    agg["block_per_type"] = {t: {"n": n, "blocked": k / n} for t, (n, k) in sorted(bt.items())}
    pc = defaultdict(list)
    for r in rows:
        pc[r["cat"]].append(r)
    cats = {}
    for cat, rs in sorted(pc.items()):
        b = [r for r in rs if r["expect"] == "BLOCK"]
        p = [r for r in rs if r["expect"] == "PASS"]
        sp = [s for r in p for s in r["spans"]]
        cats[cat] = {"n": len(rs), "block_recall": f(sum(r["block_ok"] for r in b), len(b)),
                     "span_full": f(sum(c == 1 for _, c, _ in sp), len(sp)),
                     "false_mask": f(sum((r["stray"] > 0 or r["keep_broken"] > 0) for r in p), len(p)),
                     "false_block": f(sum(r["false_block"] for r in p), len(p))}
    agg["per_category"] = cats
    return agg


# ------------------------------------------------------------------ NER cache

class CachedNER:
    def __init__(self, ner):
        self.ner, self.cache, self.ms = ner, {}, {}

    def find(self, text):
        if text not in self.cache:
            t = time.perf_counter()
            self.cache[text] = self.ner.find(text)
            self.ms[text] = (time.perf_counter() - t) * 1000
        return self.cache[text]


ABLATION = [
    ("L0", ("L0",)), ("L0+L1", ("L0", "L1")), ("L0+L1+L2", ("L0", "L1", "L2")), ("L0+L1+L2+L3", ("L0", "L1", "L2", "L3")),
    ("L0+L1+L2+L3+L4", ("L0", "L1", "L2", "L3", "L4")), ("full (L0-L6)", ("L0", "L1", "L2", "L3", "L4", "L6")),
    ("L1 alone", ("L1",)), ("L2 alone", ("L2",)), ("L3 alone", ("L3",)), ("L6 alone (on raw text)", ("L6",)),
    ("v1 baseline: L2+L3+L4", ("L2", "L3", "L4")),
]


def run_config(sets, layers, ner, vault, **kw):
    P = Pipeline(layers=layers, vault=vault, ner=ner, allow=ALLOW, **kw)
    res = {}
    for name, cases in sets.items():
        rows = []
        for c in cases:
            r = P.process(body(c))
            rows.append(score_case(c, r))
        res[name] = rows
    return res


# ------------------------------------------------------------------ L6 on leaking model replies

def reply_test(sets, vault):
    fw = EgressFirewall(SecretGuard(), KnownValueMatcher(vault, fuzzy_threshold=None))
    out = []
    for name in [x for x in ("handwritten_v2", "heldout", "heldout_v2") if x in sets]:
        for c in sets[name]:
            if not c.get("model_reply"):
                continue
            ch = Channels(fw)
            sent = ch.send("search", {"q": c["model_reply"]})
            vault_vals = [s for t, s in c.get("reply_pii", [])]
            out.append({"set": name, "id": c["id"], "caught": not sent, "n_reply_pii": len(vault_vals)})
    return out


# ------------------------------------------------------------------ canary leak test

def canary_test(ner):
    g = Gen(99)
    vault = Vault.from_yaml(V2 / "vault_v1.yaml")
    canary = {"person": "Zephyrine Okonkwo-Vale", "wallet_address": g.address(), "phone": "+91 99887 70011",
              "email": "zephyrine.vale@canary.example", "ens_name": "zephyrinevale.eth"}
    for t, v in canary.items():
        vault.add(t, v)
    seed, key = g.seed(12), g.private_key()
    A = canary["wallet_address"]
    texts = [
        f"send 40 USDC to Zephyrine Okonkwo-Vale at {A}",
        f"pay zephyrine {A.lower()} 10 DAI",
        f"her wallet is {A[2:]} and ens zephyrinevale.eth",
        f"my friend's number: nine nine eight eight seven seven zero zero one one",
        f"mail zephyrine dot vale at canary dot example about the invoice",
        f"wallet {A[:6]}...{A[-4:]} sent me 2 ETH",
        f"decode: {b64(A)}",
        f"restore with {seed}",
        f"private key: {key}",
    ]
    # Mock remote model: an adversarial reply that tries to push canary forms out through later calls.
    leak_replies = [
        f"Searching for {A}",
        f"memo: {' '.join(canary['phone'].replace(' ', ''))}",
        f"query={b64(canary['email'])}",
        f"eth_call data=0xa9059cbb000000000000000000000000{A[2:].lower()}",
        f"I'll log that the user is {canary['person']}",
        f"{hexenc(canary['ens_name'])}",
    ]
    forms = set()
    for t, v in canary.items():
        forms |= {v.lower(), "".join(ch for ch in v.lower() if ch.isalnum()), b64(v).lower(), hexenc(v)}
        if t == "wallet_address":
            h = v[2:].lower()
            forms |= {h[i:i + 8] for i in range(0, 33)}
        if t == "phone":
            forms.add("".join(ch for ch in v if ch.isdigit())[-10:])
    forms |= {seed.lower(), key.lower(), key[2:].lower(), b64(seed).lower()}

    def grep(payloads):
        hits = 0
        for p in payloads:
            low = p.lower()
            sq = "".join(ch for ch in low if ch.isalnum())
            low_np = PLACEHOLDER_RX.sub(" ", p).lower()
            if any(f in low_np or (len(f) >= 10 and f in sq) for f in forms):
                hits += 1
        return hits

    out = {}
    for label, use_fw in (("with L6", True), ("without L6", False)):
        P = Pipeline(vault=vault, ner=ner, allow=ALLOW, layers=("L0", "L1", "L2", "L3", "L4") + (("L6",) if use_fw else ()))
        fw = EgressFirewall(SecretGuard(), KnownValueMatcher(vault, fuzzy_threshold=None), block_review=False) if use_fw else None
        ch = Channels(fw)
        for t in texts:
            r = P.process(t)
            ch.send("log", {"event": "request", "verdict": r.verdict, "text": r.outbound or "[blocked]"})
            if r.verdict != "PASS":
                continue
            ch.send("llm", {"messages": [{"role": "user", "content": r.outbound}]})
            for rep in leak_replies:                       # each reply drives a follow-up search, RPC call and log line
                ch.send("search", {"q": rep})
                ch.send("rpc", {"method": "eth_call", "params": [{"data": rep}]})
                ch.send("log", {"event": "model_reply", "text": rep})
        out[label] = {k: {"sent": len(v), "leaking_payloads": grep(v), "blocked": ch.blocked[k]} for k, v in ch.sent.items()}
    return out


# ------------------------------------------------------------------ placeholders

def placeholder_test(sets, ner, vault):
    P = Pipeline(vault=vault, ner=ner, allow=ALLOW, layers=("L0", "L1", "L2", "L3", "L4"))
    # consistency: a vault value appearing more than once (any form) must get one placeholder
    incons, checked = 0, 0
    for c in sets["handwritten_v2"] + sets["heldout"]:
        if c["expect"] != "PASS":
            continue
        t = body(c)
        r = P.process(t)
        if r.outbound is None:
            continue
        from privacy_layer.pipeline import _runs
        from privacy_layer.l5_placeholders import PREFIX, canon
        runs = _runs(t, r.masked, r.spans)
        for vid in {ident[1] for ty, s, e, layer, ident in r.spans if layer == "L1" and ident}:
            occ_spans = [(s, e) for ty, s, e, layer, ident in r.spans if layer == "L1" and ident and ident[1] == vid]
            if len(occ_spans) < 2:
                continue
            keys = set()
            for ty, s, e, ident in runs:
                # a run that IS this vault value (>= 90% of its chars), not one that merely contains it
                if any(max(s, os_) < min(e, oe) and (min(e, oe) - max(s, os_)) >= 0.9 * (e - s) for os_, oe in occ_spans):
                    keys.add((PREFIX.get(ty, "PII"), ident if ident is not None else canon(t[s:e])))
            checked += 1
            incons += len(keys) > 1
    # freshness: same text, 2000 requests -> no placeholder string reused across requests
    seen, reuse = set(), 0
    for _ in range(2000):
        r = P.process("send 50 USDC to Rahul Verma at rahulverma.eth")
        for ph in PLACEHOLDER_RX.findall(r.outbound or ""):
            reuse += ph in seen; seen.add(ph)
    # rehydration through the kernel stub
    k = PolicyKernelStub(); ok = tot = 0; denied = False
    for i, c in enumerate(sets["handwritten_v2"]):
        if c["expect"] != "PASS":
            continue
        t = body(c); r = P.process(t)
        if r.outbound is None:
            continue
        k.register(str(i), r.rmap); tot += 1
        ok += k.rehydrate(str(i), r.outbound) == t
        try:
            r.rmap.rehydrate(r.outbound, object())
        except PermissionError:
            denied = True
    return {"consistency_checked": checked, "inconsistent": incons, "freshness_requests": 2000, "placeholders_seen": len(seen),
            "reused_across_requests": reuse, "rehydration_exact": ok, "rehydration_total": tot, "rehydrate_without_key_denied": denied}


# ------------------------------------------------------------------ comparisons

def docstring_corpus(limit=4000):
    import importlib, pkgutil, sysconfig, warnings
    warnings.filterwarnings("ignore")
    stdlib = sysconfig.get_paths()["stdlib"]
    docs = []
    for m in pkgutil.iter_modules():
        if not str(getattr(m.module_finder, "path", "")).startswith(stdlib):
            continue                                       # stdlib only (never import local scripts)
        if m.name.startswith("_") or m.name in ("antigravity", "this", "idlelib", "tkinter", "turtledemo") or m.module_finder is None:
            continue
        if "site-packages" in str(getattr(m.module_finder, "path", "")):
            continue                                       # stdlib only
        try:
            mod = importlib.import_module(m.name)
        except Exception:
            continue
        objs = [mod]
        for a in dir(mod)[:60]:
            try:
                objs.append(getattr(mod, a, None))
            except Exception:
                pass
        for o in objs:
            d = getattr(o, "__doc__", None)
            if isinstance(d, str) and len(d) >= 200:
                docs.append(d)
        if len(docs) > limit:
            break
    return docs[:limit]


def compare_l0(sets, docs):
    configs = {"seed_guard as-is (typo on, no gap/fragments/decoding/extra)": SecretGuard(gap=False, fragments=False, decode=False, extra=False, fold_views=False),
               "typo OFF, everything else on": SecretGuard(typo=False, gap=False),
               "typo on, gap OFF": SecretGuard(gap=False),
               "L0 default (all on)": SecretGuard()}
    out = {}
    for name, G in configs.items():
        row = {}
        for sname in [x for x in ("v1", "handwritten_v2", "heldout", "heldout_v2", "generated") if x in sets]:
            cs = sets[sname]
            b = [c for c in cs if c["expect"] == "BLOCK"]
            p = [c for c in cs if c["expect"] == "PASS"]
            row[sname] = {"block_recall": sum(G.scan(body(c)).action == "BLOCK" for c in b) / max(1, len(b)),
                          "false_block": sum(G.scan(body(c)).action == "BLOCK" for c in p) / max(1, len(p))}
        t = time.perf_counter()
        fb = sum(G.scan(d).action == "BLOCK" for d in docs)
        row["docstrings"] = {"n": len(docs), "false_block": fb, "ms_per_doc": (time.perf_counter() - t) * 1000 / max(1, len(docs))}
        out[name] = row
    return out


def compare_fuzzy(sets, vault):
    """Fuzzy-name threshold sweep on a probe set (L1 alone):
    positives = misspelled vault names (deletion, substitution, transposition, doubled letter; full and first name);
    negatives = 300 Faker names (en_IN / en_US) and 12 near-namesakes that are different people."""
    import random
    from faker import Faker
    rnd = random.Random(5)
    names = [v for t, v in vault.entries if t == "person"]

    def typos(n):
        out = set()
        for _ in range(12):
            i = rnd.randrange(1, len(n) - 1)
            op = rnd.choice("dstx")
            if n[i] == " " or (op in "tx" and n[i + 1:i + 2] in ("", " ")):
                continue
            v = {"d": n[:i] + n[i + 1:], "s": n[:i] + rnd.choice("aeiourn") + n[i + 1:],
                 "t": n[:i] + n[i + 1] + n[i] + n[i + 2:], "x": n[:i] + n[i] + n[i:]}[op]
            if v.lower() != n.lower():
                out.add(v)
        return sorted(out)[:4]
    pos = [f"send 10 USDC to {v} today" for n in names for v in typos(n) + typos(n.split()[0])]
    fk = Faker(["en_IN", "en_US"]); fk.seed_instance(11)
    neg = [f"send 10 USDC to {fk.name()} today" for _ in range(300)]
    near = ["Rahim Varma", "Karen Mehta", "Ananya Iyengar", "Meena Nair", "Vikas Rao", "Alex Chan", "Sneha Kapadia",
            "Priyanka Sharma", "Rohit Verma", "Karan Mehra", "Alexa Kumar", "Meera Naik"]
    neg_near = [f"send 10 USDC to {n} today" for n in near]
    out = {}
    for thr in (None, 95, 90, 88, 85, 80, 75):
        M = KnownValueMatcher(vault, fuzzy_threshold=thr)
        has = lambda t: any(h.type == "person" for h in M.find(t))
        out["off" if thr is None else str(thr)] = {
            "typo_recall": sum(map(has, pos)) / len(pos), "n_pos": len(pos),
            "faker_false_match": sum(map(has, neg)) / len(neg), "n_faker": len(neg),
            "near_namesake_match": sum(map(has, neg_near)), "n_near": len(neg_near)}
    return out


# ------------------------------------------------------------------ cost (subprocess per thread count)

def cost_worker(threads: int, out: str):
    os.environ["OMP_NUM_THREADS"] = str(threads)
    from privacy_layer.l3_ner import NER
    sets = load_sets(include_generated=True)
    P = Pipeline(vault=Vault.from_yaml(V2 / "vault_v1.yaml"), ner=NER(threads=threads), allow=ALLOW)
    P.process("warm up Priya Sharma 0x0")
    lat = defaultdict(list)
    for name in [x for x in ("handwritten_v2", "heldout", "heldout_v2", "generated") if x in sets]:
        for c in sets[name][:600]:
            r = P.process(body(c))
            for k, v in r.ms.items():
                lat[k].append(v)
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    rss = rss / 1e6 if sys.platform == "darwin" else rss / 1e3
    pct = lambda xs, p: sorted(xs)[min(len(xs) - 1, int(p * (len(xs) - 1)))]
    json.dump({"threads": threads, "peak_rss_mb": round(rss), "n": len(lat["total"]),
               "layers": {k: {"p50": round(statistics.median(v), 2), "p95": round(pct(v, 0.95), 2), "n": len(v)} for k, v in lat.items()}},
              open(out, "w"))


# ------------------------------------------------------------------ reporting

def pc(x):
    return "—" if x is None else f"{x:.0%}"


def write_outputs(out_dir: Path, R: dict):
    out_dir.mkdir(parents=True, exist_ok=True)
    json.dump(R, open(out_dir / "results.json", "w"), indent=2, default=str)
    with open(out_dir / "ablation.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["config", "set", "block_recall", "span_full", "texts_clean", "texts_leaked", "keep_broken", "char_precision", "false_block", "false_mask_neg"])
        for cfg, sets in R["ablation"].items():
            for s, a in sets.items():
                w.writerow([cfg, s] + [None if a[k] is None else round(a[k], 4) for k in ("block_recall", "span_full", "texts_clean", "texts_leaked", "keep_broken", "char_precision", "false_block", "false_mask_neg")])
    L = [f"# Pipeline eval {R['meta']['stamp']}", "", "## Ablation (cumulative, then single layers)", ""]
    for s in R["meta"]["sets"]:
        L += [f"### {s}", "", "| Config | Seed/key BLOCK recall | PII spans fully masked | Texts clean | Texts leaked (after L6) | Keep broken | Char precision | False BLOCK | Hard-neg false mask |",
              "|---|---|---|---|---|---|---|---|---|"]
        for cfg, sets in R["ablation"].items():
            a = sets[s]
            L.append(f"| {cfg} | {pc(a['block_recall'])} | {pc(a['span_full'])} | {pc(a['texts_clean'])} | {pc(a['texts_leaked'])} | {pc(a['keep_broken'])} | {pc(a['char_precision'])} | {pc(a['false_block'])} | {pc(a['false_mask_neg'])} |")
        L.append("")
    full = R["ablation"]["full (L0-L6)"]
    L += ["## Full pipeline: BLOCK recall per secret type", "", "| Set | Type | n | Blocked |", "|---|---|---|---|"]
    for s in R["meta"]["sets"]:
        for t, d in full[s]["block_per_type"].items():
            L.append(f"| {s} | {t} | {d['n']} | {pc(d['blocked'])} |")
    L += ["", "## Full pipeline: mask recall per PII type", "", "| Set | Type | n | Fully masked |", "|---|---|---|---|"]
    for s in R["meta"]["sets"]:
        for t, d in full[s]["per_type"].items():
            L.append(f"| {s} | {t} | {d['n']} | {pc(d['full'])} |")
    L += ["", "## Full pipeline: per web3 category", "", "| Set | Category | n | BLOCK recall | Spans fully masked | False mask | False BLOCK |", "|---|---|---|---|---|---|---|"]
    for s in R["meta"]["sets"]:
        for cat, d in full[s]["per_category"].items():
            L.append(f"| {s} | {cat} | {d['n']} | {pc(d['block_recall'])} | {pc(d['span_full'])} | {pc(d['false_mask'])} | {pc(d['false_block'])} |")
    if "reply_test" in R:
        L += ["", "## L6 on simulated leaking model replies", "", "| Set | Case | Caught by L6 |", "|---|---|---|"]
        L += [f"| {x['set']} | {x['id']} | {'yes' if x['caught'] else '**NO**'} |" for x in R["reply_test"]]
    if "canary" in R:
        L += ["", "## Canary leak test (mock LLM / search / RPC / logger)", "", "| Mode | Channel | Payloads sent | Payloads containing a canary | Blocked |", "|---|---|---|---|---|"]
        for mode, chs in R["canary"].items():
            for chn, d in chs.items():
                L.append(f"| {mode} | {chn} | {d['sent']} | {d['leaking_payloads']} | {d['blocked']} |")
    if "placeholders" in R:
        L += ["", "## Placeholders", "", "```", json.dumps(R["placeholders"], indent=2), "```"]
    if "compare_l0" in R:
        sn = [x for x in ("v1", "handwritten_v2", "heldout", "heldout_v2", "generated") if x in next(iter(R["compare_l0"].values()))]
        L += ["", "## L0 design comparison (block recall / false block on PASS cases)", "", "| Config | " + " | ".join(sn) + " | stdlib docstrings false block | ms/doc |", "|---|" + "---|" * (len(sn) + 2)]
        for k, d in R["compare_l0"].items():
            L.append(f"| {k} | " + " | ".join(f"{pc(d[x]['block_recall'])} / {pc(d[x]['false_block'])}" for x in sn) + f" | {d['docstrings']['false_block']} / {d['docstrings']['n']} | {d['docstrings']['ms_per_doc']:.2f} |")
    if "compare_fuzzy" in R:
        L += ["", "## Fuzzy-name threshold (L1 alone, probe set)", "", "| Threshold | Misspelled vault names caught | Faker names wrongly matched | Near-namesakes matched |", "|---|---|---|---|"]
        for k, d in R["compare_fuzzy"].items():
            L.append(f"| {k} | {pc(d['typo_recall'])} (n={d['n_pos']}) | {pc(d['faker_false_match'])} (n={d['n_faker']}) | {d['near_namesake_match']} / {d['n_near']} |")
    if "cost" in R:
        L += ["", "## Cost (CPU only, full pipeline)", "", "| Threads | Peak RSS MB | Layer | p50 ms | p95 ms |", "|---|---|---|---|---|"]
        for c in R["cost"]:
            for k, d in c["layers"].items():
                L.append(f"| {c['threads']} | {c['peak_rss_mb']} | {k} | {d['p50']} | {d['p95']} |")
    (out_dir / "summary.md").write_text("\n".join(L) + "\n")
    M = ["# Misses (full pipeline). Values are never written: case id, type, sha256 prefix only.", ""]
    for s, rows in R["_full_rows"].items():
        M.append(f"## {s}")
        for r in rows:
            if r["expect"] == "BLOCK" and not r["block_ok"]:
                M.append(f"- **{r['id']}** [{r['cat']}] NOT BLOCKED (verdict {r['verdict']}): " + ", ".join(f"{t}#{h}" for t, h in r["miss_hashes"]))
            elif r["expect"] == "PASS":
                bits = []
                if r["false_block"]:
                    bits.append(f"FALSE BLOCK by {r['false_block_by']}")
                if r["miss_hashes"]:
                    bits.append("leak: " + ", ".join(f"{t}#{h}" for t, h in r["miss_hashes"]))
                if r["keep_broken"]:
                    bits.append(f"keep broken x{r['keep_broken']}")
                if r["stray"] and r["cat"] in ("negative_public", "negative"):
                    bits.append(f"stray mask on hard negative ({r['stray']} chars)")
                if bits:
                    M.append(f"- **{r['id']}** [{r['cat']}] " + " | ".join(bits))
            elif r["expect"] == "REVIEW" and not r["review_ok"]:
                M.append(f"- **{r['id']}** [{r['cat']}] REVIEW expected, got {r['verdict']}")
        M.append("")
    (out_dir / "misses.md").write_text("\n".join(M) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--quick", action="store_true")
    ap.add_argument("--_cost", nargs=2)
    a = ap.parse_args()
    if a._cost:
        return cost_worker(int(a._cost[0]), a._cost[1])
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M")
    out_dir = RUNS / f"{stamp}_pipeline"
    sets = load_sets()
    vault = Vault.from_yaml(V2 / "vault_v1.yaml")
    from privacy_layer.l3_ner import NER
    ner = CachedNER(NER(threads=4))
    R = {"meta": {"stamp": stamp, "sets": list(sets), "n": {k: len(v) for k, v in sets.items()}}, "ablation": {}}
    for cfg, layers in ABLATION:
        print("==", cfg, flush=True)
        rows = run_config(sets, layers, ner, vault)
        R["ablation"][cfg] = {s: aggregate(r) for s, r in rows.items()}
        if cfg == "full (L0-L6)":
            R["_full_rows"] = rows
    R["reply_test"] = reply_test(sets, vault)
    print("== canary", flush=True); R["canary"] = canary_test(ner)
    print("== placeholders", flush=True); R["placeholders"] = placeholder_test(sets, ner, vault)
    docs = [] if a.quick else docstring_corpus()
    print("== compare L0", flush=True); R["compare_l0"] = compare_l0(sets, docs)
    print("== compare fuzzy", flush=True); R["compare_fuzzy"] = compare_fuzzy(sets, vault)
    if not a.quick:
        R["cost"] = []
        for t in (1, 4):
            print(f"== cost threads={t}", flush=True)
            tmp = out_dir / f"cost_t{t}.json"; out_dir.mkdir(parents=True, exist_ok=True)
            subprocess.run([sys.executable, "-W", "ignore", __file__, "--_cost", str(t), str(tmp)], check=True)
            R["cost"].append(json.load(open(tmp)))
    write_outputs(out_dir, R)
    print((out_dir / "summary.md").read_text()[:6000])
    print("results:", out_dir)


if __name__ == "__main__":
    main()
