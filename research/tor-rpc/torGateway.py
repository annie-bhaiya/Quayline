#!/usr/bin/env python3
"""Fail-closed Tor gateway for wallet RPC. Standard library only.

Wallet / Helios / Anvil talk plain HTTP to this gateway on localhost; the gateway is the ONLY thing
that talks to the internet, and it can only do that through Tor's SOCKS port:

  wallet  ->  http://127.0.0.1:8546/        ->  Tor  ->  execution RPC  (JSON-RPC)
  helios  ->  http://127.0.0.1:8546/beacon  ->  Tor  ->  consensus API  (REST)

Fail-closed rules:
  1. no direct socket to the internet exists in this file; every upstream socket is a SOCKS5 connect
  2. hostnames go to Tor as names (SOCKS5 ATYP 3, i.e. socks5h), never resolved locally -> no DNS leak
  3. on start it asks check.torproject.org through the SOCKS port and refuses to run unless IsTor=true
  4. any SOCKS / TLS / upstream error -> JSON-RPC error back to the client, never a retry without Tor
Each route gets its own SOCKS username, so Tor puts it on its own circuit (IsolateSOCKSAuth).
Only method names and timings are logged, never params (they hold addresses).

  python3 torGateway.py --exec https://ethereum-sepolia-rpc.publicnode.com \
                        --beacon http://unstable.sepolia.beacon-api.nimbus.team
"""
import argparse
import http.client
import http.server
import json
import os
import socket
import ssl
import sys
import threading
import time
from urllib.parse import urlsplit

A = None
STATS = {"ok": 0, "fail": 0}
lock = threading.Lock()


class TorDown(Exception):
    pass


def socksConnect(host, port, user, timeout=60):
    """SOCKS5 CONNECT with the hostname (ATYP 3) and user/pass auth (only used for circuit isolation)."""
    try:
        s = socket.create_connection((A.socksHost, A.socksPort), timeout=timeout)   # localhost only
    except OSError as e:
        raise TorDown(f"socks port {A.socksHost}:{A.socksPort} unreachable ({e.strerror or e})")
    try:
        s.sendall(b"\x05\x01\x02")                         # one method offered: username/password
        if s.recv(2) != b"\x05\x02":
            raise TorDown("socks server refused user/pass auth")
        u, p = user.encode(), b"x"
        s.sendall(b"\x01" + bytes([len(u)]) + u + bytes([len(p)]) + p)
        if s.recv(2)[1:] != b"\x00":
            raise TorDown("socks auth failed")
        h = host.encode()
        s.sendall(b"\x05\x01\x00\x03" + bytes([len(h)]) + h + port.to_bytes(2, "big"))
        rep = s.recv(4)
        if len(rep) < 4 or rep[1] != 0:
            raise TorDown(f"socks connect to {host}:{port} failed (reply {rep[1] if len(rep) > 1 else '?'})")
        skip = {1: 4, 4: 16}.get(rep[3])
        s.recv((s.recv(1)[0] if skip is None else skip) + 2)  # bound addr + port, ignored
        return s
    except Exception:
        s.close()
        raise


class SocksHTTPS(http.client.HTTPSConnection):
    def __init__(self, host, port, user, **kw):
        super().__init__(host, port, context=ssl.create_default_context(), **kw)
        self.user = user

    def connect(self):
        self.sock = self._context.wrap_socket(socksConnect(self.host, self.port, self.user, self.timeout),
                                              server_hostname=self.host)


class SocksHTTP(http.client.HTTPConnection):
    def __init__(self, host, port, user, **kw):
        super().__init__(host, port, **kw)
        self.user = user

    def connect(self):
        self.sock = socksConnect(self.host, self.port, self.user, self.timeout)


SLOTS = threading.BoundedSemaphore(6)   # max parallel upstream requests (bursts from anvil overload one circuit)
POOL: dict = {}          # (url base, user) -> idle keep-alive connections (all of them are SOCKS ones)


