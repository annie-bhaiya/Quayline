#!/usr/bin/env bash
# start-fork.sh [--no-model]
# Start the whole stack on a LOCAL anvil fork of Sepolia (chain id 11155111, RPC http://127.0.0.1:$QUAYLINE_FORK_PORT).
# The launcher gives YOUR test account A 5 ETH + 1000 USDC on the fork (fork only, not real money, not real Sepolia) and makes it
# the policy owner; this script then adds B as contact "Test B". --no-model: no local Qwen (the chat window cannot plan payments then;
# self-test.sh and the agent path still work).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need anvil "Install Foundry: https://getfoundry.sh"; need node "Install Node.js 22+"; need curl "sudo apt install curl"; need ss "sudo apt install iproute2"
ARGS=(--ui)
if [ "${1:-}" = --no-model ]; then ARGS+=(--no-model)
else curl -sf -m 3 "${QUAYLINE_LLAMA_URL:-http://127.0.0.1:8080}/health" >/dev/null || die "the local model (llama-server) is not answering on ${QUAYLINE_LLAMA_URL:-http://127.0.0.1:8080}. Start it as the main README says, or run: $0 --no-model"; fi
[ -x "$REPO_ROOT/kernel/build/policy-kernel" ] || die "kernel not built. In $REPO_ROOT run: make build"
ensure_wt
export QUAYLINE_USER_ADDRESS="$(addr A)"
stop_stack fork; stop_stack live
launch_stack fork "${ARGS[@]}"
after_start fork
echo "  3. Wallet network: add a CUSTOM network: name 'Sepolia fork (local)', RPC http://127.0.0.1:$QUAYLINE_FORK_PORT, chain id 11155111, symbol ETH."
echo "  After every restart of the fork: clear your wallet's activity / nonce data (the fork starts fresh)."
