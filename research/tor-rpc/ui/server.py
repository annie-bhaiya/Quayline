#!/usr/bin/env python3
"""Presentation UI for the Tor-for-RPC work. Standard library only, localhost only.

  python3 ui/server.py            # then open http://127.0.0.1:8700

Every button runs the real scripts in this repo (torGateway.py, lab/proxyLogger.py, curl, strace)
and shows their actual output. Parts that need Tor work once you have run ./lab.sh tor (and
./lab.sh gateway); until then they say so.
"""
import argparse
import csv
import glob
import http.server
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATIC = Path(__file__).resolve().parent / "static"
RES = ROOT / "results"
PY = sys.executable
EXEC = "https://ethereum-sepolia-rpc.publicnode.com"
TOR = "socks5h://127.0.0.1:9050"
HAS_STRACE = shutil.which("strace") is not None
ENDPOINTS = [
    "https://ethereum-sepolia-rpc.publicnode.com", "https://1rpc.io/sepolia", "https://sepolia.drpc.org",
    "https://rpc.sepolia.org", "https://sepolia.gateway.tenderly.co",
    "https://ethereum-sepolia.blockpi.network/v1/rpc/public", "https://eth-sepolia.public.blastapi.io",
    "https://sepolia.infura.io/v3/",
]


# ---------- helpers ----------
def freePort():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def portOpen(port, host="127.0.0.1"):
    try:
        socket.create_connection((host, port), timeout=1).close()
        return True
    except OSError:
        return False


def waitPort(port, secs=10):
    end = time.time() + secs
    while time.time() < end:
        if portOpen(port):
            return True
        time.sleep(0.1)
    return False


def maskIp(text):
    """hide the last two parts of any IPv4 (the real IP shows on a projector otherwise)"""
    return re.sub(r"\b(?!127\.)(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}\b", r"\1.\2.x.x", text)


def run(cmd, timeout=60):
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, cwd=ROOT)
        return p.returncode, (p.stdout + p.stderr).strip()
    except subprocess.TimeoutExpired:
        return -1, "timed out"


def curlJson(url, proxy=None, body=None, timeout=30):
    cmd = ["curl", "-s", "-m", str(timeout), "-w", "\n%{http_code} %{time_total}"]
    if proxy:
        cmd += ["-x", proxy]
    if body:
        cmd += ["-H", "content-type: application/json", "--data", body]
    rc, out = run(cmd + [url], timeout + 5)
    text, _, tail = out.rpartition("\n")
    try:
        code, t = tail.split()
        return int(code), round(float(t) * 1000), text
    except ValueError:
        return 0, None, out


def rpcBody(method, params=None):
    return json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or []})


