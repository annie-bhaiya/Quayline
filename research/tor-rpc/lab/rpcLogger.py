#!/usr/bin/env python3
"""JSON-RPC / REST logging forwarder: point a tool at it to see exactly what it asks the upstream node.

  python3 rpcLogger.py --port 8547 --upstream https://ethereum-sepolia-rpc.publicnode.com --log exec.log

Logs method + params for JSON-RPC (batch too), or the path for REST (beacon API). This is what the
RPC provider learns, Tor or not. Connects to the upstream directly (lab tool, not Tor).
"""
import argparse
import http.server
import json
import time
import urllib.request

A = None


def note(rec):
    rec["t"] = round(time.time(), 3)
    with open(A.log, "a") as f:
        f.write(json.dumps(rec) + "\n")


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def fwd(self, body=None):
        url = A.upstream.rstrip("/") + self.path if self.path != "/" else A.upstream
        hdrs = {"content-type": self.headers.get("content-type", "application/json"),
                "accept": self.headers.get("accept", "*/*"), "user-agent": "rpcLogger"}
        req = urllib.request.Request(url, data=body, headers=hdrs, method=self.command)
        t0 = time.perf_counter()
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                code, data, ctype = r.status, r.read(), r.headers.get("content-type", "application/json")
        except urllib.error.HTTPError as e:
            code, data, ctype = e.code, e.read(), e.headers.get("content-type", "text/plain")
        except Exception as e:
            code, data, ctype = 502, json.dumps({"error": type(e).__name__}).encode(), "application/json"
        ms = round((time.perf_counter() - t0) * 1000)
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
        return code, ms

    def do_GET(self):
        code, ms = self.fwd()
        note({"kind": "rest", "path": self.path.split("?")[0], "code": code, "ms": ms})

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length") or 0))
        code, ms = self.fwd(body)
        try:
            j = json.loads(body)
            calls = j if isinstance(j, list) else [j]
            for c in calls:
                note({"kind": "rpc", "method": c.get("method"), "params": c.get("params"), "batch": len(calls),
                      "code": code, "ms": ms})
        except Exception:
            note({"kind": "post", "path": self.path, "code": code, "ms": ms})


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8547)
    ap.add_argument("--upstream", required=True)
    ap.add_argument("--log", required=True)
    A = ap.parse_args()
    s = http.server.ThreadingHTTPServer(("127.0.0.1", A.port), H)
    print(f"rpcLogger 127.0.0.1:{A.port} -> {A.upstream}", flush=True)
    s.serve_forever()
