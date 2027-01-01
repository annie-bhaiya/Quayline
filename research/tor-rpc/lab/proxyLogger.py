#!/usr/bin/env python3
"""Logging proxy for lab tests (NOT Tor, it connects directly).

Speaks SOCKS5 and HTTP proxy (CONNECT + plain absolute-form GET/POST) on one port and logs, per
connection, what the client handed us:
  - socks5 with a hostname (ATYP 3)  -> DNS would happen at the proxy (socks5h, good)
  - socks5 with an IP     (ATYP 1/4) -> client already resolved the name itself (DNS leak)
  - http CONNECT host:port            -> works with Tor's HTTPTunnelPort
  - http absolute-form (GET http://..) -> Tor's HTTPTunnelPort would REJECT this
Use it to see whether a tool honours a proxy setting and how.

  python3 proxyLogger.py --port 8899 --log proxy.log
"""
import argparse
import asyncio
import json
import time

LOG = None


def note(**kv):
    kv["t"] = round(time.time(), 3)
    line = json.dumps(kv)
    print(line, flush=True)
    if LOG:
        with open(LOG, "a") as f:
            f.write(line + "\n")


async def pipe(r, w):
    try:
        while (b := await r.read(65536)):
            w.write(b)
            await w.drain()
    except Exception:
        pass
    finally:
        w.close()


async def splice(cr, cw, host, port, first=b""):
    ur, uw = await asyncio.open_connection(host, port)
    if first:
        uw.write(first)
    await asyncio.gather(pipe(cr, uw), pipe(ur, cw))


async def socks5(cr, cw):
    n = (await cr.readexactly(1))[0]
    meths = await cr.readexactly(n)
    user = None
    if 2 in meths:                               # user/pass: tor uses it only to pick a circuit
        cw.write(b"\x05\x02")
        await cr.readexactly(1)
        user = (await cr.readexactly((await cr.readexactly(1))[0])).decode()
        await cr.readexactly((await cr.readexactly(1))[0])
        cw.write(b"\x01\x00")
    else:
        cw.write(b"\x05\x00")
    _, cmd, _, atyp = await cr.readexactly(4)
    if atyp == 3:
        host = (await cr.readexactly((await cr.readexactly(1))[0])).decode()
        kind = "hostname"
    elif atyp == 1:
        host = ".".join(map(str, await cr.readexactly(4)))
        kind = "ip"
    else:
        raw = await cr.readexactly(16)
        host = ":".join(raw[i:i + 2].hex() for i in range(0, 16, 2))
        kind = "ip"
    port = int.from_bytes(await cr.readexactly(2), "big")
    note(proto="socks5", target=f"{host}:{port}", addr=kind, **({"user": user} if user else {}))
    cw.write(b"\x05\x00\x00\x01" + bytes(4) + b"\x00\x00")
    await cw.drain()
    await splice(cr, cw, host, port)


async def httpProxy(cr, cw, first):
    head = first + await cr.readuntil(b"\r\n\r\n")
    line = head.split(b"\r\n", 1)[0].decode()
    method, target, ver = line.split(" ", 2)
    if method == "CONNECT":
        host, port = target.rsplit(":", 1)
        note(proto="http-connect", target=target)
        cw.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
        await cw.drain()
        await splice(cr, cw, host, int(port))
    else:                                         # absolute-form: GET http://host[:port]/path
        rest = target.split("://", 1)[1]
        hostport, _, path = rest.partition("/")
        host, _, port = hostport.partition(":")
        note(proto="http-absolute", method=method, target=f"{hostport}", path="/" + path.split("?")[0])
        newHead = head.replace(line.encode(), f"{method} /{path} {ver}".encode(), 1)
        await splice(cr, cw, host, int(port or 80), newHead)


async def handle(cr, cw):
    try:
        b = await cr.read(1)
        if not b:                                 # a bare connect+close (port check), not a client
            cw.close()
            return
        if b == b"\x05":
            await socks5(cr, cw)
        else:
            await httpProxy(cr, cw, b)
    except Exception as e:
        note(proto="error", err=type(e).__name__)
        cw.close()


async def main():
    global LOG
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8899)
    ap.add_argument("--log")
    a = ap.parse_args()
    LOG = a.log
    srv = await asyncio.start_server(handle, "127.0.0.1", a.port)
    print(f"proxyLogger on 127.0.0.1:{a.port}", flush=True)
    async with srv:
        await srv.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
