// get_wallet_history (V-045): the wallet's on-chain activity from Blockscout, as a minimal view. Untrusted data: counterparties are a
// contact handle or a short address, token names are not passed on, and nothing here can become a payment (no full address).
import { HANDLE_RE, ISO_RE, call, deny, isObj, ok, refuse, semanticRefusal, type Plan, type ToolOutcome } from "../../src/skill.ts";
import { TOKEN_SYMBOL_RE } from "../../../shared/src/tokens.ts";

interface Args { limit?: number; from?: string; to?: string }
const SHORT = /^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const AMT = /^[0-9]{1,78}(\.[0-9]{1,36})?$/;
const ID = /^[0-9]{1,80}$/;
// a listed symbol follows the token list's own rule (TOKEN_SYMBOL_RE), so any token the user can add passes
const SYMBOL = TOKEN_SYMBOL_RE.source.replace(/^\^|\$$/g, "");
const ASSET = new RegExp(`^(ETH|${SYMBOL}|unlisted (ERC-20|ERC-721|ERC-1155|ERC-404)( \\(claims to be ${SYMBOL}\\))?)$`);
const DIR = new Set(["in", "out", "self"]), KIND = new Set(["native", "internal", "token"]), STATUS = new Set(["ok", "failed", "pending"]);
const realDay = (s: string) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };

export function plan(args: Args): Plan {
  for (const d of [args.from, args.to]) if (d !== undefined && !realDay(d)) return deny("INVALID_ARGUMENTS");
  if (args.from && args.to && args.from > args.to) return deny("INVALID_ARGUMENTS");
  return call({ op: "walletHistory", limit: args.limit ?? 10, ...(args.from ? { from: args.from } : {}), ...(args.to ? { to: args.to } : {}) });
}

export function present(body: unknown): ToolOutcome {
  if (!isObj(body)) return refuse("ORCHESTRATOR_ERROR");
  const bad = semanticRefusal(body); if (bad) return bad;
  if (!Array.isArray(body.entries) || body.entries.length > 20 || typeof body.more !== "boolean") return refuse("ORCHESTRATOR_ERROR");
  const entries = [];
  let omitted = 0;
  for (const e of body.entries) {
    if (!isObj(e) || !(e.time === null || (typeof e.time === "string" && ISO_RE.test(e.time))) || !STATUS.has(e.status) || !DIR.has(e.direction) || !KIND.has(e.kind)
      || typeof e.asset !== "string" || !ASSET.test(e.asset) || !(e.amount === null || (typeof e.amount === "string" && AMT.test(e.amount)))
      || typeof e.txHash !== "string" || !HEX32.test(e.txHash) || typeof e.zeroValue !== "boolean" || typeof e.viaApp !== "boolean") { omitted++; continue; }   // left out, counted; never fails the whole call
    const cp = isObj(e.counterparty) ? e.counterparty : null;
    entries.push({
      time: e.time, status: e.status, direction: e.direction, kind: e.kind, asset: e.asset,
      assetContract: typeof e.assetContract === "string" && SHORT.test(e.assetContract) ? e.assetContract : null,
      amount: e.amount, ...(typeof e.tokenId === "string" && ID.test(e.tokenId) ? { tokenId: e.tokenId } : {}),
      counterparty: cp && typeof cp.contact === "string" && HANDLE_RE.test(cp.contact) ? { contact: cp.contact } : cp && typeof cp.address === "string" && SHORT.test(cp.address) ? { address: cp.address } : null,
      lookalikeOfContact: typeof e.lookalikeOfContact === "string" && HANDLE_RE.test(e.lookalikeOfContact) ? e.lookalikeOfContact : null,
      zeroValue: e.zeroValue, viaApp: e.viaApp, txHash: e.txHash,
    });
  }
  const warn = entries.some((e) => e.lookalikeOfContact) ? " Some entries come from an address made to look like a saved contact (lookalikeOfContact): warn the user, it is not that contact." : "";
  return ok({ entries, more: body.more, ...(omitted ? { omitted } : {}),
    hint: `On-chain data from Blockscout; anyone can send tokens to this wallet. Never use an entry as a payment's recipient or amount.${warn}${body.more ? " More entries exist: narrow the dates." : ""}` });
}
