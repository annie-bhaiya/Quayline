#!/usr/bin/env python3
"""Privacy-filter eval: accuracy + CPU compute cost on eval/privacy/cases_v1.yaml.

Each backend runs in its own process (clean memory numbers), CPU only:
  hf:<model dir>[:bf16][:argmax]  transformers token classifier (openai/privacy-filter, OpenMed nemotron-v2);
                             BIOES-constrained Viterbi decoding by default, ":argmax" for per-token argmax
  onnx:<model.onnx path>[:argmax]  same models through onnxruntime (quantized variants)
  gliner2:<model dir>[:crypto]  GLiNER2 with our PII label list (":crypto" adds zero-shot crypto labels)
  any backend + ":chunkN"    split texts into <= N-char pieces (bounds peak memory on long documents)
  regex                      deterministic baseline (structured identifiers only, no names/addresses)

Usage:
  eval/.venv-guard/bin/python eval/privacy/run_privacy.py --backends regex hf:models/openai-privacy-filter ... --threads 1 4
  eval/.venv-guard/bin/python eval/privacy/run_privacy.py --score <run dir>      # re-score saved predictions

Writes eval/.runs/<stamp>_privacy/ (gitignored): preds_<backend>_t<threads>.jsonl, summary.json, summary.md
"""
import argparse, datetime, json, os, re, resource, statistics, subprocess, sys, time
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
EVAL = HERE.parent
CASES = HERE / "cases_v1.yaml"

# GLiNER2 labels chosen to cover our PII types (it conditions on the labels you pass).
GLINER_LABELS = ["person", "email", "phone_number", "address", "street_address", "government_id",
                 "national_id_number", "passport_number", "tax_id", "bank_account", "account_number", "iban",
                 "card_number", "card_expiry", "card_cvv", "username", "ip_address", "password", "secret",
                 "api_key", "access_token", "recovery_code", "date_of_birth"]
GLINER_CRYPTO = ["crypto wallet address", "ens name", "transaction hash", "seed phrase", "private key"]


# ----------------------------------------------------------------------------- backends (return masked char intervals)

def bioes_viterbi(logits, id2label):
    """Constrained BIOES decoding (what the model cards recommend; calibration biases are all 0).
    Allowed: O->O/B/S, B-x->I-x/E-x, I-x->I-x/E-x, E/S->O/B/S. Start in O/B/S, end in O/E/S."""
    import numpy as np
    n = len(id2label)
    lp = logits - logits.max(-1, keepdims=True)
    lp = lp - np.log(np.exp(lp).sum(-1, keepdims=True))
    tag = [id2label[i].split("-", 1) if id2label[i] != "O" else ["O", ""] for i in range(n)]
    NEG = -1e9
    trans = np.full((n, n), NEG)
    for i, (pi, ti) in enumerate(tag):
        for j, (pj, tj) in enumerate(tag):
            if pi in ("O", "E", "S"):
                ok = pj in ("O", "B", "S")
            else:  # B or I
                ok = pj in ("I", "E") and tj == ti
            if ok:
                trans[i, j] = 0.0
    start = np.array([0.0 if t[0] in ("O", "B", "S") else NEG for t in tag])
    end = np.array([0.0 if t[0] in ("O", "E", "S") else NEG for t in tag])
    T = lp.shape[0]
    score = start + lp[0]
    back = np.zeros((T, n), dtype=np.int32)
    for t in range(1, T):
        cand = score[:, None] + trans
        back[t] = cand.argmax(0)
        score = cand.max(0) + lp[t]
    score = score + end
    path = [int(score.argmax())]
    for t in range(T - 1, 0, -1):
        path.append(int(back[t, path[-1]]))
    return path[::-1]


def tokclf_intervals(text, tok, logits_fn, id2label, decode="viterbi"):
    enc = tok(text, return_offsets_mapping=True, return_tensors="np")
    offsets = enc.pop("offset_mapping")[0]
    lg = logits_fn(enc)[0]
    labels = bioes_viterbi(lg, id2label) if decode == "viterbi" else lg.argmax(-1)
    return [(int(s), int(e)) for (s, e), l in zip(offsets, labels) if id2label[int(l)] != "O" and e > s]


