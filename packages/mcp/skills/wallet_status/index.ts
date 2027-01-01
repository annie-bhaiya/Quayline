// wallet_status: account (shortened), chain, and whether the kernel + simulator are up.
import { call, isObj, ok, refuse, type Plan, type ToolOutcome } from "../../src/skill.ts";

const NETWORKS: Record<number, string> = { 11155111: "sepolia" };

export function plan(): Plan { return call({ op: "status" }); }

export function present(body: unknown): ToolOutcome {
  if (!isObj(body) || typeof body.account !== "string" || !/^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/.test(body.account) || !Number.isInteger(body.chainId)
    || typeof body.kernel !== "boolean" || typeof body.simulator !== "boolean") return refuse("ORCHESTRATOR_ERROR");
  return ok({
    account: body.account, chainId: body.chainId, network: NETWORKS[body.chainId] ?? "unknown",
    signer: "the user's own wallet (MetaMask), only from the separate approval window",
    ready: body.kernel && body.simulator, kernel: body.kernel, simulator: body.simulator,
  });
}
