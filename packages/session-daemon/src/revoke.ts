// Revoke-anytime: the owner's `disableDelegation(delegation)` call on the DelegationManager (PDF §7 Mode B).
import { type Address, type Hex } from "viem";
import { contracts, type Delegation } from "@metamask/smart-accounts-kit";
import { DELEGATION_MANAGER } from "./config.ts";

/** The owner's smart account must be the msg.sender of DelegationManager.disableDelegation. Returns the inner
 *  call; with a MetaMask smart account the wallet wraps it as an execution from the account (user op / 7702 tx). */
export function buildDisableDelegationCall(delegation: Delegation): { to: Address; data: Hex; value: "0" } {
  return {
    to: DELEGATION_MANAGER,
    data: contracts.DelegationManager.encode.disableDelegation({ delegation }),
    value: "0",
  };
}
