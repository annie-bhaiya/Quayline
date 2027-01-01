#!/usr/bin/env python3
"""List every network destination in an strace log (strace -f -e trace=connect,sendto,sendmsg -o FILE ...).

Anything that is not 127.0.0.1 / ::1 is a connection that did NOT go through the local gateway / Tor.
Port 53 = a DNS query made by the tool itself (DNS leak).

  python3 lab/connects.py results/helios.strace
"""
import collections
import re
import sys

RX4 = re.compile(r'sin_port=htons\((\d+)\), sin_addr=inet_addr\("([\d.]+)"\)')
RX6 = re.compile(r'sin6_port=htons\((\d+)\).*?inet_pton\(AF_INET6, "([0-9a-f:.]+)"')
LOCAL = {"127.0.0.1", "::1", "0.0.0.0", "::"}

SOCK = re.compile(r'^(\d+)\s+socket\(AF_INET6?, (SOCK_\w+)[^=]*= (\d+)')
CONN = re.compile(r'^(\d+)\s+(?:connect|sendto|sendmsg)\((\d+),')
kind = {}                                  # (pid, fd) -> SOCK_STREAM / SOCK_DGRAM
seen = collections.Counter()
proto = {}
for line in open(sys.argv[1], errors="replace"):
    if (m := SOCK.match(line)):
        kind[(m[1], m[3])] = "tcp" if m[2] == "SOCK_STREAM" else "udp"
    c = CONN.match(line)
    for port, ip in RX4.findall(line) + RX6.findall(line):
        seen[(ip, int(port))] += 1
        if c:
            proto[(ip, int(port))] = kind.get((c[1], c[2]), "?")

outside = {k: v for k, v in seen.items() if k[0] not in LOCAL and not k[0].startswith("127.")}
for (ip, port), n in sorted(seen.items()):
    pr = proto.get((ip, port), "?")
    if (ip, port) not in outside:
        tag = "local"
    elif port == 53:
        tag = "DNS LEAK (tool resolved a name itself)"
    elif pr == "udp":
        tag = "udp probe after a local DNS lookup (no data sent, but the name was resolved locally)"
    else:
        tag = "DIRECT connection (bypasses Tor)"
    print(f"{n:5}  {pr:3}  {ip}:{port}  {tag}")
print("RESULT:", "only localhost: nothing bypassed the local proxy / gateway" if not outside
      else f"{len(outside)} outside destination(s), see above")
sys.exit(1 if outside else 0)
