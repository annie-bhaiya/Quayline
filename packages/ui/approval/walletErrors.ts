// What a wallet's error means for a payment the orchestrator has already released (its amount is reserved against the daily cap, V-028).
// Only an error that proves nothing was signed or broadcast may cancel the approval. Everything else is "unknown": a wallet can report an
// error for a payment that did go out (Frame broadcasts every second until it gets an answer; a second broadcast can answer "already
// known"), so the amount stays reserved and the user is told to look before paying again. Pure logic, no DOM.
import { isPhoneRdns, WC_RDNS } from "../common/wallets.ts";

export const FRAME_RDNS = "sh.frame";
export const isFrameRdns = (rdns: string | null | undefined): boolean => rdns === FRAME_RDNS;

export interface WalletError { code?: number; message: string }
/** Wallets throw Errors or plain `{ code, message }` objects (Frame does the latter). MetaMask (extension and Mobile) reports a refusal by the
 *  network as a generic top message ("Internal JSON-RPC error.") with the node's reason nested in `data` ("nonce too low", "gapped-nonce tx
 *  from delegated accounts"); MetaMask Connect's own wrapper (code 53) keeps the wallet's code in `rpcCode` and its text in `rpcMessage` /
 *  `reason`. So the nested reasons are appended to the message in brackets: "Internal JSON-RPC error. (nonce too low)". */
export function walletError(e: unknown): WalletError {
  const o = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
  const code = typeof o.rpcCode === "number" ? o.rpcCode : typeof o.code === "number" ? o.code : undefined;
  const top = typeof o.message === "string" && o.message.trim() ? o.message.trim() : typeof e === "string" && e.trim() ? e.trim() : undefined;
  const inner: string[] = [];
  const push = (t: string): void => {
    const v = t.replace(/\s+/g, " ").trim().slice(0, 300);
    if (!v || inner.length >= 4) return;
    const lv = v.toLowerCase();
    if ((top && top.toLowerCase().includes(lv)) || inner.some((x) => x.toLowerCase().includes(lv))) return;
    inner.push(v);
  };
  const seen = new Set<unknown>([e]);
  const walk = (v: unknown, depth: number): void => {
    if (v === null || v === undefined || depth > 4) return;
    if (typeof v === "string") { push(v); return; }
    if (typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    const x = v as Record<string, unknown>;
    for (const k of ["message", "rpcMessage", "reason"]) if (typeof x[k] === "string") push(x[k] as string);
    for (const k of ["data", "originalError", "cause", "error", "rpcData"]) walk(x[k], depth + 1);
  };
  for (const k of ["rpcMessage", "reason"]) if (typeof o[k] === "string") push(o[k] as string);
  for (const k of ["data", "originalError", "cause", "error", "rpcData"]) walk(o[k], 1);
  const message = top ? (inner.length ? `${top} (${inner.join("; ")})` : top) : inner.join("; ") || "no reason given";
  return { ...(code !== undefined ? { code } : {}), message };
}

// Frame 0.6.11 answers these with code -1 BEFORE it signs (main/provider/index.ts: sendTransaction, fillTransaction, signAndSend).
// Not listed on purpose: "Not connected to Ethereum network", which it also answers when the connection drops AFTER signing.
const FRAME_NOT_SENT: readonly RegExp[] = [
  /^Chain 0x[0-9a-f]+ not connected$/i,
  /^Transaction is not from currently selected account$/,
  /^Max fee is over hard limit( \(.*\))?$/,
];

/** V-054: the wallet (or the network behind it) refused the payment because of its nonce: "nonce too low / too high", "gapped-nonce tx from
 *  delegated accounts", "invalid nonce", ... Only a hint: the orchestrator checks the chain before anything is released (nonceRefused). */
export const isNonceError = (e: WalletError): boolean => e.code !== 4001 && /\bnonce\b/i.test(e.message);

export type SendOutcome = "declined" | "not-sent" | "unknown";
/** What a failed eth_sendTransaction means. */
export function sendOutcome(e: WalletError, rdns: string | null | undefined): SendOutcome {
  if (e.code === 4001) return "declined";   // EIP-1193: the user rejected the request
  if (rdns === WC_RDNS && e.code === 5000) return "declined";   // WalletConnect's "User rejected." (a wallet answering the request with it)
  if (isFrameRdns(rdns) && FRAME_NOT_SENT.some((r) => r.test(e.message))) return "not-sent";
  return "unknown";
}

/** What to do in the wallet about this error, or "" when there is nothing specific to say. Starts with a space. */
export function walletHelp(e: WalletError, rdns: string | null | undefined): string {
  if (isPhoneRdns(rdns)) {
    // a phone wallet (V-053, V-055): a rejection on the phone is 4001 (or WalletConnect's 5000). Anything else may be a lost connection.
    if (e.code === 4001 || e.code === 4100 || (rdns === WC_RDNS && e.code === 5000)) return "";   // rejected on the phone / another account (its message says what to do)
    return ` Open ${rdns === WC_RDNS ? "the wallet app" : "the MetaMask app"} on your phone and keep it open while you approve. If nothing arrives there, press Disconnect at the top of this window and scan a new QR code.`;
  }
  if (!isFrameRdns(rdns)) return "";
  const m = e.message;
  if (/No Frame account selected/i.test(m)) return " In the Frame app, select the account that holds your Quayline funds.";
  if (/^Permission denied/i.test(m)) return " In the Frame app, allow this site for the selected account (if you refused it before, change it in that account's permissions).";
  if (/not from currently selected account/i.test(m)) return " In the Frame app, select that account first.";
  if (/^Max fee is over hard limit/i.test(m)) return " Frame refuses fees above its own limit.";
  if (/^Not connected$/.test(m)) return " Check that the Frame app is open and unlocked, that the Frame Companion extension shows it connected, and that Ethereum mainnet is on in Frame (a new site starts there).";
  if (/not connected|did not exist for send|unknown chain|took longer/i.test(m)) return " In the Frame app, turn on Sepolia and give it a working RPC (a custom one if the preset shows as disconnected).";
  return "";
}
