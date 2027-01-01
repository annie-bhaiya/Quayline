#!/bin/bash
# Person 1 experiments, one step at a time. Run from anywhere:
#   ./lab.sh tor         start user-level Tor (tools/tor), wait for bootstrap
#   ./lab.sh probe       public RPCs + Infura over Tor: reachable? Cloudflare-blocked? latency
#   ./lab.sh gateway     start the fail-closed gateway (refuses to start if not Tor)
#   ./lab.sh bench       direct vs Tor benchmark (N=50, ~15 min)
#   ./lab.sh helios      Helios on Sepolia through the gateway: sync time, upstream calls, bypass check, benchmark
#   ./lab.sh anvil       Anvil fork through the gateway: what the upstream learns from a simulation, bypass check
#   ./lab.sh failclosed  stop Tor under a running gateway; requests must fail, not go direct
#   ./lab.sh stop        stop everything this script started
# Results go to results/. Nothing here needs root.
set -u
cd "$(dirname "$0")"
EXEC=${EXEC:-https://ethereum-sepolia-rpc.publicnode.com}
BEACON=${BEACON:-http://unstable.sepolia.beacon-api.nimbus.team}
TOR="socks5h://127.0.0.1:9050"
mkdir -p results run/torData && chmod 700 run/torData

pidOf() { cat "run/$1.pid" 2>/dev/null; }
alive() { local p; p=$(pidOf "$1"); [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }
stopOne() { alive "$1" && kill "$(pidOf "$1")" && echo "stopped $1"; rm -f "run/$1.pid"; }
rpc() { curl -s -m 60 -H 'content-type: application/json' --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":${3:-[]}}" "$1"; }

case "${1:-}" in
tor)
  alive tor && { echo "tor already running"; exit 0; }
  : > run/tor.log
  LD_LIBRARY_PATH=tools/tor/tor nohup tools/tor/tor/tor -f run/torrc > /dev/null 2>&1 &
  echo $! > run/tor.pid
  for i in $(seq 1 120); do grep -q "Bootstrapped 100%" run/tor.log && break; sleep 1; done
  grep -E "Bootstrapped" run/tor.log | tail -3
  if grep -q "Bootstrapped 100%" run/tor.log; then
    echo "check: $(curl -s -m 60 -x $TOR https://check.torproject.org/api/ip)"
  else
    echo "NOT bootstrapped after 120 s: the network may block Tor. Note it as a finding; bridges (snowflake) are the fix."
  fi ;;

probe)
  alive tor || { echo "run ./lab.sh tor first"; exit 1; }
  echo "== public RPCs over Tor (3 circuits: new SOCKS user each pass)"
  for c in a b c; do
    echo "-- circuit $c: $(curl -s -m 60 -x socks5h://$c:x@127.0.0.1:9050 https://check.torproject.org/api/ip)"
    PROXY=socks5h://$c:x@127.0.0.1:9050 N=10 ./rpcProbe.sh | tee "results/torProbe_$c.csv"
  done
  echo "== Infura over Tor without a key: 'invalid project id' = reachable (not blocked); HTML/403 = blocked"
  curl -s -m 60 -x $TOR -w "  (http %{http_code})\n" -H 'content-type: application/json' \
       --data '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' https://sepolia.infura.io/v3/ | tee results/infuraTorNoKey.txt
  if [ -n "${INFURA_URL:-}" ]; then
    echo "== Infura with the team key (INFURA_URL), over Tor"
    PROXY=$TOR N=20 EPS="$INFURA_URL" ./rpcProbe.sh | sed -E 's#/v3/[0-9a-f]+#/v3/<key>#' | tee results/infuraTorKey.csv
  fi ;;

gateway)
  alive gateway && { echo "gateway already running"; exit 0; }
  nohup python3 torGateway.py --exec "$EXEC" --beacon "$BEACON" > results/gateway.log 2>&1 &
  echo $! > run/gateway.pid; sleep 15; head -3 results/gateway.log
  alive gateway || echo "gateway refused to start (see above): that is the fail-closed check working" ;;

bench)
  alive gateway || { echo "run ./lab.sh gateway first"; exit 1; }
  python3 bench.py --n "${N:-50}" --out results/benchTor direct="$EXEC" tor=http://127.0.0.1:8546 ;;