def startProxyLogger(log):
    port = freePort()
    p = subprocess.Popen([PY, "lab/proxyLogger.py", "--port", str(port), "--log", log], cwd=ROOT,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    waitPort(port, 5)
    return p, port


def readJsonl(path):
    try:
        return [json.loads(l) for l in open(path) if l.strip()]
    except FileNotFoundError:
        return []


def connects(stracePath):
    rc, out = run([PY, "lab/connects.py", stracePath], 20)
    return {"clean": rc == 0, "lines": out.splitlines()}


# ---------- live checks ----------
_statusCache = {"t": 0, "v": None}


def status():
    if time.time() - _statusCache["t"] < 20 and _statusCache["v"]:
        return _statusCache["v"]
    s = {"torPort": portOpen(9050), "isTor": False, "exitIp": None, "gateway": None, "helios": portOpen(8545),
         "strace": HAS_STRACE, "tools": {"tor": (ROOT / "tools/tor/tor/tor").exists(),
                                          "anvil": (ROOT / "tools/foundry/anvil").exists(),
                                          "helios": (ROOT / "tools/helios/helios").exists()}}
    if s["torPort"]:
        code, _, text = curlJson("https://check.torproject.org/api/ip", TOR, timeout=30)
        try:
            j = json.loads(text)
            s["isTor"], s["exitIp"] = bool(j.get("IsTor")), j.get("IP")
        except Exception:
            pass
    try:
        with urllib.request.urlopen("http://127.0.0.1:8546/_gateway", timeout=2) as r:
            s["gateway"] = json.loads(r.read())
    except Exception:
        pass
    _statusCache.update(t=time.time(), v=s)
    return s


def whoami():
    out = {}
    code, ms, text = curlJson("https://check.torproject.org/api/ip", timeout=45)
    try:
        j = json.loads(text)
        out["direct"] = {"ip": maskIp(j.get("IP", "")), "isTor": j.get("IsTor"), "ms": ms}
    except Exception:
        out["direct"] = {"error": text[:120] or "no answer"}
    if portOpen(9050):
        code, ms, text = curlJson("https://check.torproject.org/api/ip", TOR, timeout=60)
        try:
            j = json.loads(text)
            out["tor"] = {"ip": j.get("IP"), "isTor": j.get("IsTor"), "ms": ms}
        except Exception:
            out["tor"] = {"error": text[:120] or "no answer"}
    else:
        out["tor"] = {"error": "Tor is not running. Start it with ./lab.sh tor"}
    return out


def dnsLeak():
    tmp = tempfile.mkdtemp(prefix="dnsleak")
    log = f"{tmp}/proxy.log"
    proc, port = startProxyLogger(log)
    runs = []
    try:
        for scheme in ("socks5", "socks5h"):
            n0 = len(readJsonl(log))
            st = f"{tmp}/{scheme}.strace"
            cmd = ["curl", "-s", "-m", "20", "-x", f"{scheme}://127.0.0.1:{port}", "-H", "content-type: application/json",
                   "--data", rpcBody("eth_chainId"), EXEC]
            if HAS_STRACE:
                cmd = ["strace", "-f", "-e", "trace=socket,connect,sendto,sendmsg", "-o", st] + cmd
            rc, ans = run(cmd, 30)
            time.sleep(0.3)
            saw = [x for x in readJsonl(log)[n0:] if x.get("proto") == "socks5"]
            runs.append({"scheme": scheme, "answer": ans[:120], "proxySaw": saw,
                         "connects": connects(st) if HAS_STRACE else None})
    finally:
        proc.terminate()
        shutil.rmtree(tmp, ignore_errors=True)
    return {"runs": runs}


def failClosed():
    tmp = tempfile.mkdtemp(prefix="failclosed")
    tests = []
    try:
        # T1: Tor missing
        dead = freePort()
        rc, out = run([PY, "torGateway.py", "--exec", EXEC, "--socks", f"127.0.0.1:{dead}", "--port", str(freePort())], 60)
        tests.append({"id": "T1", "title": "Tor is not running", "expect": "gateway refuses to start",
                      "pass": rc != 0 and "refusing to start" in out, "output": maskIp(out)})
        # T2: SOCKS port is a plain proxy, not Tor
        p2, port2 = startProxyLogger(f"{tmp}/t2.log")
        rc, out = run([PY, "torGateway.py", "--exec", EXEC, "--socks", f"127.0.0.1:{port2}", "--port", str(freePort())], 60)
        p2.terminate()
        tests.append({"id": "T2", "title": "Something that is not Tor pretends to be Tor", "expect": "gateway refuses to start",
                      "pass": rc != 0 and "not Tor" in out, "output": maskIp(out)})
        # T3 + T4: lab mode through the logging proxy, then the proxy dies
        log3 = f"{tmp}/t3.log"
        p3, port3 = startProxyLogger(log3)
        gw = freePort()
        cmd = [PY, "torGateway.py", "--exec", EXEC, "--beacon", "http://unstable.sepolia.beacon-api.nimbus.team",
               "--socks", f"127.0.0.1:{port3}", "--port", str(gw), "--lab-skip-tor-check"]
        st = f"{tmp}/gw.strace"
        if HAS_STRACE:
            cmd = ["strace", "-f", "-e", "trace=socket,connect,sendto,sendmsg", "-o", st] + cmd
        g = subprocess.Popen(cmd, cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        waitPort(gw, 10)
        answers = []
        for m in ("eth_chainId", "eth_blockNumber"):
            code, ms, text = curlJson(f"http://127.0.0.1:{gw}/", body=rpcBody(m), timeout=40)
            answers.append(f"{m} -> {text}  ({ms} ms)")
        saw = [x for x in readJsonl(log3) if x.get("proto") == "socks5"]
        okT3 = all('"result"' in a for a in answers) and saw and all(s.get("addr") == "hostname" for s in saw)
        tests.append({"id": "T3", "title": "Normal use (lab proxy standing in for Tor)",
                      "expect": "requests work; only hostnames reach the proxy, never IPs",
                      "pass": bool(okT3), "output": "\n".join(answers) + "\n\nproxy received:\n" +
                      "\n".join(f'  {s["target"]}  sent as {s["addr"]}  circuit tag "{s.get("user", "-")}"' for s in saw)})
        p3.terminate()
        time.sleep(0.5)
        code, ms, text = curlJson(f"http://127.0.0.1:{gw}/", body=rpcBody("eth_blockNumber"), timeout=40)
        tests.append({"id": "T4", "title": "Tor dies while the wallet is running", "expect": "clear error, nothing sent directly",
                      "pass": code == 502 and "not sent directly" in text, "output": f"HTTP {code}\n{text}"})
        os.killpg(g.pid, 15)                      # strace + the gateway under it
        try:
            g.wait(5)
        except subprocess.TimeoutExpired:
            os.killpg(g.pid, 9)
            g.wait(5)
        if HAS_STRACE:
            c = connects(st)
            tests.append({"id": "Trace", "title": "Every connection the gateway opened (strace)",
                          "expect": "only 127.0.0.1", "pass": c["clean"], "output": "\n".join(c["lines"])})
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return {"tests": tests}


def compare(method):
    params = {"eth_blockNumber": [], "eth_getBalance": ["0x000000000000000000000000000000000000dEaD", "latest"]}.get(method, [])
    body = rpcBody(method, params)
    rows = []
    targets = [("Direct", EXEC, None)]
    if portOpen(8546):
        targets.append(("Through Tor (gateway)", "http://127.0.0.1:8546/", None))
    if portOpen(8545):
        targets.append(("Helios over Tor (verified)", "http://127.0.0.1:8545/", None))
    for name, url, px in targets:
        code, ms, text = curlJson(url, px, body, 60)
        rows.append({"path": name, "http": code, "ms": ms, "answer": text[:160]})
    return {"rows": rows, "gateway": portOpen(8546), "helios": portOpen(8545)}


def survey(viaTor):
    if viaTor and not portOpen(9050):
        return {"error": "Tor is not running. Start it with ./lab.sh tor"}
    px = TOR if viaTor else None

    def one(u):
        code, ms, text = curlJson(u, px, rpcBody("eth_blockNumber"), 40)
        ok = code == 200 and '"result"' in text
        pc, _, pt = curlJson(u, px, rpcBody("eth_getProof", ["0x000000000000000000000000000000000000dEaD", [], "latest"]), 40)
        cf = "cloudflare" in run(["curl", "-s", "-m", "20", "-o", "/dev/null", "-D", "-"] + (["-x", px] if px else []) +
                                 ["-H", "content-type: application/json", "--data", rpcBody("eth_blockNumber"), u], 25)[1].lower()
        note = "" if ok else (re.sub(r"\s+", " ", text)[:90] or f"HTTP {code}")
        return {"endpoint": u.replace("https://", ""), "ok": ok, "ms": ms if ok else None,
                "getProof": "accountProof" in pt, "cloudflare": cf, "note": note}
    with ThreadPoolExecutor(8) as ex:
        rows = list(ex.map(one, ENDPOINTS))
    return {"rows": rows, "viaTor": viaTor}


# ---------- stored results ----------
def readCsv(path):
    try:
        with open(path) as f:
            return list(csv.DictReader(f))
    except FileNotFoundError:
        return []


def results():
    out = {"bench": [], "probe": {}, "files": sorted(os.path.basename(p) for p in glob.glob(str(RES / "*")))}
    p = RES / "anvil.run.txt"
    if p.exists():
        out["anvilRun"] = "\n".join(l for l in p.read_text().splitlines()[:14])
    labels = {"direct": ("Direct", "PublicNode"), "direct1rpc": ("Direct", "1RPC"),
              "tor": ("Through Tor", "PublicNode"), "helios": ("Helios over Tor", "PublicNode")}
    for f in ["benchDirect_publicnode", "benchDirect_1rpc", "benchTor", "helios_publicnode/benchHelios"]:
        for r in readCsv(RES / f"{f}_summary.csv"):
            if r["method"] != "ALL":
                continue
            path, ep = labels.get(r["endpoint"], (r["endpoint"], ""))
            out["bench"].append({"source": f, "path": path, "endpoint": ep, "mode": r["mode"], "n": int(r["n"]),
                                 "failPct": float(r["failPct"]), "median": int(r["medianMs"]) if r["medianMs"] else None,
                                 "p95": int(r["p95Ms"]) if r["p95Ms"] else None, "errors": r["errors"]})
    out["probe"]["direct"] = readCsv(ROOT / "directBaseline.csv")
    for p in sorted(glob.glob(str(RES / "torProbe_*.csv"))):
        out["probe"][os.path.basename(p)] = [r for r in readCsv(p) if r.get("endpoint")]
    for name in ["helios_publicnode/heliosSync.txt", "failClosed.txt", "infuraTorNoKey.txt", "gatewayRealTor.log"]:
        p = RES / name
        if p.exists():
            out[name.split("/")[-1]] = p.read_text()[:2000]
    for tool, path in [("anvil", "anvil.upstream.log"), ("helios", "helios_publicnode/helios.upstream.log")]:
        rows = readJsonl(RES / path)
        if rows:
            cnt = {}
            for r in rows:
                cnt[r.get("method") or r.get("path")] = cnt.get(r.get("method") or r.get("path"), 0) + 1
            addrs = sorted({p.lower() for r in rows for p in (r.get("params") or []) if isinstance(p, str) and len(p) == 42 and p.startswith("0x")})
            out[f"{tool}Upstream"] = {"calls": len(rows), "methods": cnt, "addresses": addrs}
    return out


# ---------- http ----------
TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2",
         ".svg": "image/svg+xml"}
API = {"/api/status": lambda q: status(), "/api/whoami": lambda q: whoami(), "/api/dnsleak": lambda q: dnsLeak(),
       "/api/failclosed": lambda q: failClosed(), "/api/results": lambda q: results(),
       "/api/compare": lambda q: compare(q.get("method", "eth_blockNumber")),
       "/api/survey": lambda q: survey(q.get("tor") == "1")}
LOCK = threading.Lock()


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, data, ctype):
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(data)))
        self.send_header("cache-control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path, _, qs = self.path.partition("?")
        q = dict(p.split("=", 1) for p in qs.split("&") if "=" in p)
        if path in API:
            try:
                heavy = path in ("/api/dnsleak", "/api/failclosed")
                if heavy and not LOCK.acquire(blocking=False):
                    return self.send(409, b'{"error":"another demo is running"}', "application/json")
                try:
                    data = API[path](q)
                finally:
                    if heavy:
                        LOCK.release()
                return self.send(200, json.dumps(data).encode(), "application/json")
            except Exception as e:
                return self.send(500, json.dumps({"error": f"{type(e).__name__}: {e}"}).encode(), "application/json")
        f = (STATIC / ("index.html" if path == "/" else path.lstrip("/"))).resolve()
        if STATIC in f.parents and f.is_file():
            return self.send(200, f.read_bytes(), TYPES.get(f.suffix, "application/octet-stream"))
        self.send(404, b"not found", "text/plain")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8700)
    a = ap.parse_args()
    print(f"Tor RPC presentation UI -> http://127.0.0.1:{a.port}", flush=True)
    http.server.ThreadingHTTPServer(("127.0.0.1", a.port), H).serve_forever()
