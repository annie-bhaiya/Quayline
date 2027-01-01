// Remote-mode redactor (PDF §9, DECISIONS V-025): used when the chat window is set to Cloud (setting remote_model=1). In the
// default local mode personal data goes to the local model unchanged. Names, addresses, amounts, memos, ENS names and the
// values read from an attached document become placeholders before the prompt leaves the device, and are restored afterwards;
// the reverse map never leaves the device. Everything after the planner (slots, provenance, kernel, simulation, approval) runs on
// the REAL values, so cloud and local mode make the same decisions.
import type { Intent } from "../../shared/src/index.ts";
import type { Address, ContactView, PlannerContext, TypedField } from "./types.ts";
import { matchContacts } from "./slots.ts";

/** V-041: the contacts a request names: by full name or first name (two contacts sharing the first name the user typed are both
 *  listed, so the model can still ask which one), by their address in the text, or as a document's payee or address. The remote
 *  model gets only these, not the whole address book: fewer values leave, and the size of the address book does not. */
export function namedContacts(ctx: Pick<PlannerContext, "userText" | "contacts" | "docFields">): ContactView[] {
  const { exact, partial } = matchContacts(ctx.userText, ctx.contacts);
  const low = ctx.userText.toLowerCase();
  const docAddrs = ctx.docFields.filter((f) => f.kind === "address").map((f) => f.value.toLowerCase());
  const payees = ctx.docFields.filter((f) => f.kind === "payee_name").map((f) => f.value.toLowerCase());
  return ctx.contacts.filter((c) => exact.includes(c) || partial.includes(c) || low.includes(c.address.toLowerCase())
    || docAddrs.includes(c.address.toLowerCase()) || payees.some((p) => p.includes(c.name.toLowerCase())));
}

const ALIAS_STOP = new Set(["test", "the", "my", "new", "old", "main", "me", "you"]);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
type Kind = "CONTACT" | "NAME" | "ENS" | "ADDR" | "AMT" | "MEMO" | "EMAIL" | "PHONE" | "PII" | "DATA" | "PERM";
// An address is exactly 40 hex digits: the first 40 of calldata or a hash are not an address (they were masked as one, and the rest of
// the hex was left behind for the secret check to refuse; LEG-07).
const ADDR_RE = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
/** Hex blobs longer than an address (calldata, signatures, hashes): one placeholder each. The planner only needs to know there is a
 *  payload; explain_* decodes the real text on this device. Masked whole, so neither the addresses inside nor a 64-hex word leave. */
const BLOB_RE = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{41,}(?![0-9a-fA-F])/g;
/** A standing-permission id (perm:<id>): an app-made handle, masked as [PERM_n] like every other value so the provider never sees the
 *  user's own label ("perm:rent-landlord"), restored on this device. Before, the privacy layer took the id for a name / PII and the
 *  planner could not say which permission to revoke (LEG-06). */
const PERM_RE = /(?<![\w:])perm:[a-z0-9_-]{1,40}(?![\w-])/gi;
/** A quoted string that is a JSON key ("to":) or a hex / number / {{template}} value is structure, not a memo. */
const NOT_MEMO = /^(?:0x[0-9a-fA-F]*|[\d.,]+|\{\{.*\}\}|\[[A-Z]+_\d+\])$/;
const AMOUNT_RE = /(?<![\w.])\d+(?:\.\d+)?(?![\w])/g;

/** `found` (V-026): what the Python privacy layer found in the user's text (its span type and the exact substring). */
export interface RedactExtra { docFields?: TypedField[]; ens?: { name: string; address: Address }[]; found?: { type: string; value: string }[]; /** V-047: the user's token symbols (never masked as a memo) */ tokens?: string[] }
const FOUND_KIND = (t: string): Kind => (t === "person" ? "NAME" : t === "email" ? "EMAIL" : t === "phone" ? "PHONE" : t === "wallet_address" ? "ADDR" : "PII");

