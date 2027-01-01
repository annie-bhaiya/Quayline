#!/bin/bash
# probe Sepolia RPCs: success rate, median / p95 latency, eth_getProof support, cloudflare or not
# direct:    ./rpcProbe.sh
# over tor:  PROXY=socks5h://127.0.0.1:9050 ./rpcProbe.sh      (socks5h = DNS also goes through tor)
# more runs: N=100 ./rpcProbe.sh
N=${N:-10}
eps=${EPS:-"https://ethereum-sepolia-rpc.publicnode.com https://1rpc.io/sepolia https://sepolia.drpc.org https://rpc.sepolia.org https://sepolia.gateway.tenderly.co https://ethereum-sepolia.blockpi.network/v1/rpc/public https://eth-sepolia.public.blastapi.io"}
px=(); [ -n "$PROXY" ] && px=(-x "$PROXY")
bn='{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'
gp='{"jsonrpc":"2.0","id":1,"method":"eth_getProof","params":["0x0000000000000000000000000000000000000000",[],"latest"]}'
tmp=$(mktemp)

[ -n "$PROXY" ] && echo "exit check: $(curl -s -m 30 "${px[@]}" https://check.torproject.org/api/ip)"
echo "endpoint,ok,n,medianMs,p95Ms,getProof,cloudflare,lastError"
for u in $eps; do
  ts=(); fails=0; lastErr=""
  for i in $(seq 1 "$N"); do
    out=$(curl -s -m 30 "${px[@]}" -o "$tmp" -w "%{http_code} %{time_total}" -H 'content-type: application/json' --data "$bn" "$u")
    code=${out% *}; t=${out#* }
    if [ "$code" = 200 ] && grep -q '"result"' "$tmp"; then ts+=("$t")
    else fails=$((fails+1)); lastErr="http $code: $(head -c 80 "$tmp" | tr -d '\n,')"; fi
  done
  stats=$(printf "%s\n" "${ts[@]}" | grep . | sort -n | awk '{a[NR]=$1} END{if(NR){i=int(NR*0.95+0.999); printf "%.0f,%.0f", a[int((NR+1)/2)]*1000, a[i]*1000} else printf "-,-"}')
  curl -s -m 30 "${px[@]}" -H 'content-type: application/json' --data "$gp" "$u" | grep -q accountProof && pf=yes || pf=no
  curl -s -m 30 "${px[@]}" -D - -o /dev/null -H 'content-type: application/json' --data "$bn" "$u" | grep -qi '^server: cloudflare' && cf=yes || cf=no
  echo "$u,$((N-fails)),$N,$stats,$pf,$cf,$lastErr"
done
rm -f "$tmp"
