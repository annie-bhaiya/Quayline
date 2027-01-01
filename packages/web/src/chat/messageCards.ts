import { el } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import type { ChatResponse } from "../lib/proto.ts";

const styles = {
  capabilities: ["layers", "What I can help with"], balance: ["wallet", "Wallet balances"],
  amount: ["dollar", "Choose an amount"], payee: ["people", "Choose a recipient"],
  token: ["layers", "Choose a token"], interval: ["clock", "Set the payment interval"],
  duration: ["clock", "Set the duration"], confirm: ["chat", "Confirm your request"],
  clarify: ["chat", "One more detail"], denied: ["shield", "Request blocked"],
  secret_blocked: ["lock", "Sensitive information detected"], error: ["alert", "Request unsuccessful"],
  answer: ["chat", "Wallet response"], calculation: ["dollar", "Payment calculation"],
  condition: ["sliders", "Payment condition"], cancelled: ["undo", "Payment cancelled"],
  recipient: ["people", "Check the recipient"], "sign-in": ["lock", "Website sign-in"],
  payload: ["eye", "Decoded request"], tx: ["send", "Payment review"], grant: ["clock", "Standing order review"],
  swap: ["swap", "Swap review"], nft: ["gem", "NFT transfer review"], siwe: ["lock", "Sign-in review"],
  expense: ["dollar", "Expense entry"], collectible: ["gem", "NFT ownership"], document: ["scan", "Invoice or QR code"],
  working: ["spark", "Working on your request"],
} as const;

export function questionKind(rule?: string): keyof typeof styles {
  const questions = { SLOT_AMOUNT: "amount", AMOUNT_MISSING: "amount", SLOT_TO: "payee", SLOT_TOKEN: "token",
    SLOT_PERIOD: "interval", SLOT_DURATION: "duration", SLOT_CONFIRM_ACTION: "confirm" } as const;
  return Object.hasOwn(questions, rule ?? "") ? questions[rule as keyof typeof questions] : "clarify";
}

export function messageCard(kind: keyof typeof styles, ...content: (Node | null)[]) {
  const [symbol, title] = styles[kind];
  return el("section", { class: "reply-card", "data-kind": kind, "aria-label": title },
    el("div", { class: "reply-heading" }, el("span", { class: "reply-mark" }, icon(symbol)), el("h3", null, title)),
    ...content);
}

export function balanceCard(data: Extract<NonNullable<ChatResponse["presentation"]>, { kind: "balance" }>, verdict: HTMLElement | null) {
  return messageCard("balance", el("div", { class: "reply-scope" }, data.scope),
    el("dl", { class: "reply-assets" }, ...data.assets.flatMap(a => [el("dt", null, a.symbol), el("dd", null, a.amount)])),
    data.recent.length ? el("details", null, el("summary", null, "Recent payments"),
      el("ul", null, ...data.recent.map(line => el("li", null, line)))) : null, verdict);
}

export function capabilitiesCard(prompt: string, draft: (text: string) => void) {
  const options = [["send", "Send ETH or USDC", "Send "], ["wallet", "Check my balance", "What is my balance?"],
    ["clock", "Set up a standing order", "Set up a standing order "]] as const;
  return messageCard("capabilities", el("p", null, "Prepare ETH or USDC payments to your contacts, check a balance, or set up a recurring payment."),
    el("div", { class: "reply-options" }, ...options.map(([symbol, title, text]) =>
      el("button", { type: "button", onclick: () => draft(text) }, icon(symbol), title, icon("arrow")))),
    el("blockquote", null, el("strong", null, "You said"), el("p", null, prompt)));
}