/** [start, end) of each top-level {...} that starts with a quoted key: a pasted JSON payload. */
function jsonSpans(t: string): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== "{" || !/^\{\s*"/.test(t.slice(i, i + 8))) continue;
    let depth = 0, inStr = false, j = i;
    for (; j < t.length; j++) {
      const ch = t[j];
      if (inStr) { if (ch === "\\") j++; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true; else if (ch === "{") depth++; else if (ch === "}" && --depth === 0) break;
    }
    out.push([i, j + 1]); i = j;
  }
  return out;
}

export class Redactor {
  private fwd: [RegExp, string, Kind][] = [];
  private back = new Map<string, string>();
  private byValue = new Map<string, string>();   // `${kind}:${lowercased value}` -> placeholder (one placeholder per value)
  private n: Record<Kind, number> = { CONTACT: 0, NAME: 0, ENS: 0, ADDR: 0, AMT: 0, MEMO: 0, EMAIL: 0, PHONE: 0, PII: 0, DATA: 0, PERM: 0 };
  private ensAddr = new Map<string, string>();   // [ENS_n] -> its verified address
  private nameId = new Map<string, string>();    // lowercased contact name / first-name alias -> contact id (a model may put the name placeholder in `to`)

  private ph(kind: Kind, real: string): string {
    const key = `${kind === "CONTACT" || kind === "NAME" ? "N" : kind}:${real.toLowerCase()}`;
    const have = this.byValue.get(key);
    if (have) return have;
    const p = `[${kind}_${++this.n[kind]}]`;
    this.back.set(p, real);
    this.byValue.set(key, p);
    return p;
  }
  private add(re: RegExp, kind: Kind, real: string) {
    if (this.fwd.some(([, p]) => this.back.get(p)?.toLowerCase() === real.toLowerCase() && p.startsWith(`[${kind}_`))) return;
    this.fwd.push([re, this.ph(kind, real), kind]);
  }
  private addName(kind: "CONTACT" | "NAME", nm: string) { this.add(new RegExp(`(?<![\\w\\[])${esc(nm)}(?![\\w\\]])`, "gi"), kind, nm); }
  private addAddr(a: string) { this.add(new RegExp(esc(a), "gi"), "ADDR", a); }
  /** Memos match as whole words only ("to" must not rewrite "token"). */
  private addMemo(m: string) { this.add(new RegExp(`(?<![\\w])${esc(m)}(?![\\w])`, "gi"), "MEMO", m); }
  private addAmount(m: string) { this.add(new RegExp(`(?<![\\w.\\[])${esc(m)}(?![\\w]|\\.\\d)`, "g"), "AMT", m); }

