// V-046: "add an NFT I own to my wallet" in the chat window. The card is drawn only from the orchestrator's verified answer (an
// ownership check on chain); "Add to wallet" runs only on the person's click and calls wallet_watchAsset through the wallet layer
// (packages/ui/common/nft.ts), which first checks that the wallet's account is the verified owner. The wallet shows its own prompt.
// The chosen wallet comes from EIP-6963 discovery, which this page may not have run yet (the picker lives on the Account page): it is
// run here first, once per page.
import { demo } from "../lib/demo.ts";
import { el, uid } from "../lib/dom.ts";
import { addToWallet, getEthereum, TOKEN_HEADER, walletName, type ChatResponse, type NftImport } from "../lib/proto.ts";
import { ensureWallets } from "../lib/wallet.ts";

export type NftImportResponse = ChatResponse & { nftImport?: NftImport };

/** The "Add to wallet" click: discovery, then wallet_watchAsset with the chosen wallet; the result in words naming that wallet. */
export async function addNftToWallet(x: NftImport, progress: (s: string) => void = () => {}): Promise<{ ok: boolean; added: boolean; text: string }> {
  await ensureWallets();   // shared with the Account and Limits pages: runs discovery once, never twice
  const name = walletName();
  progress(`Confirm in ${name}…`);
  if (demo) return { ok: true, added: false, text: "This NFT is a demo fixture." };
  const r = await addToWallet(getEthereum(), x, name);
  if (!r.ok) return { ok: false, added: false, text: r.reason };
  return r.added
    ? { ok: true, added: true, text: `Added. ${name} shows it under NFTs, if it can show NFTs (in MetaMask this is extension-only and experimental).` }
    : { ok: true, added: false, text: `${name} did not add it.` };
}

/** The verified NFT, with the one button that can call wallet_watchAsset. */
export function nftImportCard(x: NftImport): HTMLElement {
  const line = el("span", { class: "note-line", role: "status" });
  const add = el("button", { type: "button", class: "sign" }, "Add to wallet") as HTMLButtonElement;
  add.addEventListener("click", async () => {
    add.disabled = true; line.textContent = "Finding your wallet…";
    const r = await addNftToWallet(x, (s) => { line.textContent = s; });
    line.textContent = r.text;
    if (r.added) add.remove(); else add.disabled = false;
  });
  const row = (k: string, v: Node | string) => el("div", { class: "row", style: { gap: "8px", alignItems: "baseline" } }, el("span", { class: "small muted", style: { minWidth: "130px" } }, k), v);
  return el("div", { class: "expense panel" },
    el("div", { class: "row", style: { justifyContent: "space-between" } }, el("span", { class: "display" }, `NFT #${x.tokenId.length > 14 ? x.tokenId.slice(0, 12) + "…" : x.tokenId}`), el("span", { class: "small muted" }, x.standard === "ERC721" ? "ERC-721" : "ERC-1155")),
    row("Collection", el("span", { class: "mono wrap small" }, x.collection)),
    row("Token id", el("span", { class: "mono wrap small" }, x.tokenId)),
    x.balance ? row("You hold", x.balance) : null,
    row("Owner (checked on chain)", el("span", { class: "mono small" }, `${x.owner.slice(0, 8)}…${x.owner.slice(-6)}`)),
    row("Name the contract gives itself", x.name !== null ? el("span", null, el("q", null, x.name), x.symbol ? ` (${x.symbol})` : "", el("span", { class: "muted" }, ". Not verified.")) : "None"),
    el("p", { class: "small muted" }, x.nameNote, " Adding it only changes what your wallet displays: nothing is signed or sent."),
    el("div", { class: "acts" }, add, line));
}

/** A small form: collection + token id -> POST /api/nft/import-check (chat-window token) -> the card or the refusal. */
export function nftImportForm(base: string, token: () => string | null, show: (r: NftImportResponse) => void): HTMLElement {
  const cId = uid("nftc"), tId = uid("nftt");
  const coll = el("input", { id: cId, placeholder: "0x… collection contract", autocomplete: "off", spellcheck: false, style: { width: "100%" } }) as HTMLInputElement;
  const tok = el("input", { id: tId, placeholder: "42", inputMode: "numeric", autocomplete: "off", style: { width: "120px" } }) as HTMLInputElement;
  const btn = el("button", { type: "button", class: "sign" }, "Check I own it") as HTMLButtonElement;
  const note = el("span", { class: "note-line", role: "status" });
  btn.addEventListener("click", async () => {
    const collection = coll.value.trim(), tokenId = tok.value.trim().replace(/^#\s*/, "");
    if (!/^0x[0-9a-fA-F]{40}$/.test(collection)) { note.textContent = "The collection must be a full 0x address (42 characters)."; return; }
    if (!/^(0|[1-9][0-9]{0,77})$/.test(tokenId)) { note.textContent = "The token id must be a whole number, like 42."; return; }
    btn.disabled = true; note.textContent = "Checking on chain…";
    try {
      const res = await fetch(`${base}/api/nft/import-check`, { method: "POST", headers: { "content-type": "application/json", [TOKEN_HEADER]: token() ?? "" }, body: JSON.stringify({ collection, tokenId }) });
      const j = await res.json() as NftImportResponse & { error?: string };
      if (!res.ok) { note.textContent = `Not checked: ${j.error ?? res.status}`; return; }
      note.textContent = "";
      show(j);
    } catch (e) { note.textContent = `Not checked: ${(e as Error).message}`; }
    finally { btn.disabled = false; }
  });
  return el("div", { class: "expense panel" },
    el("div", { class: "text" }, "Show an NFT you own in your wallet. The app checks on chain that your account owns it first; nothing is signed or sent."),
    el("label", { class: "field", for: cId }, el("span", null, "Collection contract"), coll),
    el("label", { class: "field", for: tId }, el("span", null, "Token id"), tok),
    el("div", { class: "acts" }, btn, note));
}
