// Contacts import (Settings): paste lines of "name, address" (MetaMask's contact list copied by hand, a CSV export, a spreadsheet).
// Pure parsing here; each parsed line is then saved through the normal POST /api/contacts, so the server's rules (EIP-55 checksum,
// ENS forward + reverse check, label length) decide exactly as for one contact typed by hand. Nothing is guessed: a line that is
// not one name and one address is reported, not "fixed".

export type ParsedContact = { label: string; address: string } | { label: string; ensName: string };
export interface ImportParse { contacts: ParsedContact[]; errors: { line: number; reason: string }[] }

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ENS = /^([a-z0-9-]+\.)+eth$/i;
export const MAX_IMPORT_LINES = 200;

/** One contact per line: "name, address", "address, name", tab- or semicolon-separated; quotes stripped; a header line
 *  ("name,address", "label;address") and blank lines skipped. The same address twice in the paste is an error, not a merge. */
export function parseContactLines(text: string): ImportParse {
  const out: ImportParse = { contacts: [], errors: [] };
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_IMPORT_LINES) { out.errors.push({ line: MAX_IMPORT_LINES + 1, reason: `at most ${MAX_IMPORT_LINES} lines at once` }); }
  lines.slice(0, MAX_IMPORT_LINES).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const cells = line.split(/[,;\t]/).map((c) => c.trim().replace(/^["']|["']$/g, "").trim()).filter(Boolean);
    if (i === 0 && cells.some((c) => /^(name|label|address|addr|wallet)$/i.test(c)) && !cells.some((c) => ADDR.test(c) || ENS.test(c))) return;   // header
    const where = cells.filter((c) => ADDR.test(c) || ENS.test(c));
    const names = cells.filter((c) => !(ADDR.test(c) || ENS.test(c)));
    if (where.length !== 1) { out.errors.push({ line: i + 1, reason: where.length ? "more than one address" : "no 0x address or ENS name" }); return; }
    if (names.length !== 1) { out.errors.push({ line: i + 1, reason: names.length ? "more than one name" : "no name" }); return; }
    const label = names[0]!, at = where[0]!;
    if (label.length > 40) { out.errors.push({ line: i + 1, reason: "name longer than 40 characters" }); return; }
    const key = at.toLowerCase();
    if (seen.has(key)) { out.errors.push({ line: i + 1, reason: "this address is already on an earlier line" }); return; }
    seen.add(key);
    out.contacts.push(ADDR.test(at) ? { label, address: at } : { label, ensName: at.toLowerCase() });
  });
  return out;
}
