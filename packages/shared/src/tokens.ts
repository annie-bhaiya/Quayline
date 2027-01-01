// V-047: the user's token list. Pure rules shared by the vault (policy validation), the orchestrator (adding a token, grounding the
// symbols the user types) and the UI. A token's `symbol` in the policy is the NAME THE USER USES for it: the on-chain symbol when it
// is clean and free, otherwise a label the user typed. On-chain symbols are untrusted data (anyone can deploy a token called "USDC").
import type { Token } from "./types.ts";

/** A symbol or label in the token list: 1-16 characters, letters / digits / . _ -, starting with a letter or digit. */
export const TOKEN_SYMBOL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/;
/** Words that already mean a token in what the user types ("ether" = ETH, "dollars" -> the USDC question). A new token may not be called that. */
export const RESERVED_TOKEN_WORDS = ["ether", "ethereum", "eth", "usd", "dollar", "dollars", "buck", "bucks"];
export const MAX_TOKENS = 20;
/** Raw on-chain strings longer than this are not even looked at. */
export const ONCHAIN_SYMBOL_MAX = 64;

/** Clean an on-chain `symbol()` for display: NFKC, control / bidi / zero-width characters removed, trimmed, at most 32 chars.
 *  Returns "" when nothing printable is left. Never used as an instruction, never trusted as a name. */
export function cleanOnchainSymbol(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > ONCHAIN_SYMBOL_MAX * 4) return "";
  return raw.normalize("NFKC").replace(/[\u0000-\u001f\u007f-\u009f­͏؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿]/g, "").trim().slice(0, 32);
}

/** The symbol another token already uses (case-insensitive), or a reserved word: why `sym` cannot be used. null = free. */
export function symbolTaken(sym: string, tokens: readonly Pick<Token, "symbol" | "address">[], exceptAddress?: string): string | null {
  const s = sym.toLowerCase();
  if (RESERVED_TOKEN_WORDS.includes(s) && !tokens.some((t) => t.symbol.toLowerCase() === s && t.address.toLowerCase() === exceptAddress?.toLowerCase()))
    return s === "eth" ? "ETH is the network's own coin" : `"${sym}" already means a token in what you type`;
  const hit = tokens.find((t) => t.symbol.toLowerCase() === s && t.address.toLowerCase() !== exceptAddress?.toLowerCase());
  return hit ? `${hit.symbol} is already in your token list (${hit.address})` : null;
}

/** Every policy token list must have distinct, well-formed symbols (case-insensitive) and distinct addresses. Returns an error or null. */
export function tokenListError(tokens: readonly Token[]): string | null {
  if (tokens.length > MAX_TOKENS) return `at most ${MAX_TOKENS} tokens`;
  const syms = new Set<string>(), addrs = new Set<string>();
  for (const t of tokens) {
    if (!TOKEN_SYMBOL_RE.test(t.symbol)) return `bad token symbol "${t.symbol.slice(0, 20)}" (1-16 letters, digits, . _ -)`;
    const s = t.symbol.toLowerCase(), a = t.address.toLowerCase();
    if (syms.has(s)) return `two tokens are called ${t.symbol}`;
    if (addrs.has(a)) return `token ${t.address} is listed twice`;
    const isEth = /^0x0{40}$/.test(a);
    if (s === "eth" && !isEth) return "only the network's own coin may be called ETH";
    if (RESERVED_TOKEN_WORDS.includes(s) && s !== "eth") return `"${t.symbol}" cannot be a token name`;
    if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 36) return `bad decimals for ${t.symbol}`;
    syms.add(s); addrs.add(a);
  }
  return null;
}

/** The policy token the user means by `word` (case-insensitive; "ether" / "ethereum" = ETH). */
export function tokenByWord(tokens: readonly Token[], word: string | null | undefined): Token | undefined {
  if (!word) return undefined;
  const w = word.toLowerCase();
  const sym = w === "ether" || w === "ethereum" ? "eth" : w;
  return tokens.find((t) => t.symbol.toLowerCase() === sym);
}