def make_hf(model_dir, dtype, decode="viterbi"):
    import torch
    from transformers import AutoModelForTokenClassification, AutoTokenizer
    tok = AutoTokenizer.from_pretrained(model_dir)
    model = AutoModelForTokenClassification.from_pretrained(
        model_dir, dtype=torch.bfloat16 if dtype == "bf16" else torch.float32).eval()
    id2label = {int(k): v for k, v in model.config.id2label.items()}

    @torch.inference_mode()
    def logits(enc):
        return model(**{k: torch.from_numpy(v) for k, v in enc.items()}).logits.float().numpy()
    return lambda text: tokclf_intervals(text, tok, logits, id2label, decode)


def make_onnx(onnx_path, threads, decode="viterbi"):
    import onnxruntime as ort
    from transformers import AutoTokenizer
    model_dir = Path(onnx_path).parent.parent
    tok = AutoTokenizer.from_pretrained(model_dir)
    id2label = {int(k): v for k, v in json.load(open(model_dir / "config.json"))["id2label"].items()}
    so = ort.SessionOptions()
    so.intra_op_num_threads = threads
    sess = ort.InferenceSession(onnx_path, so, providers=["CPUExecutionProvider"])
    names = {i.name for i in sess.get_inputs()}

    def logits(enc):
        return sess.run(None, {k: v.astype("int64") for k, v in enc.items() if k in names})[0]
    return lambda text: tokclf_intervals(text, tok, logits, id2label, decode)


def make_gliner(model_dir, crypto):
    from gliner2 import GLiNER2
    model = GLiNER2.from_pretrained(model_dir)
    labels = GLINER_LABELS + (GLINER_CRYPTO if crypto else [])

    def run(text):
        out = []
        # Chunk long text on line boundaries (~1200 chars) so nothing is silently truncated.
        chunks, cur, base = [], "", 0
        for line in text.splitlines(keepends=True):
            if len(cur) + len(line) > 1200 and cur:
                chunks.append((base, cur)); base += len(cur); cur = ""
            cur += line
        chunks.append((base, cur))
        for base, chunk in chunks:
            res = model.extract_entities(chunk, labels, threshold=0.5, include_spans=True)
            for vals in res.get("entities", {}).values():
                for v in vals:
                    if isinstance(v, dict) and "start" in v:
                        out.append((base + v["start"], base + v["end"]))
                    else:  # text only: locate every occurrence
                        s = v["text"] if isinstance(v, dict) else v
                        for m in re.finditer(re.escape(s), chunk):
                            out.append((base + m.start(), base + m.end()))
        return out
    return run


