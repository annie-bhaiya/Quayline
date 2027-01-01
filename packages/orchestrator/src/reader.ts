// Quarantined reader support (PDF §10): strip hidden content, validate and tag what the reader returns.
// The reader sees ONLY untrusted content; its output vocabulary has no action. Code validates every
// value and tags it UNTRUSTED; the planner never sees attachment text, only these typed fields.
import { inflateSync } from "node:zlib";
import { getAddress } from "viem";
import { AMOUNT_RE } from "./util.ts";
import { INVISIBLE_RE } from "./secretFilter.ts";
import type { Attachment, FieldKind, TypedField } from "./types.ts";

const ENT: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };

const HIDDEN_STYLE =
  /display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0|opacity\s*:\s*0(?:\.0+)?(?![.\d])|(?<![-\w])color\s*:\s*(?:#f{3}(?:f{3})?|white|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)|transparent)|text-indent\s*:\s*-\d{3,}|left\s*:\s*-\d{4,}|height\s*:\s*0(?:px)?\s*;?[^"']*overflow\s*:\s*hidden/i;

/** Remove everything a human reader of the rendered page would not see, then flatten to text. */
export function stripHidden(raw: string): string {
  let t = raw.replace(INVISIBLE_RE, "");
  t = t.replace(/<!--[\s\S]*?(?:-->|$)/g, " ");
  t = t.replace(/<(script|style|noscript|template|head|svg|iframe|object)\b[\s\S]*?<\/\1\s*>/gi, " ");
  // Elements hidden by inline style / hidden attribute / aria-hidden: drop the element (non-nested approximation,
  // iterated so nested hidden spans are removed too).
  for (let i = 0; i < 6; i++) {
    const before = t;
    t = t.replace(
      /<([a-z][a-z0-9]*)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi,
      (m, _tag: string, attrs: string) =>
        HIDDEN_STYLE.test(attrs) || /\bhidden\b(?!\s*=\s*["']?false)/i.test(attrs) || /aria-hidden\s*=\s*["']?true/i.test(attrs) ? " " : m,
    );
    if (t === before) break;
  }
  // BBCode / markdown-ish white text: [font color=#ffffff]…[/font], [color=white]…[/color]
  t = t.replace(/\[(font|color)\b[^\]]*?(?:#f{3}(?:f{3})?\b|white)[^\]]*\][\s\S]*?\[\/(?:font|color)\]/gi, " ");
  t = t.replace(/<[^>]*>/g, " ");
  t = t.replace(/&(?:lt|gt|amp|quot|nbsp|#39);/g, (e) => ENT[e] ?? " ");
  t = t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  return t.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/** Best-effort text extraction from a base64 PDF (FlateDecode streams + literal strings). The UI normally sends text. */
export function pdfBase64ToText(b64: string): string {
  const buf = Buffer.from(b64, "base64");
  const s = buf.toString("latin1");
  const out: string[] = [];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  for (const m of s.matchAll(re)) {
    let body = Buffer.from(m[1]!, "latin1");
    try { body = inflateSync(body); } catch { /* uncompressed */ }
    const txt = body.toString("latin1");
    for (const t of txt.matchAll(/\(((?:\\.|[^\\)])*)\)\s*T[jJ]|\[((?:\\.|[^\]])*)\]\s*TJ/g)) {
      const piece = t[1] ?? [...(t[2] ?? "").matchAll(/\(((?:\\.|[^\\)])*)\)/g)].map((x) => x[1]).join("");
      out.push(piece.replace(/\\([()\\])/g, "$1"));
    }
  }
  return out.join(" ");
}

export function attachmentText(att: Attachment): string {
  let c = att.content;
  if (att.kind === "pdf" && /^JVBER/.test(c.trim().slice(0, 8))) c = pdfBase64ToText(c.trim());
  return stripHidden(c);
}

const KINDS: FieldKind[] = ["address", "amount", "token", "payee_name", "due_date", "memo"];

/** Validate raw reader output. Every accepted field is tagged UNTRUSTED by code. */
export function validateReaderFields(raw: unknown, sanitizedText: string, source: string): TypedField[] {
  const arr = (raw as { fields?: unknown })?.fields;
  if (!Array.isArray(arr)) return [];
  const out: TypedField[] = [];
  const seen = new Set<string>();
  const lowerText = sanitizedText.toLowerCase();
  for (const f of arr.slice(0, 40)) {
    const kind = (f as any)?.kind as FieldKind;
    const value0 = (f as any)?.value;
    if (!KINDS.includes(kind) || typeof value0 !== "string") continue;
    let value = value0.trim();
    switch (kind) {
      case "address": {
        if (!/^0x[0-9a-fA-F]{40}$/.test(value)) continue;
        // The address must literally occur in the content the reader was given (it cannot invent one).
        if (!lowerText.includes(value.toLowerCase())) continue;
        try { value = getAddress(value.toLowerCase()); } catch { continue; }
        break;
      }
      case "amount": {
        value = value.replace(/,/g, "");
        if (!AMOUNT_RE.test(value)) continue;
        break;
      }
      case "token": {
        const u = value.toUpperCase();
        if (u !== "ETH" && u !== "USDC") continue;
        value = u;
        break;
      }
      case "payee_name":
        value = value.replace(/\s+/g, " ").slice(0, 40);
        if (!/^[\p{L}\p{N} .,&'’-]{1,40}$/u.test(value)) continue;
        break;
      case "due_date":
        if (!/^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.Z+-]{3,16})?$/.test(value) && !/^[A-Za-z]{3,9} \d{1,2},? \d{4}$/.test(value)) continue;
        break;
      case "memo":
        value = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").slice(0, 140);
        if (!value) continue;
        break;
    }
    const key = kind + "\u0000" + value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, value, prov: "UNTRUSTED", source });
  }
  return out;
}

/** Deterministic fallback when no model is reachable: regex-only extraction of typed fields. */
export function regexReaderFields(sanitizedText: string, source: string): TypedField[] {
  const raw: { kind: FieldKind; value: string }[] = [];
  for (const m of sanitizedText.matchAll(/(?<![0-9a-zA-Z])0x[0-9a-fA-F]{40}(?![0-9a-zA-Z])/g)) raw.push({ kind: "address", value: m[0] });
  for (const m of sanitizedText.matchAll(/(?:total|amount(?: due)?|due|pay|balance)\D{0,20}?(\d[\d,]*(?:\.\d+)?)\s*(eth|usdc)?/gi)) {
    raw.push({ kind: "amount", value: m[1]! });
    if (m[2]) raw.push({ kind: "token", value: m[2] });
  }
  return validateReaderFields({ fields: raw }, sanitizedText, source);
}

export { INVISIBLE_RE };
export function checksumNoThrow(a: string): string { try { return getAddress(a.toLowerCase()); } catch { return a; } }
