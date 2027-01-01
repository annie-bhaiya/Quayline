#!/usr/bin/env bash
# stop.sh: stop the stack this kit started (fork or live) and any watch.sh of this kit. The local model (llama-server) is yours: not stopped.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
stop_stack fork; stop_stack live
pkill -f "$KIT_DIR/watch.mjs" 2>/dev/null && echo "watcher stopped" || true
sleep 1
busy=0; for p in "$QUAYLINE_PORT" "$QUAYLINE_FORK_PORT" "$QUAYLINE_CHAT_PORT" "$QUAYLINE_APPROVAL_PORT" "$QUAYLINE_INTAKE_PORT"; do port_busy "$p" && { echo "note: port $p is still in use (another program, or a stack not started by this kit)"; busy=1; }; done
[ $busy = 0 ] && echo "stopped; ports free"
echo "Your keys and notes stay in $WT (delete that folder yourself when you are done with the test accounts)."
