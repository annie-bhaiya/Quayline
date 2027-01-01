// propose_document_payment (V-018): ONE call with the document handle and, only when the document lacks them, an amount and a token.
// The recipient is never an argument: the orchestrator reads it from its own copy of the document's fields, tags its provenance
// (agent.ts documentRecipient: saved-contact address -> ADDRESS_BOOK, printed payee name of a saved contact with another address ->
// RECIPIENT_MISMATCH, else UNTRUSTED) and runs the unchanged transfer path. The result is exactly propose_transfer's.
import { UNSAFE_CHARS, call, deny, presentProposal, type Plan, type SkillContext, type ToolOutcome } from "../../src/skill.ts";

export interface Args { document: string; amount?: string; token?: "ETH" | "USDC"; memo?: string }

export function plan(args: Args): Plan {
  if (args.amount !== undefined && !/[1-9]/.test(args.amount)) return deny("INVALID_AMOUNT");
  const memo = args.memo?.trim() ? args.memo.trim() : undefined;
  if (memo !== undefined && UNSAFE_CHARS.test(memo)) return deny("INVALID_MEMO");
  return call({ op: "submitDocument", document: args.document, ...(args.amount !== undefined ? { amount: args.amount } : {}), ...(args.token !== undefined ? { token: args.token } : {}), ...(memo !== undefined ? { memo } : {}) });
}

export function present(body: unknown, _args: Args, ctx: SkillContext): ToolOutcome { return presentProposal(body, ctx); }
