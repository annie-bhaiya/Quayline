// V-045 Privacy setting "Look up my wallet history through Tor" (vault `history_via_tor`, default off). The wallet history and the NFT
// list come from Blockscout, the public Sepolia explorer: it learns which address is looked up and, unless this is on, your IP address.
// With it on and Tor not available, lookups are refused; they never fall back to a direct request.
import { el, uid } from "../../lib/dom.ts";
import type { Api, PolicyResponse } from "../../lib/proto.ts";

export const HISTORY_TOR_SETTING = "history_via_tor";

/** The one plain line on what Blockscout learns, for the current state. */
export function historyTorText(on: boolean, available: boolean): string {
  if (on && !available) return "On, but Tor isn't available in this start, so history lookups are refused (nothing is sent without Tor). Start the app with scripts/dev-stack.ts, or turn this off.";
  if (on) return "On: Blockscout learns which address is looked up, but sees a Tor address instead of your IP address. Lookups are slower, and refused if Tor can't connect.";
  return "Off: Blockscout learns which address is looked up and your IP address. It is asked only when you open the wallet history or the NFT list, or ask about them.";
}

export function historyTorSection(pr: PolicyResponse, api: Api, status: HTMLElement): HTMLElement {
  const id = uid("htor");
  const available = !!pr.tor?.available;
  const on = (pr.settings[HISTORY_TOR_SETTING] ?? "0") === "1";
  const state = el("p", { class: "small muted", "aria-live": "polite" }, historyTorText(on, available));
  const cb = el("input", { type: "checkbox", id, checked: on, disabled: !available && !on }) as HTMLInputElement;
  cb.addEventListener("change", async () => {
    state.textContent = cb.checked ? "Turning on (installing Tor first if needed)…" : "Turning off…";
    try { await api.setSetting(HISTORY_TOR_SETTING, cb.checked ? "1" : "0"); state.textContent = historyTorText(cb.checked, available); status.textContent = "Saved."; }
    catch (e) { cb.checked = !cb.checked; state.textContent = `Not changed: ${(e as Error).message}`; }
  });
  return el("section", { class: "section" }, el("h2", null, "Wallet history lookups"),
    el("div", { class: "panel" },
      el("div", { class: "check" }, cb, el("label", { for: id }, el("strong", null, "Look up my wallet history and NFTs through Tor"),
        el("span", null, "Your wallet's full on-chain history and its NFTs come from Blockscout, the public Sepolia explorer (your wallet gives websites no history)."))),
      state));
}
