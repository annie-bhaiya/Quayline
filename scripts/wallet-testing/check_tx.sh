#!/usr/bin/env bash
# check_tx.sh <approvalId | txHash> [txHash]: what our system prepared vs what the wallet mined (nonce, gas), the account's nonce,
# the audit lines and the verdict. Reads the stack recorded in $HOME/wallet-testing/current.env (the last one started).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
WALLET_TESTING_HOME="$WT" exec node "$KIT_DIR/check_tx.mjs" "$@"
