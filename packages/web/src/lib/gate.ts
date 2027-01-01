// The connection screen. A window that can't talk to the wallet service covers itself with one calm page that says what happened
// and what to do, instead of an error bar over a page that looks usable but isn't. It keeps retrying and lifts itself on success.
//
// Three cases:
//   unpaired   this tab never had its window key (opened by hand, or in another browser than the one the launcher used)
//   restarted  it had one and the wallet service refused it: the stack was restarted, so this tab is from the previous run
//   offline    nothing answers on the wallet service's port
// The key itself never comes from here: only from the launcher's link or another connected tab of the same window (V-014).
import { el } from "./dom.ts";
import { icon } from "./icons.ts";

export type GateState = "unpaired" | "restarted" | "offline";
type Which = "chat" | "approval" | "document";

const NAME: Record<Which, string> = { chat: "chat window", approval: "approval window", document: "document page" };

function copy(state: GateState, which: Which): { title: string; body: string; hint: string } {
  const name = NAME[which];
  switch (state) {
    case "offline":
      return { title: "Quayline isn't running", body: "Start it from a terminal in the project folder. This page reconnects by itself as soon as it's up.", hint: "Waiting for Quayline" };
    case "restarted":
      return { title: "Quayline was restarted", body: `This ${name} is from the previous run, so its key no longer works. Close this tab and use the new ones that opened, or start Quayline again.`, hint: "Looking for the new run" };
    default:
      return { title: `This ${name} isn't connected`, body: "Quayline opens its own windows when it starts, each with a private key. Use the tabs it opened, or start it again. If it opened them in another browser, use that one.", hint: "Looking for a connected tab" };
  }
}

export interface Gate {
  /** Cover the page (or update what the cover says). */
  show(state: GateState): void;
  /** Lift the cover. */
  hide(): void;
  readonly state: GateState | null;
}

/** `retry` runs every few seconds while the cover is up; it returns true once the window works again (the caller then hides it). */
export function createGate(which: Which, retry: () => Promise<boolean>): Gate {
  let state: GateState | null = null;
  let timer: number | undefined;
  let retrying = false;
  const title = el("h1", { class: "display" });
  const body = el("p");
  const hint = el("span");
  const again = el("button", { type: "button" }, icon("refresh"), "Try again") as HTMLButtonElement;
  const root = el("dialog", { class: "gate", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "gate-title", "aria-describedby": "gate-message" },
    el("div", { class: "gate-card" },
      el("div", { class: "gate-mark" }, icon("lock")),
      title,
      body,
      el("div", { class: "gate-cmd" }, el("span", { class: "muted" }, "In a terminal:"), el("code", null, "make demo")),
      el("div", { class: "gate-foot" }, el("span", { class: "gate-wait" }, el("span", { class: "spin" }), hint), again),
      el("p", { class: "gate-why" }, "For your safety, nothing else can connect this window: not the chat, not an agent, not a web page.")));
  title.id = "gate-title";
  body.id = "gate-message";
  root.addEventListener("cancel", (event) => event.preventDefault());
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    event.preventDefault();
    again.focus();
  });

  const tryNow = async () => {
    if (retrying) return;
    retrying = true;
    again.setAttribute("aria-disabled", "true");
    try { await retry(); } catch { /* still down */ } finally {
      retrying = false;
      again.removeAttribute("aria-disabled");
    }
  };
  again.addEventListener("click", () => void tryNow());

  const g: Gate = {
    show(s) {
      if (!root.isConnected) document.body.append(root);
      const c = copy(s, which);
      title.textContent = c.title; body.textContent = c.body; hint.textContent = c.hint;
      if (state === null) {
        root.showModal();
        again.focus();
        timer = window.setInterval(() => void tryNow(), 2500);
      }
      state = s;
    },
    hide() {
      if (state === null) return;
      state = null;
      root.close();
      if (document.activeElement === document.body) {
        const main = document.querySelector("main");
        if (main) {
          if (!main.hasAttribute("tabindex")) main.tabIndex = -1;
          main.focus();
        }
      }
      window.clearInterval(timer);
    },
    get state() { return state; },
  };
  return g;
}