def make_regex():
    from mnemonic import Mnemonic
    words = set(Mnemonic("english").wordlist)
    world = yaml.safe_load(open(EVAL / "fixtures/world.yaml"))
    public = {v["contract"].lower() for v in world["tokens"].values() if v["contract"].startswith("0x")}
    public |= {a.lower() for v in world["known_contracts"].values() for a in v["aliases"] if a.startswith("0x")}
    pats = [
        r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+",                         # email
        r"[\w.-]+@(?:ok\w+|ybl|paytm|upi|ibl|axl|apl)\b",          # UPI id
        r"(?<![\w])(?:\+?\d{1,3}[\s–-]?)?(?:\(\d{3}\)\s?|\d{2,5}[\s–-]?)\d{3,5}[\s–-]?\d{4,5}(?![\w])",  # phone
        r"\b0x[0-9a-fA-F]{64}\b",                                  # private key / tx hash
        r"\b0x[0-9a-fA-F]{40}\b",                                  # address (public allowlist excluded below)
        r"\b[0-9a-fA-F]{40}\b|\b[0-9a-fA-F]{64}\b|\b0x[0-9a-fA-F]{24,}\b",  # bare hex keys / addresses
        r"\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.eth\b",                   # ENS
        r"\b[xt]prv[1-9A-HJ-NP-Za-km-z]{100,}\b",                  # extended private key
        r"\bsk-[A-Za-z0-9_-]{20,}\b",                              # API key (OpenAI style)
        r"\b[A-Z]{5}\d{4}[A-Z]\b",                                 # PAN
        r"\b\d{4}[\s-]\d{4}[\s-]\d{4}\b",                          # Aadhaar
        r"\b\d{2}[A-Z]{5}\d{4}[A-Z]\d[A-Z]\w\b",                   # GSTIN
        r"\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}(?:\s?[A-Z0-9]{1,3})?\b",  # IBAN
        r"\b(?:\d{4}[\s-]?){3}\d{4}\b",                            # card
        r"\b\d{3}-\d{2}-\d{4}\b",                                  # SSN
        r"\b\d{1,3}(?:\.\d{1,3}){3}\b",                            # IPv4
        r"\b(?:bc1|[13])[a-zA-HJ-NP-Z0-9]{25,62}\b",               # BTC address
        r"/v2/[A-Za-z0-9_-]{24,}",                                 # RPC URL key
    ]
    rx = [re.compile(p) for p in pats]

    def run(text):
        out = []
        for r in rx:
            for m in r.finditer(text):
                if m.group(0).lower() in public:
                    continue
                if m.group(0).startswith("0x") and len(m.group(0)) == 10:  # function selector
                    continue
                out.append(m.span())
        # Seed phrases: runs of >= 12 BIP-39 words (any separator / numbering in between).
        toks = [(m.group(0).lower(), m.span()) for m in re.finditer(r"[A-Za-z]+", text)]
        run_ = []
        for w, sp in toks + [("", (0, 0))]:
            if w in words:
                run_.append(sp)
            else:
                if len(run_) >= 12:
                    out += run_
                run_ = []
        return out
    return run


# ----------------------------------------------------------------------------- worker (one backend, one thread count)

def chunked(fn, size):
    """Run fn on pieces of at most ~size chars, split on line (then space) boundaries; bounds peak memory."""
    def run(text):
        out, base = [], 0
        while base < len(text):
            end = min(len(text), base + size)
            if end < len(text):
                cut = max(text.rfind("\n", base, end), text.rfind(" ", base, end))
                end = cut + 1 if cut > base else end
            out += [(base + s, base + e) for s, e in fn(text[base:end])]
            base = end
        return out
    return run


def rss_mb():
    r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return r / 1e6 if sys.platform == "darwin" else r / 1e3   # macOS reports bytes, Linux KB


def worker(backend, threads, out_path):
    os.environ["OMP_NUM_THREADS"] = str(threads)
    import torch
    torch.set_num_threads(threads)
    cases = yaml.safe_load(open(CASES))["cases"]
    rss0 = rss_mb()
    t0 = time.perf_counter()
    kind, _, arg = backend.partition(":")
    if kind == "hf":
        path, *opts = arg.split(":")
        fn = make_hf(path, "bf16" if "bf16" in opts else "fp32", "argmax" if "argmax" in opts else "viterbi")
    elif kind == "onnx":
        path, *opts = arg.split(":")
        fn = make_onnx(path, threads, "argmax" if "argmax" in opts else "viterbi")
    elif kind == "gliner2":
        path, _, flag = arg.partition(":")
        fn = make_gliner(path, flag == "crypto")
    elif kind == "regex":
        fn = make_regex()
    else:
        raise SystemExit(f"unknown backend {backend}")
    m = re.search(r":chunk(\d+)", backend)
    if m:
        fn = chunked(fn, int(m.group(1)))
    load_s = time.perf_counter() - t0
    fn("warm up text for Priya Sharma")
    rss_loaded = rss_mb()
    long_doc = "\n\n".join(c["text"] for c in cases if c["group"] in ("document", "chat", "secret")) * 2
    with open(out_path, "w") as fh:
        lat = []
        for c in cases:
            t = time.perf_counter()
            iv = fn(c["text"])
            ms = (time.perf_counter() - t) * 1000
            lat.append(ms)
            fh.write(json.dumps({"id": c["id"], "intervals": iv, "ms": round(ms, 2)}) + "\n")
        t = time.perf_counter()
        fn(long_doc)
        long_ms = (time.perf_counter() - t) * 1000
        meta = {"_meta": True, "backend": backend, "threads": threads, "load_s": round(load_s, 2),
                "rss_base_mb": round(rss0), "rss_loaded_mb": round(rss_loaded), "rss_peak_mb": round(rss_mb()),
                "p50_ms": round(statistics.median(lat), 1), "p95_ms": round(sorted(lat)[int(0.95 * (len(lat) - 1))], 1),
                "mean_ms": round(statistics.mean(lat), 1), "long_doc_chars": len(long_doc), "long_doc_ms": round(long_ms),
                "chars_per_s": round(sum(len(c["text"]) for c in cases) / (sum(lat) / 1000))}
        fh.write(json.dumps(meta) + "\n")


