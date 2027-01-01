// Closes the loop in the chat: a cheque the chat wrote shows what became of it in the approval window (signed, voided, refused,
// expired), read from the redacted audit log the chat window may already read (GET /api/audit). One poller for all open cheques,
// and only while one is still waiting.
import type { Api, AuditLine } from "../lib/proto.ts";

export type ChequeState = "waiting" | "approved" | "paid" | "voided" | "refused" | "expired";
export interface ChequeStatus { state: ChequeState; tone: "ok" | "check" | "stop" | ""; label: string; detail: string }

interface Tracked { id: string; expiry: number; last: ChequeState; on: (s: ChequeStatus) => void }
const tracked = new Map<string, Tracked>();
let timer: number | undefined;

const short = (h: string) => (h.length > 14 ? `${h.slice(0, 8)}…${h.slice(-4)}` : h);

/** What the audit lines say about one approval (newest first). Pure; exported for tests. */
export function statusFrom(lines: readonly AuditLine[], id: string, expiry: number, now: number): ChequeStatus {
  const mine = lines.filter((l) => l.approval_id?.toLowerCase() === id.toLowerCase());
  const signed = mine.find((l) => l.signed);
  if (signed) return { state: "paid", tone: "ok", label: "Signed", detail: signed.signed!.tx_hash ? `Signed and sent. Transaction ${short(signed.signed!.tx_hash)}.` : "Signed in the approval window." };
  const voided = mine.find((l) => l.verdict?.rule === "USER_REJECTED");
  if (voided) return { state: "voided", tone: "", label: "Voided", detail: "You voided it in the approval window. Nothing was paid." };
  const refused = mine.find((l) => l.verdict?.kind === "DENY");
  if (refused) return { state: "refused", tone: "stop", label: "Refused", detail: `Refused at signing: ${refused.verdict!.reason}. Nothing was paid.` };
  if (mine.some((l) => l.user_authorised)) return { state: "approved", tone: "check", label: "Signing", detail: "Approved. Waiting for your wallet to send it." };
  if (now >= expiry) return { state: "expired", tone: "", label: "Expired", detail: "Not signed in time, so it can't be used any more. Ask again for a new one." };
  return { state: "waiting", tone: "check", label: "Awaiting signature", detail: "" };
}

async function poll(api: Api): Promise<void> {
  if (!tracked.size) { window.clearInterval(timer); timer = undefined; return; }
  let lines: AuditLine[];
  try { lines = await api.audit(100); } catch { return; }
  const now = Date.now() / 1000;
  for (const t of [...tracked.values()]) {
    const s = statusFrom(lines, t.id, t.expiry, now);
    if (s.state !== t.last) { t.last = s.state; t.on(s); }
    if (s.state === "paid" || s.state === "voided" || s.state === "refused" || s.state === "expired") tracked.delete(t.id);
  }
}

/** Follow one approval until it is settled. `expiry` is the approval's unix-seconds expiry. */
export function trackCheque(api: Api, id: string, expiry: string | number, on: (s: ChequeStatus) => void): void {
  tracked.set(id, { id, expiry: Number(expiry), last: "waiting", on });
  timer ??= window.setInterval(() => void poll(api), 3000);
}
