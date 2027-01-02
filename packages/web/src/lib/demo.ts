import { parseFragment, pairWindow, WindowToken } from "../../../ui/common/pairing.ts";
import { el } from "./dom.ts";

declare const __QUAYLINE_DEMO__: boolean;
export const demo = typeof __QUAYLINE_DEMO__ !== "undefined" && __QUAYLINE_DEMO__;

/** The fixture token stays in memory and is never shared with real wallet tabs. */
export function pairAppWindow(): ReturnType<typeof pairWindow> {
  if (!demo) {
    const user = document.getElementById('cloud') && sessionStorage.getItem('quayline.chatUser');
    return user ? pairWindow(window, 'quayline-chat-' + user) : pairWindow();
  }
  const token = new WindowToken();
  token.set("demo".repeat(10) + "000");
  return { token, focus: parseFragment(location.hash).focus };
}

export function markDemo() {
  if (!demo) return;
  const header = document.querySelector(".workspace-head, .surface-head");
  header?.querySelector(".workspace-tools, .surface-tools")?.prepend(el("span", { class: "demo-mark" }, "Demo"));
}
