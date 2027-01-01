// Whether this window can talk to the wallet service, and the gate that says so when it can't. One place decides between "not
// connected", "restarted" and "not running", so the three windows behave the same.
import { demo } from "./demo.ts";
import { createGate, type Gate } from "./gate.ts";
import { fragmentWithoutToken, parseFragment, type pairWindow } from "./proto.ts";

type WindowToken = ReturnType<typeof pairWindow>["token"];
type Which = Parameters<typeof createGate>[0];

export interface Connection {
  readonly gate: Gate;
  /** Pair if needed, then probe. Lifts the gate and calls `onUp` on success; shows the right gate otherwise. */
  check(): Promise<boolean>;
  /** A call elsewhere failed: 401 (key refused) or no answer at all. */
  fail(why: 401 | "offline"): void;
}

/** `probe` makes one authenticated request with the token and returns its HTTP status (it throws when nothing answers). */
export function connection(which: Which, token: WindowToken, probe: (t: string) => Promise<number>, onUp: () => void = () => {}): Connection {
  // Did this tab ever hold a key? Then a refusal means the stack was restarted, not that the tab was opened by hand.
  let hadKey = token.get() !== null;
  let up = false;
  const gate = createGate(which, () => c.check());

  const c: Connection = {
    gate,
    async check() {
      let t = token.get();
      if (!t) t = await token.askPeers();
      if (!t) { up = false; gate.show(hadKey ? "restarted" : "unpaired"); return false; }
      hadKey = true;
      let status: number;
      try { status = await probe(t); } catch { up = false; gate.show("offline"); return false; }
      if (status === 401) { token.reject(); up = false; gate.show("restarted"); return false; }
      gate.hide();
      if (!up) { up = true; onUp(); }
      return true;
    },
    fail(why) {
      if (why === 401) { token.reject(); up = false; gate.show(hadKey ? "restarted" : "unpaired"); }
      else if (gate.state === null) { up = false; gate.show("offline"); }
    },
  };
  // A new launcher link pasted into this tab only changes the fragment, so the page does not reload: take the key from it here.
  window.addEventListener("hashchange", () => {
    const f = parseFragment(location.hash);
    if (!f.token) return;
    if (!demo) token.set(f.token);
    try { history.replaceState(null, "", location.pathname + location.search + fragmentWithoutToken(f)); } catch { /* keep going */ }
    void c.check();
  });
  return c;
}
