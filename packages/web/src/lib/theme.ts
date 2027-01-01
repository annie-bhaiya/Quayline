import { el } from "./dom.ts";
import { mountDropdown } from "./dropdown.ts";
import { icon } from "./icons.ts";

type Preference = "system" | "light" | "dark";
const key = "quayline-theme";
const choices = {
  system: { label: "System", symbol: "monitor" },
  light: { label: "Light", symbol: "sun" },
  dark: { label: "Dark", symbol: "moon" },
} as const;

function read(value: string | null): Preference {
  return value === "light" || value === "dark" ? value : "system";
}

export function mountTheme() {
  const root = document.documentElement;
  const control = document.getElementById("theme-control")!;
  const name = el("span", { class: "theme-name" });
  const mark = el("span", { class: "theme-icon" });
  const trigger = el("button", { type: "button", class: "theme-trigger", "aria-haspopup": "menu",
    "aria-controls": "theme-options", "aria-expanded": "false" }, mark, name, icon("chevron"));
  const panel = el("div", { class: "dropdown-panel theme-options", id: "theme-options", role: "menu", "aria-label": "Color theme", hidden: true });
  control.append(trigger, panel);
  const close = mountDropdown(trigger, panel, "below", "end");
  const options = Object.entries(choices).map(([value, choice]) => {
    const button = el("button", { type: "button", class: "dropdown-item theme-option", role: "menuitemradio", tabIndex: -1, "aria-checked": "false" },
      el("span", { class: "dropdown-icon" }, icon(choice.symbol)), choice.label, icon("check"));
    button.addEventListener("click", () => change(read(value)));
    panel.append(button);
    return { value, button };
  });

  function apply(preference: Preference) {
    if (preference === "system") delete root.dataset.theme;
    else root.dataset.theme = preference;
    const choice = choices[preference];
    name.textContent = choice.label;
    trigger.setAttribute("aria-label", `Color theme: ${choice.label}`);
    mark.replaceChildren(icon(choice.symbol));
    for (const option of options) option.button.setAttribute("aria-checked", String(option.value === preference));
  }

  function change(preference: Preference) {
    close(true);
    if (read(root.dataset.theme ?? null) === preference) return;
    if (document.startViewTransition && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const bounds = trigger.getBoundingClientRect();
      root.style.setProperty("--theme-x", (bounds.left + bounds.width / 2) + "px");
      root.style.setProperty("--theme-y", (bounds.top + bounds.height / 2) + "px");
      document.startViewTransition(() => apply(preference));
    } else apply(preference);
    try { localStorage.setItem(key, preference); } catch { /* The theme still applies to this page. */ }
  }

  try { apply(read(localStorage.getItem(key))); } catch { apply("system"); }
  window.addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) apply(read(event.newValue));
  });
}
