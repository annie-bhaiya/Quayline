import { formatUnits, parseUnits } from "viem";
import type { ApprovalDecoded, ConfirmType, VerdictEvent, VerdictKind } from "./types.ts";

/** Base units -> human string, trimming trailing zeros ("5000000", 6 -> "5"). */
export function formatBase(amount: string | bigint, decimals: number): string {
  return formatUnits(BigInt(amount), decimals);
}

/** Human decimal -> base units; throws on malformed or over-precise input. */
export function parseHuman(amount: string, decimals: number): bigint {
  const s = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`invalid amount "${amount}"`);
  const frac = s.split(".")[1] ?? "";
  if (frac.length > decimals) throw new Error(`too many decimals (max ${decimals})`);
  return parseUnits(s, decimals);
}

/** Canonical decimal string: "05.50" -> "5.5", "5.0" -> "5". Returns null when not a plain decimal. */
export function normalizeDecimal(s: string): string | null {
  const t = s.trim();
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(t)) return null;
  let [i = "0", f = ""] = t.split(".");
  i = i.replace(/^0+(?=\d)/, "") || "0";
  f = f.replace(/0+$/, "");
  return f ? `${i}.${f}` : i;
}

/** Approve-button gate: does what the user typed satisfy the confirm requirement for this decoded tx? `typedAmount` is the second
 *  input of an "amount+last4" / "amount+segment" confirmation (V-018); `typed` then holds the address characters. */
export function confirmMatches(
  confirm: { type: ConfirmType; start?: number; length?: number },
  typed: string,
  decoded: Pick<ApprovalDecoded, "amount" | "toChecksum">,
  typedAmount = "",
): boolean {
  if (confirm.type === "none") return true;
  if (confirm.type === "amount+last4" || confirm.type === "amount+segment") {
    return confirmMatches({ type: "amount" }, typedAmount, decoded)
      && confirmMatches({ type: confirm.type === "amount+last4" ? "last4" : "segment", start: confirm.start, length: confirm.length }, typed, decoded);
  }
  if (confirm.type === "segment") {
    const seg = decoded.toChecksum ? segmentOf(decoded.toChecksum, confirm.start, confirm.length) : null;
    return seg !== null && typed.trim().length === seg.length && typed.trim().toLowerCase() === seg.toLowerCase();
  }
  if (confirm.type !== "amount" && confirm.type !== "last4") return false;   // unknown type: fail closed
  const t = typed.trim();
  if (confirm.type === "amount") {
    if (!decoded.amount) return false;
    const a = normalizeDecimal(t), b = normalizeDecimal(decoded.amount);
    return a !== null && a === b;
  }
  const addr = decoded.toChecksum;
  if (!addr || !/^0x[0-9a-fA-F]{40}$/.test(addr)) return false;
  return t.length === 4 && t.toLowerCase() === addr.slice(-4).toLowerCase();
}

/** The `length` hex digits of a 0x address starting at 0-based `start` (into the 40 digits after 0x); null if out of range. */
export function segmentOf(addr: string, start: unknown, length: unknown): string | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr) || !Number.isInteger(start) || !Number.isInteger(length)) return null;
  const s = start as number, l = length as number;
  if (s < 0 || l < 1 || s + l > 40) return null;
  return addr.slice(2 + s, 2 + s + l);
}

export interface AddrPart { text: string; diff: boolean }
/** Side-by-side diff of two addresses: the 40 hex digits split into runs, `diff` marks positions where they differ.
 *  Pure function (the approval window renders it with <mark>). Returns null for malformed input. */
export function addressDiff(a: string, b: string): { a: AddrPart[]; b: AddrPart[]; first: number; last: number; differing: number } | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a) || !/^0x[0-9a-fA-F]{40}$/.test(b)) return null;
  const x = a.slice(2), y = b.slice(2);
  const runs = (s: string): AddrPart[] => {
    const out: AddrPart[] = [];
    for (let i = 0; i < 40; i++) {
      const d = x[i]!.toLowerCase() !== y[i]!.toLowerCase();
      const last = out[out.length - 1];
      if (last && last.diff === d) last.text += s[i]; else out.push({ text: s[i]!, diff: d });
    }
    return out;
  };
  let first = -1, last = -1, differing = 0;
  for (let i = 0; i < 40; i++) if (x[i]!.toLowerCase() !== y[i]!.toLowerCase()) { if (first < 0) first = i; last = i; differing++; }
  return { a: runs(x), b: runs(y), first, last, differing };
}

export function secondsLeft(expiryUnix: string | number, nowMs: number): number {
  return Math.floor(Number(expiryUnix) - nowMs / 1000);
}

export function fmtCountdown(secs: number): string {
  if (secs <= 0) return "expired";
  const m = Math.floor(secs / 60), s = secs % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export const KIND_COLOR: Record<VerdictKind, string> = {
  ALLOW: "#1a9a4a", CONFIRM: "#e8820c", CLARIFY: "#2a6fdb", DENY: "#d6303a",
};

/** Parse the JSON payload of an SSE `verdict` event; returns null if malformed (never throws). */
export function parseVerdictEvent(data: string): VerdictEvent | null {
  let o: unknown;
  try { o = JSON.parse(data); } catch { return null; }
  if (typeof o !== "object" || o === null) return null;
  const r = o as Record<string, unknown>;
  if (typeof r.kind !== "string" || !(r.kind in KIND_COLOR)) return null;
  const ev: VerdictEvent = {
    ts: typeof r.ts === "string" ? r.ts : new Date().toISOString(),
    rule: typeof r.rule === "string" ? r.rule : "?",
    kind: r.kind as VerdictKind,
    reason: typeof r.reason === "string" ? r.reason : "",
  };
  if (typeof r.approvalId === "string") ev.approvalId = r.approvalId;
  return ev;
}

export function shortAddr(a: string): string { return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a; }
