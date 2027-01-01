#!/usr/bin/env bash
# self-test.sh: check the kit works on YOUR machine, without any wallet. FORK ONLY (refuses on real Sepolia).
#   1. asks the stack for a 1 USDC payment to "Test B" through the local agent API (an approval appears in the approval window)
#   2. sends the same transfer from A on the fork by impersonating A (an anvil test feature: no key is used)
#   3. runs check_tx.sh by approval id and by tx hash (expected: nonce same, gas different: cast picks its own gas)
#   4. rejects the test approval, so it does not stay in your approval window
# Side effects (fork only): A's fork nonce goes up by 1 and Test B gets 1 USDC. Run it BEFORE connecting a wallet, or clear the wallet's
# activity data afterwards.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need cast "Install Foundry: https://getfoundry.sh"
[ "$(cur MODE)" = fork ] || die "self-test.sh runs on the fork stack only (start-fork.sh)"
ORCH=$(cur ORCH); RPC=$(cur RPC); H=$(cur QUAYLINE_HOME); CID=$(cur CONTACT_B_ID); AO=$(cur APPROVAL_ORIGIN)
A=$(addr A); B=$(addr B)

echo "1. payment request through the agent API (1 USDC to Test B)"
ID=$(curl -s -X POST "$ORCH/api/agent/intent" -H 'content-type: application/json' \
  -d "{\"skill\":\"propose_transfer\",\"intent\":{\"action\":\"transfer\",\"to\":\"$CID\",\"amount\":\"1\",\"token\":\"USDC\",\"memo\":null,\"question\":null,\"period_days\":null,\"duration_days\":null}}" \
  | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8")); const id=j.approval?.approvalId??j.approvalId; if(!id){console.error("no approval: "+JSON.stringify(j).slice(0,300)); process.exit(1)} process.stdout.write(id)')
echo "   approval $ID"

echo "2. the same transfer from A on the fork (impersonated, no key)"
cast rpc anvil_impersonateAccount "$A" -r "$RPC" >/dev/null
TX=$(cast send "$USDC_SEPOLIA" "transfer(address,uint256)" "$B" 1000000 --from "$A" --unlocked -r "$RPC" --json \
  | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).transactionHash)')
cast rpc anvil_stopImpersonatingAccount "$A" -r "$RPC" >/dev/null
echo "   tx $TX"

echo "3a. check_tx.sh by approval id"; "$KIT_DIR/check_tx.sh" "$ID"
echo; echo "3b. check_tx.sh by tx hash"; "$KIT_DIR/check_tx.sh" "$TX" | tail -3

echo; echo "4. rejecting the test approval"
curl -s -X POST "$ORCH/api/approvals/$ID/reject" -H 'content-type: application/json' -H "origin: $AO" -H "x-quayline-token: $(tr -d '\n' < "$H/run/approval.token")" -d '{}' >/dev/null
"$KIT_DIR/check_tx.sh" "$ID" "$TX" | grep -E "VERDICT|results row"
echo
echo "PASS if: 3a shows NONCE 'same', 3b finds the same approval, and step 4 shows VERDICT USER_REJECTED."
