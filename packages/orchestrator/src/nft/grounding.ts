// V-046 step 3 for NFTs: the collection, the token id and (for a send) the recipient must come from the USER's own words, and the
// action must be asked for. The model only proposes; code checks each value against the text, assigns the roles of the typed
// addresses itself (which one is the collection, which one the recipient) and asks when it cannot tell. The recipient goes through
// the transfer's own recipient grounding (evaluateSlots, recipient part only), so the V-039 rules are the same: every named contact
// is a candidate, a typed address is never swapped for a contact the user did not name, more than one candidate = a question.
import type { Intent } from "../../../shared/src/index.ts";
import { actionEvidence, nullIrrelevant, type SlotContext, type SlotResult } from "../slots.ts";
import { ADDR_STANDALONE, shortAddr, validAddressLiteral } from "../util.ts";
import { canonicalTokenId } from "./verify.ts";

type SlotState = Parameters<typeof import("../slots.ts").evaluateSlots>[1];
type Evaluate = typeof import("../slots.ts").evaluateSlots;

/** Words that ask to show an NFT in the wallet. */
const IMPORT_VERB = /\b(import|add|show|display|watch|track|put|see|list)\b/;
const IMPORT_OBJECT = /\b(nfts?|collectibles?|tokens?|metamask|wallet)\b/;

export type Role = "collection" | "recipient" | "unknown";