def upstream(url, method, path, body, hdrs, user, reuse=True, attempt=0):
    u = urlsplit(url)
    key = (u.scheme, u.hostname, u.port, user)
    c = None
    if reuse:
        with lock:
            if POOL.get(key):
                c = POOL[key].pop()
    fresh = c is None
    if fresh:
        cls = SocksHTTPS if u.scheme == "https" else SocksHTTP
        c = cls(u.hostname, u.port or (443 if u.scheme == "https" else 80), user, timeout=A.timeout)
    try:
        c.request(method, (u.path.rstrip("/") + path) or "/", body=body, headers=hdrs)
        r = c.getresponse()
        out = r.status, r.read(), r.getheader("content-type", "application/json")
    except (http.client.RemoteDisconnected, BrokenPipeError, ConnectionResetError):
        c.close()
        if fresh and attempt >= 2:
            raise
        # stale keep-alive or a reset over Tor: retry on a new stream, still through Tor (never direct)
        return upstream(url, method, path, body, hdrs, user, reuse=False, attempt=attempt + (1 if fresh else 0))
    except Exception:
        c.close()
        raise
    if reuse and not r.will_close:
        with lock:
            POOL.setdefault(key, []).append(c)
    else:
        c.close()
    return out


def torCheck():
    st, body, _ = upstream("https://check.torproject.org", "GET", "/api/ip", None, {"user-agent": "torGateway"}, "check", reuse=False)
    j = json.loads(body)
    return st == 200 and j.get("IsTor") is True, j.get("IP")


class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def reply(self, code, data, ctype="application/json"):
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def route(self):
        if self.path.startswith("/beacon"):
            return A.beacon, self.path[len("/beacon"):] or "/", "beacon"
        return A.exec, "" if self.path in ("", "/") else self.path, "exec"

    def handle1(self, body=None):
        base, path, tag = self.route()
        if not base:
            return self.reply(404, b'{"error":"no upstream for this route"}')
        names = []
        if body:
            try:
                j = json.loads(body)
                names = [c.get("method") for c in (j if isinstance(j, list) else [j])]
            except Exception:
                pass
        t0 = time.perf_counter()
        try:
            hdrs = {"content-type": self.headers.get("content-type", "application/json"),
                    "accept": self.headers.get("accept", "*/*"), "user-agent": "torGateway"}
            with SLOTS:
                st, data, ctype = upstream(base, self.command, path, body, hdrs, tag)
            ok = True
        except Exception as e:                        # fail closed: report, never fall back
            msg = f"tor egress failed, request not sent directly: {e}"
            st, ctype, ok = 502, "application/json", False
            data = json.dumps({"jsonrpc": "2.0", "id": None, "error": {"code": -32603, "message": msg}}).encode()
        ms = round((time.perf_counter() - t0) * 1000)
        with lock:
            STATS["ok" if ok else "fail"] += 1
        print(json.dumps({"route": tag, "methods": names or [path.split("?")[0]], "status": st, "ms": ms}), flush=True)
        self.reply(st, data, ctype)

    def do_GET(self):
        if self.path == "/_gateway":
            return self.reply(200, json.dumps(STATS).encode())
        self.handle1()

    def do_POST(self):
        self.handle1(self.rfile.read(int(self.headers.get("content-length") or 0)))


def main():
    global A
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8546)
    ap.add_argument("--socks", default="127.0.0.1:9050")
    ap.add_argument("--exec", required=True, help="execution JSON-RPC URL")
    ap.add_argument("--beacon", help="consensus (beacon) API base URL, served under /beacon")
    ap.add_argument("--timeout", type=float, default=60)
    ap.add_argument("--lab-skip-tor-check", action="store_true",
                    help="LAB ONLY: run against a non-Tor SOCKS server (e.g. proxyLogger) to test the plumbing")
    A = ap.parse_args()
    A.socksHost, p = A.socks.rsplit(":", 1)
    A.socksPort = int(p)
    if A.socksHost not in ("127.0.0.1", "localhost", "::1"):
        sys.exit("socks proxy must be on this machine")
    if A.lab_skip_tor_check:
        print("WARNING: tor check skipped (lab mode). Traffic is NOT anonymised unless the SOCKS port is Tor.", flush=True)
    else:
        try:
            isTor, ip = torCheck()
        except Exception as e:
            sys.exit(f"refusing to start: tor check failed ({e})")
        if not isTor:
            sys.exit(f"refusing to start: SOCKS port is not Tor (exit IP {ip})")
        print(f"tor ok, exit {ip}", flush=True)
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", A.port), H)
    print(f"torGateway on http://127.0.0.1:{A.port}  exec -> {A.exec}" + (f"  /beacon -> {A.beacon}" if A.beacon else ""), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
