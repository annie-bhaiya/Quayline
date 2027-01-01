// Step 4: provenance. Tags are assigned by CODE when data enters; they are never parsed from content and the
// model can never upgrade one. A model-proposed raw address becomes a Party only if it byte-matches (after
// lowercase / EIP-55 normalisation) a tagged value; otherwise prov "NO_MATCH" and the kernel denies.
import type { Address, ChainReaderApi, Contact, Party, Prov } from "../../shared/src/index.ts";
import { ADDR_STANDALONE, lower, validAddressLiteral } from "./util.ts";
import type { TypedField } from "./types.ts";

export interface Tagged { address: Address; prov: Prov; label?: string; source: string }

const RANK: Record<Prov, number> = { ADDRESS_BOOK: 4, ENS_VERIFIED: 3, USER_TYPED: 2, UNTRUSTED: 1 };

export interface ProvenanceTable {
  entries: Tagged[];
  /** Addresses typed in the user turn with a bad EIP-55 checksum (likely typo): never tagged. */
  badChecksum: string[];
  ens: { name: string; address: Address }[];
}

// Unicode-aware (u flag): with ASCII-only \w the lookbehind let "аlice.eth" (Cyrillic а) match as the DIFFERENT ASCII name "lice.eth".
const ENS_RE = /(?<![\p{L}\p{N}_.-])((?:[\p{L}\p{N}-]+\.)+eth)(?![\p{L}\p{N}_-])/giu;

export function ensNamesIn(text: string): string[] { return [...new Set([...text.normalize("NFKC").matchAll(ENS_RE)].map((m) => m[1]!.toLowerCase()))]; }

export async function buildTable(args: {
  userTexts: string[];            // ONLY text the user typed (current pending conversation) — never chat history, never documents
  contacts: Contact[];
  docFields: TypedField[];
  chain: Pick<ChainReaderApi, "resolveEnsVerified">;
}): Promise<ProvenanceTable> {
  const entries: Tagged[] = [];
  const badChecksum: string[] = [];
  const text = args.userTexts.join("\n");
  for (const m of text.matchAll(ADDR_STANDALONE)) {
    if (validAddressLiteral(m[0])) entries.push({ address: lower(m[0]), prov: "USER_TYPED", source: "user" });
    else badChecksum.push(m[0]);
  }
  for (const c of args.contacts) {
    // Only a user-confirmed, non-imported contact is ADDRESS_BOOK. Imported / unconfirmed -> UNTRUSTED.
    const trusted = c.confirmed && c.prov !== "UNTRUSTED";
    entries.push({ address: lower(c.address), prov: trusted ? "ADDRESS_BOOK" : "UNTRUSTED", label: c.label, source: c.id });
  }
  const ens: { name: string; address: Address }[] = [];
  for (const name of ensNamesIn(text)) {
    let addr: Address | null = null;
    try { addr = await args.chain.resolveEnsVerified(name); } catch { addr = null; }
    if (!addr) continue; // forward+reverse must both match, otherwise no tag at all
    ens.push({ name, address: lower(addr) });
    entries.push({ address: lower(addr), prov: "ENS_VERIFIED", label: name, source: `ens:${name}` });
  }
  for (const f of args.docFields) if (f.kind === "address") entries.push({ address: lower(f.value), prov: "UNTRUSTED", source: f.source });
  return { entries, badChecksum, ens };
}

export interface ResolveResult { party: Party; matched: Tagged | null }

/** Resolve the model's `to`. Never returns a stronger tag than the code-built table allows. */
export function resolveTo(to: string | null, table: ProvenanceTable, contacts: Contact[]): ResolveResult | null {
  if (!to) return null;
  const ZERO = "0x0000000000000000000000000000000000000000" as Address;
  if (to.startsWith("contact:")) {
    const c = contacts.find((x) => x.id === to);
    if (!c) return { party: { address: ZERO, prov: "NO_MATCH" }, matched: null };
    const trusted = c.confirmed && c.prov !== "UNTRUSTED";
    const prov: Prov = trusted ? "ADDRESS_BOOK" : "UNTRUSTED";
    return { party: { address: lower(c.address), prov, label: c.label }, matched: { address: lower(c.address), prov, label: c.label, source: c.id } };
  }
  if (/^0x[0-9a-fA-F]{40}$/.test(to)) {
    const a = lower(to);
    const hits = table.entries.filter((e) => e.address === a);
    if (!hits.length) return { party: { address: a, prov: "NO_MATCH" }, matched: null };
    const best = hits.reduce((x, y) => (RANK[y.prov] > RANK[x.prov] ? y : x));
    const label = hits.find((h) => h.label && h.prov === best.prov)?.label ?? hits.find((h) => h.label)?.label;
    return { party: { address: a, prov: best.prov, ...(label ? { label } : {}) }, matched: best };
  }
  return { party: { address: ZERO, prov: "NO_MATCH" }, matched: null };
}
