#!/usr/bin/env bash
# start-live.sh [--force]
# Start the stack on REAL Sepolia (the repo's --live mode). Your wallet broadcasts real TESTNET transactions from test account A.
# Nothing is funded here: get Sepolia ETH (gas) and test USDC from faucets first (README). Mode B is off in live mode.
# Refuses if A has no Sepolia ETH, unless --force.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need cast "Install Foundry: https://getfoundry.sh"; need node "Install Node.js 22+"; need curl "sudo apt install curl"; need ss "sudo apt install iproute2"
[ -x "$REPO_ROOT/kernel/build/policy-kernel" ] || die "kernel not built. In $REPO_ROOT run: make build"
ensure_wt
A=$(addr A)
ETH=$(cast balance "$A" --ether -r "$SEPOLIA_PUBLIC_RPC" 2>/dev/null || echo "?")
USDC=$(cast call "$USDC_SEPOLIA" 'balanceOf(address)(uint256)' "$A" -r "$SEPOLIA_PUBLIC_RPC" 2>/dev/null | awk '{printf "%.2f", $1/1e6}' || echo "?")
echo "test account A on real Sepolia: $ETH ETH, $USDC USDC"
if [ "${1:-}" != --force ]; then
  case "$ETH" in "?") die "could not read A's balance from $SEPOLIA_PUBLIC_RPC (network?). Use --force to start anyway.";; esac
  node -e 'process.exit(Number(process.argv[1]) > 0 ? 0 : 1)' "$ETH" || die "A has no Sepolia ETH for gas. Use the faucets in the README first (or --force)."
fi
ARGS=(--ui --live)
curl -sf -m 3 "${QUAYLINE_LLAMA_URL:-http://127.0.0.1:8080}/health" >/dev/null || { echo "local model not answering: starting without it (--no-model)"; ARGS+=(--no-model); }
export QUAYLINE_USER_ADDRESS="$A"
stop_stack fork; stop_stack live
launch_stack live "${ARGS[@]}"
after_start live
echo "  3. Wallet network: the wallet's BUILT-IN Sepolia (turn on test networks). Do not add a custom RPC."