  /** Build the substitution table from contacts, the literals in this user turn, and (V-025) the verified ENS names and the
   *  reader's document fields, so pay-from-invoice and ENS transfers work in cloud mode too. */
  constructor(contacts: ContactView[], userText: string, extra: RedactExtra = {}) {
    const docs = extra.docFields ?? [], ens = extra.ens ?? [];
    // hex blobs first: nothing else may match inside them (an address or an amount inside calldata)
    for (const b of new Set(userText.match(BLOB_RE) ?? [])) this.add(new RegExp(`(?<![0-9a-fA-F])${esc(b)}(?![0-9a-fA-F])`, "gi"), "DATA", b);
    // permission ids next: the privacy layer's findings must not split them
    for (const p of new Set(userText.match(PERM_RE) ?? [])) this.add(new RegExp(`(?<![\\w:])${esc(p)}(?![\\w-])`, "gi"), "PERM", p);
    const found = (extra.found ?? []).map((f) => ({ kind: FOUND_KIND(f.type), value: f.value.trim() })).filter((f) => f.value.length >= 2);
    // names first (longest first, so "Alice Chen" wins over "Alice"); document payee names are names too
    const names: [string, "CONTACT" | "NAME"][] = [];
    const firstCount = new Map<string, number>();
    for (const c of contacts) { const f = c.name.split(/\s+/)[0]!.toLowerCase(); firstCount.set(f, (firstCount.get(f) ?? 0) + 1); }
    for (const c of contacts) {
      names.push([c.name, "CONTACT"]);
      this.nameId.set(c.name.toLowerCase(), c.id);
      const first = c.name.split(/\s+/)[0]!;
      if (c.name.includes(" ") && !ALIAS_STOP.has(first.toLowerCase())) {
        names.push([first, "CONTACT"]);
        if (firstCount.get(first.toLowerCase()) === 1) this.nameId.set(first.toLowerCase(), c.id);   // only an unambiguous first name
      }
    }
    for (const f of docs) if (f.kind === "payee_name" && f.value.trim().length >= 2) names.push([f.value.trim(), "NAME"]);
    for (const f of found) if (f.kind === "NAME") names.push([f.value, "NAME"]);
    const seen = new Set<string>();
    for (const [nm, k] of names.sort((a, b) => b[0].length - a[0].length)) { if (seen.has(nm.toLowerCase())) continue; seen.add(nm.toLowerCase()); this.addName(k, nm); }
    // ENS names (public, but they say who the user pays): [ENS_n], restored to the verified address when used as `to`
    for (const e of [...ens].sort((a, b) => b.name.length - a.name.length)) {
      const p = this.ph("ENS", e.name);
      this.fwd.push([new RegExp(`(?<![\\w.-])${esc(e.name)}(?![\\w.-])`, "gi"), p, "ENS"]);
      this.ensAddr.set(p, e.address);
    }
    // the privacy layer's other findings (emails, phone numbers, IDs, postal addresses, ...): before addresses and amounts, which
    // they may contain digits of; longest first
    for (const f of found.filter((x) => x.kind !== "NAME" && x.kind !== "ADDR").sort((a, b) => b.value.length - a.value.length))
      this.add(new RegExp(esc(f.value), "gi"), f.kind, f.value);
    for (const f of found) if (f.kind === "ADDR") for (const a of f.value.match(ADDR_RE) ?? []) this.addAddr(a);
    // addresses: typed, ENS-verified, read from the document, saved contacts
    for (const a of new Set(userText.match(ADDR_RE) ?? [])) this.addAddr(a);
    for (const e of ens) this.addAddr(e.address);
    for (const f of docs) if (f.kind === "address") for (const a of f.value.match(ADDR_RE) ?? []) this.addAddr(a);
    for (const c of contacts) this.addAddr(c.address);
    // memos: "for <words>", "memo <words>", quoted strings
    for (const m of userText.matchAll(/\b(?:for|memo|note|because)\s+([^,.;\n]{3,60})/gi)) {
      const memo = m[1]!.trim();
      // V-047: "swap 0.01 ETH for USDC": a token from the user's list is the swap's output, not a memo (a token name is public)
      const isToken = (extra.tokens ?? []).some((t) => new RegExp(`^${esc(t)}(?:\\s+(?:please|pls|thanks|now))?$`, "i").test(memo));
      if (!isToken && !/^\d/.test(memo) && !/\b(a|the)?\s*(week|month|day|year)s?\b/i.test(memo) && !/^0x[0-9a-fA-F]/.test(memo)) this.addMemo(memo);
    }
    // quoted strings are memos, except inside a pasted JSON object (a tx, typed data): there they are keys and values of the payload,
    // and its private values (addresses, amounts, hex) are masked by their own rules
    const json = jsonSpans(userText);
    for (const m of userText.matchAll(/"([^"]{2,80})"(\s*:)?/g))
      if (!m[2] && !NOT_MEMO.test(m[1]!.trim()) && !json.some(([a, b]) => m.index! >= a && m.index! < b)) this.addMemo(m[1]!);
    // amounts: in the user's text and in the document
    for (const m of new Set(userText.match(AMOUNT_RE) ?? [])) this.addAmount(m);
    for (const f of docs) if (f.kind === "amount") for (const m of f.value.match(AMOUNT_RE) ?? []) this.addAmount(m);
  }