helios)
  alive gateway || { echo "run ./lab.sh gateway first"; exit 1; }
  CP=$(curl -s -m 60 http://127.0.0.1:8546/beacon/eth/v1/beacon/headers/finalized | python3 -c "import sys,json; print(json.load(sys.stdin)['data']['root'])")
  echo "checkpoint (fetched over Tor): $CP" | tee results/heliosCheckpoint.txt
  rm -f results/helios.upstream.log
  nohup python3 lab/rpcLogger.py --port 8547 --upstream http://127.0.0.1:8546 --log results/helios.upstream.log > /dev/null 2>&1 &
  echo $! > run/heliosLogger.pid; sleep 1
  t0=$(date +%s)
  nohup strace -f -e trace=socket,connect,sendto,sendmsg -o results/helios.strace \
    tools/helios/helios ethereum --network sepolia --execution-rpc http://127.0.0.1:8547 \
    --consensus-rpc http://127.0.0.1:8546/beacon --checkpoint "$CP" --rpc-port 8545 --data-dir run/heliosData \
    > results/helios.log 2>&1 &
  echo $! > run/helios.pid
  for i in $(seq 1 300); do rpc http://127.0.0.1:8545 eth_blockNumber | grep -q result && break; sleep 1; done
  echo "helios ready after $(( $(date +%s) - t0 )) s: $(rpc http://127.0.0.1:8545 eth_blockNumber)" | tee results/heliosSync.txt
  echo "== one verified balance read, and what Helios asked the RPC for it"
  n0=$(wc -l < results/helios.upstream.log)
  rpc http://127.0.0.1:8545 eth_getBalance '["0x000000000000000000000000000000000000dEaD","latest"]'; echo
  sleep 1; tail -n +$((n0 + 1)) results/helios.upstream.log | python3 -c "import sys,json; [print(' ', j['method'], json.dumps(j['params'])[:120]) for j in map(json.loads, sys.stdin)]"
  python3 bench.py --n "${N:-30}" --calls eth_blockNumber,eth_getBalance,eth_call --modes warm --out results/benchHelios \
    direct="$EXEC" tor=http://127.0.0.1:8546 helios=http://127.0.0.1:8545
  stopOne helios; stopOne heliosLogger; sleep 1
  echo "== did Helios connect anywhere except the gateway?"; python3 lab/connects.py results/helios.strace ;;

anvil)
  alive gateway || { echo "run ./lab.sh gateway first"; exit 1; }
  rm -f results/anvil.upstream.log
  nohup python3 lab/rpcLogger.py --port 8548 --upstream http://127.0.0.1:8546 --log results/anvil.upstream.log > /dev/null 2>&1 &
  echo $! > run/anvilLogger.pid; sleep 1
  nohup strace -f -e trace=socket,connect,sendto,sendmsg -o results/anvil.strace \
    tools/foundry/anvil --fork-url http://127.0.0.1:8548 --port 8555 --timeout 120000 --silent > results/anvil.log 2>&1 &
  echo $! > run/anvil.pid
  for i in $(seq 1 120); do rpc http://127.0.0.1:8555 eth_chainId | grep -q result && break; sleep 1; done
  export ETH_RPC_TIMEOUT=300                       # each simulated step makes dozens of upstream reads over Tor
  C="tools/foundry/cast"; A=http://127.0.0.1:8555
  step() { local t0=$(date +%s.%N); "$@"; local rc=$?; printf "   (%.1f s)\n" "$(echo "$(date +%s.%N) - $t0" | bc)" >&2; return $rc; }
  USDC=0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238; DEAD=0x000000000000000000000000000000000000dEaD
  KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80   # anvil's public test key #0, fork-local only
  echo "== simulate: balance, token balance, a transfer and a token approve, all on the local fork"
  echo "ETH balance of 0x...dEaD:"; step $C balance $DEAD --rpc-url $A
  echo "USDC balanceOf(0x...dEaD):"; step $C call $USDC "balanceOf(address)(uint256)" $DEAD --rpc-url $A
  echo "send 0.01 ETH (fork only, never broadcast):"; step $C send $DEAD --value 0.01ether --private-key $KEY --rpc-url $A --json | python3 -c "import sys,json; r=json.load(sys.stdin); print('   status', r['status'], 'gasUsed', int(r['gasUsed'],16))"
  echo "USDC approve (fork only, never broadcast):"; step $C send $USDC "approve(address,uint256)" 0x000000000000000000000000000000000000bEEF 1000000 --private-key $KEY --rpc-url $A --json | python3 -c "import sys,json; r=json.load(sys.stdin); print('   status', r['status'], 'gasUsed', int(r['gasUsed'],16))"
  stopOne anvil; stopOne anvilLogger; sleep 1
  echo "== what the upstream RPC learned from this local simulation"
  python3 - <<'EOF'
import json, collections
rows = [json.loads(l) for l in open("results/anvil.upstream.log")]
print(f"{len(rows)} upstream calls")
for m, n in collections.Counter(r["method"] for r in rows).most_common():
    print(f"  {n:4}  {m}")
addrs = sorted({p.lower() for r in rows for p in (r["params"] or []) if isinstance(p, str) and len(p) == 42 and p.startswith("0x")})
print("addresses the upstream saw:", *addrs, sep="\n  ")
EOF
  echo "== did Anvil connect anywhere except the gateway?"; python3 lab/connects.py results/anvil.strace ;;

failclosed)
  alive gateway || { echo "run ./lab.sh gateway first"; exit 1; }
  echo "with Tor up:   $(rpc http://127.0.0.1:8546 eth_blockNumber)"
  stopOne tor; sleep 2
  echo "with Tor down: $(rpc http://127.0.0.1:8546 eth_blockNumber)" | tee results/failClosed.txt
  echo "restart Tor with ./lab.sh tor" ;;

stop)
  for p in anvil anvilLogger helios heliosLogger gateway tor; do stopOne $p; done ;;

*) sed -n 2,11p "$0" ;;
esac
