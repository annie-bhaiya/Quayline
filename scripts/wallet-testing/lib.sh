# shellcheck shell=bash
# Shared helpers for the wallet testing kit. Sourced by the other scripts; not run on its own.
#
# Private data (keys, window links, logs, the stack's QUAYLINE_HOME) lives OUTSIDE the repo, in $WALLET_TESTING_HOME
# (default: $HOME/wallet-testing). Nothing here writes into the repo.
set -euo pipefail

KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$KIT_DIR/../.." && pwd)"
WT="${WALLET_TESTING_HOME:-$HOME/wallet-testing}"

# Ports (the same variables the repo's launcher reads). Change them all together if the defaults are busy.
export QUAYLINE_PORT="${QUAYLINE_PORT:-5170}"                    # orchestrator API
export QUAYLINE_FORK_PORT="${QUAYLINE_FORK_PORT:-8545}"          # anvil fork RPC
export QUAYLINE_CHAT_PORT="${QUAYLINE_CHAT_PORT:-5173}"          # chat window
export QUAYLINE_APPROVAL_PORT="${QUAYLINE_APPROVAL_PORT:-5174}"  # approval window
export QUAYLINE_INTAKE_PORT="${QUAYLINE_INTAKE_PORT:-5176}"      # document page

# Which UI the launcher serves: "web" (packages/web, the launcher's default) or "classic" (packages/ui). Same ports either way.
export QUAYLINE_UI="${QUAYLINE_UI:-web}"
case "$QUAYLINE_UI" in web|classic) ;; *) echo "ERROR: QUAYLINE_UI must be web or classic (got: $QUAYLINE_UI)" >&2; exit 1;; esac
# Tor egress (V-043) is off for wallet testing: it is not what we test, and its Tor download can fail. QUAYLINE_EGRESS=1 turns it back on.
export QUAYLINE_EGRESS="${QUAYLINE_EGRESS:-0}"

SEPOLIA_PUBLIC_RPC="${SEPOLIA_RPC_URL:-https://ethereum-sepolia-rpc.publicnode.com}"
USDC_SEPOLIA=0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238   # Circle's test USDC on Sepolia (public contract, same as contracts/chain.json)

# Foundry: use it from PATH, else from its default install folder.
if ! command -v cast >/dev/null 2>&1 && [ -x "$HOME/.foundry/bin/cast" ]; then export PATH="$HOME/.foundry/bin:$PATH"; fi
# The repo's simulator starts anvil from $HOME/.foundry/bin/anvil unless ANVIL_BIN is set: point it at the anvil we found.
if [ -z "${ANVIL_BIN:-}" ] && command -v anvil >/dev/null 2>&1; then export ANVIL_BIN="$(command -v anvil)"; fi