  /** V-044: a placeholder for a value that comes back from a semantic tool (an amount, a payee, a short address, a category).
   *  Amounts are NOT added to the forward table: that would rewrite the same digits inside dates; the loop masks them field by field.
   *  Names, addresses and words are added, so `leaks()` also catches them if one slips into a prompt unmasked. */
  mask(kind: "AMT" | "ADDR" | "CONTACT" | "MEMO", real: string): string {
    if (kind === "AMT") return this.ph("AMT", real);
    if (kind === "ADDR") this.addAddr(real); else if (kind === "CONTACT") this.addName("CONTACT", real); else this.addMemo(real);
    return this.ph(kind, real);
  }
  redact(text: string): string {
    let t = text;
    // names & ENS & addresses first (they may contain digits), then memos, then amounts (the order they were added)
    for (const [re, p] of this.fwd) t = t.replace(re, p);
    return t;
  }
  restore(text: string): string {
    let t = text;
    for (const [p, real] of this.back) t = t.split(p).join(real);
    return t;
  }

  /** Real values the redaction missed in `text` (empty = safe to send). Run on the exact live request before it leaves. */
  leaks(text: string): Kind[] {
    const out = new Set<Kind>();
    for (const [re, , kind] of this.fwd) { re.lastIndex = 0; if (re.test(text)) out.add(kind); re.lastIndex = 0; }
    ADDR_RE.lastIndex = 0;
    if (ADDR_RE.test(text)) out.add("ADDR");
    ADDR_RE.lastIndex = 0;
    return [...out];
  }

  /** Opaque contact ids for the remote model: "contact:alice" would reveal the name (PDF §9). */
  private idFwd = new Map<string, string>();
  private idBack = new Map<string, string>();
  private opaqueId(id: string): string {
    let o = this.idFwd.get(id);
    if (!o) { o = `contact:c${this.idFwd.size + 1}`; this.idFwd.set(id, o); this.idBack.set(o, id); }
    return o;
  }
  /** Restore every string field of an intent returned by a remote model. */
  restoreIntent(i: Intent): Intent {
    const r = (v: string | null) => (v == null ? v : this.restore(v));
    const t = i.to?.trim() ?? null;
    // `to` may come back as the opaque id (contact:c1), an ENS placeholder, or the contact NAME placeholder ([CONTACT_n]; small
    // models do this): the last maps to that contact's id only if the name belongs to exactly one contact; anything else is restored
    // as text and then fails the schema / provenance checks as before
    const nameTo = t != null && /^\[CONTACT_\d+\]$/.test(t) ? this.nameId.get((this.back.get(t) ?? "").toLowerCase()) : undefined;
    const to = t == null ? null : this.idBack.has(t) ? this.idBack.get(t)! : this.ensAddr.has(t) ? this.ensAddr.get(t)! : nameTo ?? r(t);
    return { ...i, to, amount: r(i.amount), memo: r(i.memo), question: r(i.question),
      ...(i.collection !== undefined ? { collection: r(i.collection) } : {}), ...(i.token_id !== undefined ? { token_id: r(i.token_id) } : {}) };   // V-046
  }
  /** Context for the remote planner: placeholders only; balances and memo history are not sent at all. */
  redactContext(ctx: PlannerContext): PlannerContext {
    return {
      ...ctx,
      userText: this.redact(ctx.userText),
      contacts: namedContacts(ctx).map((c) => ({ id: this.opaqueId(c.id), name: this.redact(c.name), address: "0x0000000000000000000000000000000000000000" as const })),
      balances: [],
      memos: [],
      ens: ctx.ens.map((e) => ({ name: this.redact(e.name), address: this.redact(e.address) as Address })),
      docFields: ctx.docFields.filter((f) => f.kind !== "memo").map((f) => ({ ...f, value: f.kind === "token" ? f.value : this.redact(f.value) })),
      remote: true,
    };
  }
}
