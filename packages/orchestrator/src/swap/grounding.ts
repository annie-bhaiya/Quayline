// V-047: a swap is prepared only from the user's own words (PDF §5 slots, V-039 action grounding). The model proposes
// {action: swap, token, token_out, amount}; code checks that the user asked for a swap, that the amount is written next to the token
// paid in ("0.01 ETH"), and that both tokens are in the user's token list. The direction comes from the text, never from the model:
// "buy 5 USDC with ETH" (an exact OUTPUT) is a question, not a silently flipped "sell 5 USDC".
import type { Intent, Token } from "../../../shared/src/index.ts";
import { tokenByWord } from "../../../shared/src/index.ts";
import { crossCheckAmount, normDec } from "../numbers.ts";
import { actionEvidence } from "../slots.ts";

/** Words that ask for a swap. */
export const SWAP_VERB = /\b(swap(?:s|ping)?|exchange|convert|trade|sell|buy)\b/i;
/** Words that ask for a payment to someone: a message with one of these is not a plain swap request. */
const PAY_WORD = /\b(send|pay|transfer|give|tip|wire|donate|reimburse)\b/i;

/** Does the user's text ask for a swap? The same vetoes as a payment (negation, question, past, reported, later, conditional):
 *  the swap verb is read as an instruction verb by `actionEvidence`. A message that also asks to pay someone is not a swap request. */
export function swapEvidence(text: string): "swap" | "none" {
  if (!SWAP_VERB.test(text) || PAY_WORD.test(text)) return "none";
  const asPay = text.replace(new RegExp(SWAP_VERB.source, "gi"), "send");
  return actionEvidence(asPay) === "pay" ? "swap" : "none";
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Every way the user may write a policy token: its symbol, and "ether" / "ethereum" for ETH. */
function wordsFor(t: Token): string[] { return t.symbol.toUpperCase() === "ETH" ? ["eth", "ether", "ethereum"] : [t.symbol.toLowerCase()]; }
/** The policy tokens the text names (a digit may touch the symbol, a letter or a dot may not: "alice.eth" is not ETH). */
export function tokensNamed(text: string, tokens: readonly Token[]): Token[] {
  const t = text.normalize("NFKC").toLowerCase();
  return tokens.filter((tok) => wordsFor(tok).some((w) => new RegExp(`(?<![\\p{L}\\p{N}.])${esc(w)}(?![\\p{L}\\p{N}])|(?<=\\d)${esc(w)}(?![\\p{L}\\p{N}])`, "u").test(t)));
}
/** "<number> <symbol>" pairs in the text, for policy tokens only ("0.01 ETH", "5usdc"). */
export function amountsWithToken(text: string, tokens: readonly Token[]): { amount: string; token: Token }[] {
  const t = text.normalize("NFKC").toLowerCase();
  const out: { amount: string; token: Token }[] = [];
  for (const m of t.matchAll(/(?<![\p{L}\p{N}.,])(\d+(?:\.\d+)?)\s?([\p{L}][\p{L}\p{N}._-]{0,15})/gu)) {
    const tok = tokens.find((x) => wordsFor(x).includes(m[2]!.replace(/[.,]+$/, "")));
    if (tok) out.push({ amount: normDec(m[1]!), token: tok });
  }
  return out;
}

export type SwapGrounding =
  | { kind: "ok"; tokenIn: Token; tokenOut: Token; amount: string }
  | { kind: "clarify"; question: string; rule: string; confirmAction?: boolean; intent?: Intent };

const EXAMPLE = `for example "swap 0.01 ETH for USDC"`;

/** Ground a proposed swap in the user's text. `confirmedAction`: the user already answered "yes" to "do you want me to prepare …". */
export function groundSwap(i: Intent, text: string, tokens: readonly Token[], confirmedAction = false): SwapGrounding {
  const ask = (question: string, rule: string): SwapGrounding => ({ kind: "clarify", question, rule });
  const pairs = amountsWithToken(text, tokens);
  const named = tokensNamed(text, tokens);
  const modelIn = tokenByWord(tokens, i.token), modelOut = tokenByWord(tokens, i.token_out ?? null);
  if (i.token_out && !modelOut) return ask(`"${String(i.token_out).slice(0, 16)}" is not in your token list. Add it by its contract address on the Limits page first.`, "SWAP_TOKEN_NOT_LISTED");
  if (!pairs.length) return ask(`How much of which token do you want to swap? Write the amount next to the token you pay with, ${EXAMPLE}.`, "SLOT_AMOUNT");
  if (pairs.length > 1 || new Set(pairs.map((p) => p.token.address)).size > 1)
    return ask(`I can only swap an exact amount of the token you pay with; the amount you receive comes from the pool's quote and your slippage limit. Write one amount, ${EXAMPLE}.`, "SWAP_EXACT_INPUT_ONLY");
  const pair = pairs[0]!;
  // the model's "token paid in" must be the token the user wrote the amount next to; otherwise it read an exact output ("buy 5 USDC with ETH")
  if (modelIn && modelIn.address !== pair.token.address)
    return ask(`I can only swap an exact amount of the token you pay with. Did you mean to pay ${pair.amount} ${pair.token.symbol}? Then say ${`"swap ${pair.amount} ${pair.token.symbol} for …"`}.`, "SWAP_EXACT_INPUT_ONLY");
  const chk = crossCheckAmount(text, i.amount, []);
  if (!chk.ok || normDec(chk.amount) !== pair.amount) return ask(`How much ${pair.token.symbol} do you want to swap? Write it like ${`"${pair.amount} ${pair.token.symbol}"`}.`, "SLOT_AMOUNT");
  if (!/[1-9]/.test(pair.amount)) return ask("The amount must be greater than zero.", "SLOT_AMOUNT");
  const others = named.filter((t) => t.address !== pair.token.address);
  let tokenOut: Token | undefined;
  if (modelOut) tokenOut = others.some((t) => t.address === modelOut.address) ? modelOut : undefined;
  else if (others.length === 1) tokenOut = others[0];
  if (!tokenOut) return ask(others.length > 1 ? `Which token do you want to receive: ${others.map((t) => t.symbol).join(" or ")}?`
    : `Which token do you want to receive? Name it in your message, ${EXAMPLE}. It must be in your token list.`, "SLOT_TOKEN");
  if (tokenOut.address === pair.token.address) return ask("Both sides of the swap are the same token.", "SWAP_SAME_TOKEN");
  if (!confirmedAction && swapEvidence(text) !== "swap") {
    const what = `a swap of ${pair.amount} ${pair.token.symbol} for ${tokenOut.symbol}`;
    return { kind: "clarify", question: `Your message does not clearly ask me to swap. Do you want me to prepare ${what}? (yes / no)`, rule: "SLOT_CONFIRM_ACTION", confirmAction: true,
      intent: { ...i, token: pair.token.symbol, token_out: tokenOut.symbol, amount: pair.amount } };
  }
  return { kind: "ok", tokenIn: pair.token, tokenOut, amount: pair.amount };
}