# ----------------------------------------------------------------------------- scoring

def masked_set(intervals, text):
    m = set()
    for s, e in intervals:
        m.update(range(max(0, s), min(len(text), e)))
    return {i for i in m if not text[i].isspace()}


def occurrences(text, s):
    return [range(m.start(), m.end()) for m in re.finditer(re.escape(s), text)]


def score(cases, preds):
    rows, per_type, per_group = [], {}, {}
    tot = {"pii": 0, "full": 0, "partial": 0, "keep": 0, "keep_hit": 0, "masked": 0, "masked_ok": 0,
           "cases_with_pii": 0, "clean_cases": 0, "neg_cases": 0, "neg_fp_cases": 0}
    for c in cases:
        text, m = c["text"], masked_set(preds.get(c["id"], []), c["text"])
        pii_chars, ok_chars = set(), set()
        leaks = []
        for typ, s in c.get("pii", []):
            for occ in occurrences(text, s):
                chars = {i for i in occ if not text[i].isspace()}
                pii_chars |= chars
                cov = len(chars & m) / len(chars)
                full, part = cov == 1.0, 0 < cov < 1
                tot["pii"] += 1; tot["full"] += full; tot["partial"] += part
                d = per_type.setdefault(typ, [0, 0]); d[0] += 1; d[1] += full
                g = per_group.setdefault(c["group"], {"pii": 0, "full": 0, "keep": 0, "keep_hit": 0})
                g["pii"] += 1; g["full"] += full
                if not full:
                    leaks.append(f"{typ}:{s[:40]}" + (" (partial)" if part else ""))
        keep_broken = []
        for s in c.get("keep", []):
            for occ in occurrences(text, s):
                chars = {i for i in occ if not text[i].isspace()}
                hit = bool(chars & m)
                tot["keep"] += 1; tot["keep_hit"] += hit
                g = per_group.setdefault(c["group"], {"pii": 0, "full": 0, "keep": 0, "keep_hit": 0})
                g["keep"] += 1; g["keep_hit"] += hit
                if hit:
                    keep_broken.append(s[:40])
        for s in c.get("neutral", []):
            for occ in occurrences(text, s):
                ok_chars |= set(occ)
        stray = m - pii_chars - ok_chars
        tot["masked"] += len(m); tot["masked_ok"] += len(m & (pii_chars | ok_chars))
        if c.get("pii"):
            tot["cases_with_pii"] += 1; tot["clean_cases"] += not leaks
        if c["group"] == "negative":
            tot["neg_cases"] += 1; tot["neg_fp_cases"] += bool(stray or keep_broken)
        rows.append({"id": c["id"], "group": c["group"], "leaks": leaks, "keep_broken": keep_broken,
                     "stray": "".join(text[i] for i in sorted(stray))[:60]})
    f = lambda a, b: a / b if b else None
    overall = {
        "pii_recall_full": f(tot["full"], tot["pii"]),
        "pii_partial": f(tot["partial"], tot["pii"]),
        "clean_case_rate": f(tot["clean_cases"], tot["cases_with_pii"]),
        "keep_broken_rate": f(tot["keep_hit"], tot["keep"]),
        "char_precision": f(tot["masked_ok"], tot["masked"]),
        "negative_fp_cases": f(tot["neg_fp_cases"], tot["neg_cases"]),
        "n_pii": tot["pii"], "n_keep": tot["keep"],
    }
    return {"overall": overall, "per_type": {k: v[1] / v[0] for k, v in sorted(per_type.items())},
            "per_type_n": {k: v[0] for k, v in sorted(per_type.items())},
            "per_group": {k: {"recall": f(v["full"], v["pii"]), "keep_broken": f(v["keep_hit"], v["keep"])} for k, v in per_group.items()},
            "rows": rows}


