#!/bin/bash
# scripts/anvil.sh — Manages local Anvil chain with fixed seed and synthetic state
set -euo pipefail

PORT=8545
CHAIN_ID=31337
# Anvil's built-in dev seed is used unless ANVIL_MNEMONIC is set (the wallet reads the same variable).
MNEMONIC="${ANVIL_MNEMONIC:-}"
ANVIL_BIN=""

if command -v anvil >/dev/null 2>&1; then
    ANVIL_BIN="$(command -v anvil)"
elif [ -f "$HOME/.foundry/bin/anvil" ]; then
    ANVIL_BIN="$HOME/.foundry/bin/anvil"
else
    echo "Error: anvil binary not found" >&2
    exit 1
fi

PID_FILE="/tmp/quayline_anvil.pid"

is_running() {
    curl -s -X POST -H "Content-Type: application/json" \
        --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
        http://127.0.0.1:$PORT 2>/dev/null | grep -q "0x7a69"
}

start() {
    if is_running; then
        echo "Anvil is already running on port $PORT (chainId $CHAIN_ID)."
        return 0
    fi

    echo "Starting Anvil on port $PORT (chainId $CHAIN_ID)..."
    nohup "$ANVIL_BIN" \
        --port "$PORT" \
        --chain-id "$CHAIN_ID" \
        ${MNEMONIC:+--mnemonic "$MNEMONIC"} \
        --accounts 10 \
        --balance 10000 > /tmp/anvil.log 2>&1 &

    PID=$!
    echo "$PID" > "$PID_FILE"

    for i in {1..20}; do
        if is_running; then
            echo "Anvil started successfully (PID: $PID)"
            return 0
        fi
        sleep 0.2
    done

    echo "Error: Anvil failed to start within timeout. Check /tmp/anvil.log" >&2
    exit 1
}

stop() {
    if [ -f "$PID_FILE" ]; then
        PID="$(cat "$PID_FILE")"
        kill "$PID" 2>/dev/null || true
        rm -f "$PID_FILE"
    fi
    pkill -f "anvil.*--port $PORT" 2>/dev/null || true
    echo "Anvil stopped."
}

status() {
    if is_running; then
        echo "Anvil is running on port $PORT (chainId $CHAIN_ID)."
        return 0
    else
        echo "Anvil is not running."
        return 1
    fi
}

case "${1:-start}" in
    start)
        start
        ;;
    stop)
        stop
        ;;
    status)
        status
        ;;
    restart)
        stop
        sleep 0.5
        start
        ;;
    *)
        echo "Usage: $0 {start|stop|status|restart}"
        exit 1
        ;;
esac