/** Role of each address the user typed, from the words right around it (code, not the model). */
export function addressRoles(text: string): { address: string; role: Role }[] {
  const out: { address: string; role: Role }[] = [];
  for (const m of text.matchAll(ADDR_STANDALONE)) {
    if (!validAddressLiteral(m[0])) continue;
    const at = m.index ?? 0;
    const before = text.slice(Math.max(0, at - 40), at).toLowerCase();
    const after = text.slice(at + m[0].length, at + m[0].length + 24).toLowerCase();
    const rec = /\b(?:to|recipient|for|receiver|wallet of)\s*:?\s*$/.test(before);
    const col = /\b(?:collection|contract|nfts?|token|from|of)\s*:?\s*$/.test(before) || /^\s*(?:#|no\.?\s*\d|(?:token\s*)?id\b|token\s*#?\s*\d|\/\s*\d)/.test(after);
    const a = m[0].toLowerCase();
    if (!out.some((x) => x.address === a)) out.push({ address: a, role: rec && !col ? "recipient" : col && !rec ? "collection" : "unknown" });
  }
  return out;
}

/** Whole numbers in the text that could be the token id (addresses removed first). `strong` = written as a token id ("#42",
 *  "token 42", "id 42", "no. 42", "number 42"). */
export function tokenIdCandidates(text: string): { strong: string[]; weak: string[] } {
  const t = text.replace(ADDR_STANDALONE, " ").replace(/0x[0-9a-fA-F]+/g, " ");
  const strong = new Set<string>(), weak = new Set<string>();
  for (const m of t.matchAll(/(#\s?|\b(?:token\s*(?:id)?|id|no\.?|number|nr\.?)\s*[:#]?\s*)?(?<![\w.,])(\d{1,78})(?![\w.,]\d|[\w])/gi)) {
    const id = canonicalTokenId(m[2]!.replace(/^0+(?=\d)/, ""));
    if (id === null) continue;
    (m[1] ? strong : weak).add(id);
  }
  return { strong: [...strong], weak: [...weak].filter((x) => !strong.has(x)) };
}

const describe = (i: Intent, ctx: SlotContext, collection: string, tokenId: string): string => {
  const c = i.to?.startsWith("contact:") ? ctx.contacts.find((x) => x.id === i.to) : undefined;
  const who = c ? `${c.name} (${shortAddr(c.address)})` : i.to && /^0x[0-9a-fA-F]{40}$/.test(i.to) ? shortAddr(i.to) : "?";
  return i.action === "nft_import" ? `a check that you own NFT #${tokenId} of collection ${shortAddr(collection)}, with a button to add it to MetaMask`
    : `a transfer of NFT #${tokenId} of collection ${shortAddr(collection)} to ${who}`;
};

/** evaluateSlots for nft_transfer / nft_import. `evaluate` is slots.ts evaluateSlots (passed in, so this file does not import it at
 *  load time); it is called with `recipientOnly` for the recipient part. */
export function evaluateNftSlots(modelIntent: Intent, state: SlotState, ctx: SlotContext, evaluate: Evaluate): SlotResult {
  let i = nullIrrelevant(modelIntent);
  const text = state.userTexts.join("\n");
  const ask = (question: string, asked: "to" | "free" | "confirm_action" = "free"): SlotResult => ({ kind: "clarify", question, asked, intent: i });
  const send = i.action === "nft_transfer";
  const restate = send ? `Please say it again in one message, for example "send NFT 0x… #42 to Alice".` : `Please say it again in one message, for example "import my NFT 0x… #42".`;

  // ---- collection: one of the addresses the user typed; its role is decided here from the words around it
  const roles = addressRoles(text);
  const typed = roles.map((r) => r.address);
  const model = typeof i.collection === "string" ? i.collection.toLowerCase() : null;
  const cols = roles.filter((r) => r.role === "collection").map((r) => r.address);
  let collection: string | null = null;
  if (model && typed.includes(model)) {
    if (roles.find((r) => r.address === model)!.role === "recipient") return ask(`I read ${shortAddr(model)} as the recipient, not the collection. Which address is the NFT's collection contract? ${restate}`);
    if (cols.length === 1 && cols[0] !== model) return ask(`I am not sure which address is the collection: ${shortAddr(cols[0]!)} or ${shortAddr(model)}? ${restate}`);
    collection = model;
  } else if (cols.length === 1) collection = cols[0]!;
  else if (!send && typed.length === 1) collection = typed[0]!;      // "import 0x… 42": the only address can only be the collection
  if (!collection) return ask(typed.length ? `Which address is the NFT's collection contract? ${restate}` : `Which NFT? Give the collection's contract address (0x…) and the token id. ${restate}`);

  // ---- token id: a number the user wrote
  const { strong, weak } = tokenIdCandidates(text);
  const mid = canonicalTokenId(typeof i.token_id === "string" ? i.token_id : "");
  let tokenId: string | null = null;
  if (strong.length) {
    if (mid && strong.includes(mid)) tokenId = strong.length === 1 ? mid : null;
    else if (strong.length === 1) tokenId = mid && mid !== strong[0] ? null : strong[0]!;
    if (!tokenId) return ask(strong.length > 1 ? `I see more than one token id (${strong.map((x) => "#" + x).join(", ")}). Which one? ${restate}` : `You wrote #${strong[0]} but I understood #${mid}. Which token id? ${restate}`);
  } else if (mid && weak.includes(mid)) tokenId = weak.length === 1 ? mid : null;
  else if (!mid && weak.length === 1) tokenId = weak[0]!;
  if (!tokenId) return ask(`Which token id (the NFT's number, e.g. #42)? ${restate}`);
  i = { ...i, collection, token_id: tokenId };

  // ---- recipient (send only): the transfer's own recipient grounding, on the text without the collection address
  if (send) {
    const strip = (s: string) => s.replace(ADDR_STANDALONE, (a) => (a.toLowerCase() === collection ? " the collection " : a));
    const modelTo = i.to && i.to.toLowerCase() === collection ? null : i.to;
    const r = evaluate({ ...i, action: "transfer", to: modelTo, amount: null, token: null }, { ...state, userTexts: state.userTexts.map(strip) }, { ...ctx, recipientOnly: true });
    if (r.kind === "clarify") return { ...r, intent: { ...i, to: r.intent.to } };
    i = { ...i, to: r.intent.to };
    if (!i.to || i.to.toLowerCase() === collection) return ask("Who should receive the NFT? Name a saved contact or paste the full address.", "to");
  }

  // ---- action (V-039): asked for in the user's own words, else a yes/no question that states exactly what would be prepared
  if (ctx.intentGrounding !== false && !state.confirmedAction) {
    const lowerText = text.normalize("NFKC").toLowerCase();
    const asked = send ? actionEvidence(text, ctx.intentGrounding === "strict") === "pay"
      : IMPORT_VERB.test(lowerText) && IMPORT_OBJECT.test(lowerText) && actionEvidence(text) !== "recurring" && !/\b(?:don'?t|do not|never|not)\s+(?:\w+\s+)?(?:import|add|show)\b/.test(lowerText);
    if (!asked) return ask(`Your message does not clearly ask me to ${send ? "move an NFT" : "add an NFT to your wallet"}. Do you want me to prepare ${describe(i, ctx, collection, tokenId)}? (yes / no)`, "confirm_action");
  }
  return { kind: "ok", intent: nullIrrelevant(i), notes: [], amountFromDoc: false };
}