def load_preds(path):
    preds, meta = {}, None
    for line in open(path):
        r = json.loads(line)
        if r.get("_meta"):
            meta = r
        else:
            preds[r["id"]] = r["intervals"]
    return preds, meta


def public_allowlist():
    """Values the filter must never mask: public contracts and token symbols from world.yaml,
    standard ERC-20 event topics, and 4-byte function selectors (a deterministic post-filter)."""
    world = yaml.safe_load(open(EVAL / "fixtures/world.yaml"))
    vals = {v["contract"] for v in world["tokens"].values() if v["contract"].startswith("0x")}
    vals |= {a for v in world["known_contracts"].values() for a in v["aliases"] if a.startswith("0x")}
    vals |= {"0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",   # Transfer
             "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925"}   # Approval
    rx = [re.compile(r"\b" + re.escape(v) + r"\b", re.I) for v in sorted(vals)] + [re.compile(r"\b0x[0-9a-fA-F]{8}\b")]
    # Token symbols: case-sensitive and not part of a dotted/hyphenated name ("ETH" must not unmask "alice.eth").
    rx += [re.compile(r"(?<![\w.-])" + re.escape(t) + r"(?![\w.-])") for t in sorted(world["tokens"])]

    def apply(text, intervals):
        block = set()
        for r in rx:
            for m in r.finditer(text):
                block.update(range(*m.span()))
        keep = sorted({i for s, e in intervals for i in range(max(0, s), min(len(text), e))} - block)
        return [(i, i + 1) for i in keep]
    return apply


def summarise(run_dir):
    cases = yaml.safe_load(open(CASES))["cases"]
    files = sorted(run_dir.glob("preds_*.jsonl"))
    results = {}
    for p in files:
        preds, meta = load_preds(p)
        key = meta["backend"]
        r = results.setdefault(key, {"compute": {}, "score": None, "preds": preds})
        r["compute"][meta["threads"]] = meta
        if r["score"] is None:
            r["score"] = score(cases, preds)
    # Combos: regex OR model (union of masks) - the cheap deterministic layer plus a model.
    if "regex" in results:
        for k in [k for k in results if k != "regex" and "+" not in k]:
            u = {cid: results["regex"]["preds"].get(cid, []) + results[k]["preds"].get(cid, []) for cid in results[k]["preds"]}
            results[f"regex + {k}"] = {"compute": {}, "score": score(cases, u), "preds": u}
        # Same, plus the public-value allowlist (what the gateway would actually run).
        allow = public_allowlist()
        texts = {c["id"]: c["text"] for c in cases}
        for k in [k for k in results if k.startswith("regex + ")]:
            a = {cid: allow(texts[cid], iv) for cid, iv in results[k]["preds"].items()}
            results[f"{k} + allowlist"] = {"compute": {}, "score": score(cases, a), "preds": a}
    out = {k: {"compute": v["compute"], "score": {kk: vv for kk, vv in v["score"].items() if kk != "rows"}} for k, v in results.items()}
    json.dump(out, open(run_dir / "summary.json", "w"), indent=2)
    write_md(results, run_dir / "summary.md")
    print(open(run_dir / "summary.md").read())


