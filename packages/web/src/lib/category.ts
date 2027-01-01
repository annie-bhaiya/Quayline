// V-044: the category a payment is saved under. The approval window shows the orchestrator's suggestion (from the payment's reason),
// the person keeps, changes or clears it, and it is sent with the approval-window token just before they sign. It is a label of the
// person's own: an agent has no way to set one (the route needs this window's token).
import { ORCH, TOKEN_HEADER } from "./proto.ts";

export interface CategoryChoice { suggested: string | null; known: string[] }

/** ApprovalView.category as the orchestrator sent it, or null when this approval has none (agent payments, swaps, NFTs, standing orders). */
export function categoryOf(view: unknown): CategoryChoice | null {
  const c = (view as { category?: unknown } | null)?.category as { suggested?: unknown; known?: unknown } | undefined;
  if (!c || typeof c !== "object") return null;
  const known = Array.isArray(c.known) ? c.known.filter((k): k is string => typeof k === "string").slice(0, 20) : [];
  return { suggested: typeof c.suggested === "string" ? c.suggested : null, known };
}

export async function saveCategory(token: () => string | null, approvalId: string, category: string, f: typeof fetch = fetch): Promise<void> {
  const t = token();
  const r = await f(`${ORCH}/api/approvals/${approvalId}/category`, {
    method: "POST", headers: { "content-type": "application/json", ...(t ? { [TOKEN_HEADER]: t } : {}) }, body: JSON.stringify({ category: category.trim() === "" ? null : category }),
  });
  if (!r.ok) { const j = await r.json().catch(() => ({})) as { reason?: string }; throw new Error(j.reason ?? `HTTP ${r.status}`); }
}
