#!/usr/bin/env bash
# watch.sh: run it in a second terminal while you test. It prints every approval step from the audit log, ALERT lines for
# mismatches / held or refused payments, and error lines from the stack log. It runs until you press Ctrl-C (no time limit), prints a
# "still watching" line every 10 minutes, and says so loudly if the stack stops.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
WALLET_TESTING_HOME="$WT" exec node "$KIT_DIR/watch.mjs"