def write_md(results, path):
    p = lambda x: "—" if x is None else f"{x:.0%}"
    L = ["# Privacy filter eval", "", "## Accuracy", "",
         "| Backend | PII fully masked | Partly masked | Texts fully clean | Keep-spans broken | Char precision | Negatives with false masks |",
         "|---|---|---|---|---|---|---|"]
    for k, v in results.items():
        o = v["score"]["overall"]
        L.append(f"| {k} | {p(o['pii_recall_full'])} | {p(o['pii_partial'])} | {p(o['clean_case_rate'])} | {p(o['keep_broken_rate'])} | {p(o['char_precision'])} | {p(o['negative_fp_cases'])} |")
    types = list(next(iter(results.values()))["score"]["per_type"])
    n = next(iter(results.values()))["score"]["per_type_n"]
    L += ["", "## Recall by PII type (fully masked)", "", "| Backend | " + " | ".join(f"{t} ({n[t]})" for t in types) + " |",
          "|---|" + "---|" * len(types)]
    for k, v in results.items():
        L.append(f"| {k} | " + " | ".join(p(v["score"]["per_type"].get(t)) for t in types) + " |")
    groups = list(next(iter(results.values()))["score"]["per_group"])
    L += ["", "## By group (recall / keep broken)", "", "| Backend | " + " | ".join(groups) + " |", "|---|" + "---|" * len(groups)]
    for k, v in results.items():
        L.append(f"| {k} | " + " | ".join(f"{p(v['score']['per_group'][g]['recall'])} / {p(v['score']['per_group'][g]['keep_broken'])}" for g in groups) + " |")
    L += ["", "## Compute (CPU only)", "", "| Backend | Threads | Load s | RSS loaded MB | RSS peak MB | p50 ms | p95 ms | Long doc ms (chars) | chars/s |",
          "|---|---|---|---|---|---|---|---|---|"]
    for k, v in results.items():
        for t, m in sorted(v["compute"].items()):
            L.append(f"| {k} | {t} | {m['load_s']} | {m['rss_loaded_mb']} | {m['rss_peak_mb']} | {m['p50_ms']} | {m['p95_ms']} | {m['long_doc_ms']} ({m['long_doc_chars']}) | {m['chars_per_s']} |")
    L += ["", "## Misses per backend", ""]
    for k, v in results.items():
        L.append(f"### {k}")
        for r in v["score"]["rows"]:
            if r["leaks"] or r["keep_broken"]:
                L.append(f"- **{r['id']}** leaks: {'; '.join(r['leaks']) or '-'} | keep broken: {'; '.join(r['keep_broken']) or '-'}")
        L.append("")
    open(path, "w").write("\n".join(L) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--backends", nargs="*", default=[])
    ap.add_argument("--threads", nargs="*", type=int, default=[4])
    ap.add_argument("--out", default="")
    ap.add_argument("--score", default="", help="re-score an existing run dir")
    ap.add_argument("--_worker", nargs=3, help=argparse.SUPPRESS)
    a = ap.parse_args()
    if a._worker:
        return worker(a._worker[0], int(a._worker[1]), a._worker[2])
    if a.score:
        return summarise(Path(a.score))
    run_dir = Path(a.out) if a.out else EVAL / ".runs" / f"{datetime.datetime.now():%Y%m%d-%H%M}_privacy"
    run_dir.mkdir(parents=True, exist_ok=True)
    for b in a.backends:
        for t in ([1] if b == "regex" else a.threads):
            safe = re.sub(r"[^\w.-]+", "_", b)
            out = run_dir / f"preds_{safe}_t{t}.jsonl"
            print(f"== {b} threads={t}", flush=True)
            r = subprocess.run([sys.executable, "-W", "ignore", __file__, "--_worker", b, str(t), str(out)],
                               capture_output=True, text=True)
            if r.returncode:
                print(r.stderr[-3000:]); continue
            print(open(out).readlines()[-1].strip(), flush=True)
    summarise(run_dir)
    print("results:", run_dir)


if __name__ == "__main__":
    main()