die() { echo "ERROR: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "'$1' not found. $2"; }
ensure_wt() { mkdir -p "$WT/keys"; chmod 700 "$WT" "$WT/keys"; }

# addr A|B -> the test account's address (from new-account.sh)
addr() {
  local f="$WT/keys/test-account-$1.address"
  [ -s "$f" ] || die "no test account $1 yet. Run: $KIT_DIR/new-account.sh"
  tr -d '\n' < "$f"
}

port_busy() { ss -ltn 2>/dev/null | grep -qE "[:.]$1 "; }

# Stop a stack started by this kit (pid file = the launcher's process group).
stop_stack() {
  local mode=$1 f="$WT/stack-$1.pid" p
  [ -s "$f" ] || return 0
  p=$(cat "$f")
  if kill -0 "$p" 2>/dev/null; then
    echo "stopping the $mode stack (pid $p)"
    kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null || true
    for _ in $(seq 1 30); do kill -0 "$p" 2>/dev/null || break; sleep 0.5; done
    if kill -0 "$p" 2>/dev/null; then echo "  still running after 15 s: forcing"; kill -KILL -- "-$p" 2>/dev/null || true; fi
  fi
  rm -f "$f"
}

# Start the repo's launcher in the background, in its own process group. Args after the mode go to dev-stack.ts.
launch_stack() {
  local mode=$1; shift
  local log="$WT/stack-$mode.log"
  for p in "$QUAYLINE_PORT" "$QUAYLINE_FORK_PORT" "$QUAYLINE_CHAT_PORT" "$QUAYLINE_APPROVAL_PORT" "$QUAYLINE_INTAKE_PORT"; do
    port_busy "$p" && die "port $p is already in use (another stack, or another program). Stop it ($KIT_DIR/stop.sh), or pick other ports, e.g.:
  QUAYLINE_PORT=5270 QUAYLINE_FORK_PORT=8645 QUAYLINE_CHAT_PORT=5183 QUAYLINE_APPROVAL_PORT=5184 QUAYLINE_INTAKE_PORT=5186 $0"
  done
  export QUAYLINE_HOME="$WT/quayline-home-$mode"
  # Unix socket paths must stay under ~104 bytes; the longest one the stack creates is this:
  local sock="$QUAYLINE_HOME/run/session-kernel.sock"
  [ "${#sock}" -le 100 ] || die "the folder path is too long for the stack's sockets (${#sock} characters, max 100):
  $sock
Use a shorter private folder, e.g.:  WALLET_TESTING_HOME=/tmp/wt $0"
  mkdir -p "$QUAYLINE_HOME"; chmod 700 "$QUAYLINE_HOME"
  # stdout is a file, not a terminal: the launcher then does NOT print the secret window links (after_start writes them to a 0600 file).
  # cd first, then background ONLY setsid: bash then execs it directly, so $! is the launcher's own session (and process group) id and
  # no waiting subshell keeps this script's stdout open.
  cd "$REPO_ROOT"
  setsid nohup npx tsx scripts/dev-stack.ts "$@" > "$log" 2>&1 < /dev/null &
  echo $! > "$WT/stack-$mode.pid"
  cd - >/dev/null
  echo "started the $mode stack (pid $(cat "$WT/stack-$mode.pid")); log: $log"
}

# Wait for the launcher, write the 0600 links file, add contact "Test B", and record the settings check_tx/watch read.
after_start() {
  local mode=$1 log="$WT/stack-$1.log" H="$WT/quayline-home-$1"
  local i
  # the launcher's last line when it is up: "Ctrl-C stops everything." (older launchers: "Ctrl-C to stop everything.")
  for i in $(seq 1 100); do
    grep -qE "Ctrl-C (stops|to stop)" "$log" 2>/dev/null && break
    if ! kill -0 "$(cat "$WT/stack-$mode.pid" 2>/dev/null || echo 0)" 2>/dev/null; then echo "--- last lines of $log ---"; tail -15 "$log"; die "the stack exited during start"; fi
    sleep 3
  done
  grep -qE "Ctrl-C (stops|to stop)" "$log" || { tail -15 "$log"; die "the stack is not up after 300 s (see $log)"; }
  umask 077
  { echo "# $mode stack window links: secret for THIS run (new at every start). Open them in your test browser profile. Never share them."
    echo "# UI: $QUAYLINE_UI ($( [ "$QUAYLINE_UI" = classic ] && echo "packages/ui" || echo "packages/web" ))   Tor egress: $( [ "$QUAYLINE_EGRESS" = 0 ] && echo off || echo on )"
    echo "approval window : http://127.0.0.1:$QUAYLINE_APPROVAL_PORT/#k=$(tr -d '\n' < "$H/run/approval.token")"
    echo "chat window     : http://127.0.0.1:$QUAYLINE_CHAT_PORT/#k=$(tr -d '\n' < "$H/run/chat.token")"
    echo "document page   : http://127.0.0.1:$QUAYLINE_INTAKE_PORT/#k=$(tr -d '\n' < "$H/run/intake.token")"; } > "$WT/links-$mode.txt"
  chmod 600 "$WT/links-$mode.txt"
  # contact "Test B" (through the chat window's API, as the chat window would)
  local B CT cid
  B=$(addr B); CT=$(tr -d '\n' < "$H/run/chat.token")
  cid=$(curl -s "http://127.0.0.1:$QUAYLINE_PORT/api/contacts" -H "origin: http://127.0.0.1:$QUAYLINE_CHAT_PORT" -H "x-quayline-token: $CT" \
    | node -e 'const b=process.argv[1].toLowerCase(); const c=JSON.parse(require("fs").readFileSync(0,"utf8")).find(x=>x.address.toLowerCase()===b); process.stdout.write(c?c.id:"")' "$B")
  if [ -z "$cid" ]; then
    cid=$(curl -s -X POST "http://127.0.0.1:$QUAYLINE_PORT/api/contacts" -H "content-type: application/json" -H "origin: http://127.0.0.1:$QUAYLINE_CHAT_PORT" -H "x-quayline-token: $CT" \
      -d "{\"label\":\"Test B\",\"address\":\"$B\"}" | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(j.id??"")')
    [ -n "$cid" ] || die "could not add contact Test B"
    echo "contact \"Test B\" added ($cid)"
  else echo "contact \"Test B\" already saved ($cid)"; fi
  unset CT
  local rpc min scan
  # fork: the block the fork started at (check_tx never scans below it; older blocks come from the public RPC: slow and useless)
  if [ "$mode" = fork ]; then rpc="http://127.0.0.1:$QUAYLINE_FORK_PORT"; min=$(cast block-number -r "$rpc" 2>/dev/null || echo 0); scan=300
  else rpc="$SEPOLIA_PUBLIC_RPC"; min=0; scan=40; fi
  { echo "# written by the wallet testing kit at the last stack start; check_tx.sh and watch.sh read it"
    echo "MODE=$mode"; echo "UI=$QUAYLINE_UI"; echo "QUAYLINE_HOME=$H"; echo "RPC=$rpc"; echo "ORCH=http://127.0.0.1:$QUAYLINE_PORT"
    echo "APPROVAL_ORIGIN=http://127.0.0.1:$QUAYLINE_APPROVAL_PORT"; echo "CHAT_ORIGIN=http://127.0.0.1:$QUAYLINE_CHAT_PORT"
    echo "CONTACT_B_ID=$cid"; echo "SCAN_BLOCKS=$scan"; echo "MIN_BLOCK=${min:-0}"; } > "$WT/current.env"
  chmod 600 "$WT/current.env"
  echo
  echo "Ready. Next:"
  echo "  1. In YOUR terminal: cat $WT/links-$mode.txt   and open the approval + chat links in your test browser profile."
  echo "  2. In a second terminal: $KIT_DIR/watch.sh   (shows approvals, mismatches and errors as they happen)"
}

# read one value from current.env
cur() { [ -s "$WT/current.env" ] || die "no stack started yet (no $WT/current.env)"; grep -E "^$1=" "$WT/current.env" | head -1 | cut -d= -f2-; }
