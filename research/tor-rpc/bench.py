#!/usr/bin/env python3
"""RPC latency benchmark: same calls against several endpoints, interleaved, median / p95 / failure rate.

  python3 bench.py --n 50 --out results/bench_direct \
      direct=https://ethereum-sepolia-rpc.publicnode.com  direct1rpc=https://1rpc.io/sepolia
  # over Tor (gateway running) and through Helios (helios running on 8545, its exec rpc = gateway):
  python3 bench.py --n 50 --out results/bench_tor  direct=https://ethereum-sepolia-rpc.publicnode.com \
      tor=http://127.0.0.1:8546  helios=http://127.0.0.1:8545

warm = one keep-alive connection per endpoint (how a wallet behaves)
cold = new TCP+TLS connection per call (first call after idle)
Standard library only. Calls only read public data; nothing is sent or signed.
"""
import argparse
import csv
import http.client
import json
import statistics
import time
from urllib.parse import urlsplit

USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"     # Circle USDC on Sepolia (public contract)
ADDR = "0x000000000000000000000000000000000000dEaD"     # public burn address, nobody's wallet
CALLS = {
    "eth_blockNumber": [],
    "eth_getBalance": [ADDR, "latest"],
    "eth_call": [{"to": USDC, "data": "0x70a08231" + ADDR[2:].lower().rjust(64, "0")}, "latest"],   # balanceOf
    "eth_estimateGas": [{"from": ADDR, "to": "0x000000000000000000000000000000000000bEEF", "value": "0x0"}],   # plain transfer
    "eth_getProof": [ADDR, [], "latest"],
}


class Ep:
    def __init__(self, name, url):
        self.name, self.url, self.u = name, url, urlsplit(url)
        self.conn = None

    def mk(self):
        cls = http.client.HTTPSConnection if self.u.scheme == "https" else http.client.HTTPConnection
        return cls(self.u.hostname, self.u.port, timeout=30)

    def call(self, method, params, warm):
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        hdrs = {"content-type": "application/json", "user-agent": "bench"}
        c = self.conn if (warm and self.conn) else self.mk()
        t0 = time.perf_counter()
        try:
            c.request("POST", self.u.path or "/", body=body, headers=hdrs)
            r = c.getresponse()
            data = r.read()
            ms = (time.perf_counter() - t0) * 1000
            if warm and not r.will_close:
                self.conn = c
            else:
                c.close()
                self.conn = None if warm else self.conn
            if r.status != 200:
                return ms, f"http {r.status}: " + data[:50].decode(errors="replace").replace("\n", " ")
            j = json.loads(data)
            if "error" in j:
                e = j["error"]
                return ms, "rpc: " + str(e.get("message", e) if isinstance(e, dict) else e)[:60]
            if "result" not in j:
                return ms, "no result"
            return ms, ""
        except Exception as e:
            c.close()
            if warm:
                self.conn = None
            return (time.perf_counter() - t0) * 1000, type(e).__name__


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, max(0, int(round(p / 100 * len(xs) + 0.5)) - 1))]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("eps", nargs="+", help="name=url")
    ap.add_argument("--n", type=int, default=30)
    ap.add_argument("--modes", default="warm,cold")
    ap.add_argument("--calls", default=",".join(CALLS))
    ap.add_argument("--gap", type=float, default=0.1, help="pause between calls (s), keeps us under rate limits")
    ap.add_argument("--out", required=True, help="prefix for _raw.csv and _summary.csv")
    a = ap.parse_args()
    eps = [Ep(*e.split("=", 1)) for e in a.eps]
    calls = a.calls.split(",")
    modes = a.modes.split(",")
    rows = []
    for i in range(a.n):                         # interleave: every endpoint sees the same moment
        for mode in modes:
            for m in calls:
                for ep in eps:
                    ms, err = ep.call(m, CALLS[m], mode == "warm")
                    rows.append({"iter": i, "endpoint": ep.name, "mode": mode, "method": m,
                                 "ms": round(ms, 1), "ok": int(not err), "err": err, "t": round(time.time(), 2)})
                    time.sleep(a.gap)
        print(f"iter {i + 1}/{a.n}", flush=True)
    with open(a.out + "_raw.csv", "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    summ = []
    for ep in eps:
        for mode in modes:
            for m in calls + ["ALL"]:
                rs = [r for r in rows if r["endpoint"] == ep.name and r["mode"] == mode and (m == "ALL" or r["method"] == m)]
                ok = [r["ms"] for r in rs if r["ok"]]
                errs = sorted({r["err"] for r in rs if not r["ok"]})
                summ.append({"endpoint": ep.name, "mode": mode, "method": m, "n": len(rs), "ok": len(ok),
                             "failPct": round(100 * (len(rs) - len(ok)) / max(1, len(rs)), 1),
                             "medianMs": round(statistics.median(ok)) if ok else "",
                             "p95Ms": round(pct(ok, 95)) if ok else "", "errors": "; ".join(errs)[:120]})
    with open(a.out + "_summary.csv", "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(summ[0]))
        w.writeheader()
        w.writerows(summ)
    for s in summ:
        if s["method"] == "ALL" or len(calls) == 1:
            print(f'{s["endpoint"]:>12} {s["mode"]:>4}  n={s["n"]:<4} fail={s["failPct"]:>5}%  median={s["medianMs"]}ms  p95={s["p95Ms"]}ms  {s["errors"]}')


if __name__ == "__main__":
    main()
