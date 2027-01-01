// Generates kernel/tests/data/redeem_vector.json with the real MetaMask encoders (viem + smart-accounts-kit).
// Run from the repo root: node kernel/tools/gen_redeem_vector.mjs
import { writeFileSync } from "node:fs";
import { encodeFunctionData, encodePacked, toFunctionSelector } from "viem";
import { DelegationManager } from "@metamask/delegation-abis";
import { ExecutionMode } from "@metamask/smart-accounts-kit";
import { encodeExecutionCalldatas } from "@metamask/smart-accounts-kit/utils";

const USDC = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
const ALICE = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const MALLORY = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const transferData = (to, amt) => "0xa9059cbb" + to.slice(2).padStart(64, "0") + amt.toString(16).padStart(64, "0");
const ctx = "0x" + "11".repeat(100); // opaque permission-context bytes (kernel does not interpret them)
const enc = (execs, mode = ExecutionMode.SingleDefault) =>
  encodeFunctionData({ abi: DelegationManager, functionName: "redeemDelegations", args: [[ctx], [mode], encodeExecutionCalldatas([execs])] });
const ex = (target, value, callData) => [{ target, value, callData }];
const out = {
  selectorRedeem: toFunctionSelector("redeemDelegations(bytes[],bytes32[],bytes[])"),
  good: enc(ex(USDC, 0n, transferData(ALICE, 5000000n))),
  wrongRecipient: enc(ex(USDC, 0n, transferData(MALLORY, 5000000n))),
  wrongAmount: enc(ex(USDC, 0n, transferData(ALICE, 5000001n))),
  wrongTarget: enc(ex(MALLORY, 0n, transferData(ALICE, 5000000n))),
  nonZeroValue: enc(ex(USDC, 1n, transferData(ALICE, 5000000n))),
  approveInstead: enc(ex(USDC, 0n, "0x095ea7b3" + MALLORY.slice(2).padStart(64, "0") + "f".repeat(64))),
  batchMode: enc([...ex(USDC, 0n, transferData(ALICE, 5000000n)), ...ex(USDC, 0n, transferData(ALICE, 5000000n))], ExecutionMode.BatchDefault),
  tryMode: enc(ex(USDC, 0n, transferData(ALICE, 5000000n)), ExecutionMode.SingleTry),
  packedExecution: encodePacked(["address", "uint256", "bytes"], [USDC, 0n, transferData(ALICE, 5000000n)]),
  // native ETH (V-022): a plain value transfer to the payee, no calldata
  ethGood: enc(ex(ALICE, 50000000000000000n, "0x")),
  ethWrongRecipient: enc(ex(MALLORY, 50000000000000000n, "0x")),
  ethWrongAmount: enc(ex(ALICE, 50000000000000001n, "0x")),
  ethWithCalldata: enc(ex(ALICE, 50000000000000000n, "0xdeadbeef")),
  ethViaToken: enc(ex(USDC, 50000000000000000n, "0x")),
};
writeFileSync(new URL("../tests/data/redeem_vector.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
console.log(Object.keys(out).join(", "));
