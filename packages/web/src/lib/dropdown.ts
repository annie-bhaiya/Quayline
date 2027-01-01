type Placement = "above" | "below";
type Alignment = "start" | "end";

export function mountDropdown(trigger: HTMLButtonElement, panel: HTMLElement, placement: Placement, alignment: Alignment) {
  const items = () => [...panel.querySelectorAll<HTMLButtonElement>('[role="menuitem"], [role="menuitemradio"]')];
  const viewport = window.visualViewport;

  function position() {
    if (panel.hidden) return;
    const gap = 8;
    const gutter = 12;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const width = viewport?.width ?? document.documentElement.clientWidth;
    const height = viewport?.height ?? document.documentElement.clientHeight;
    const anchor = trigger.getBoundingClientRect();
    if (anchor.bottom < top || anchor.top > top + height) {
      close();
      return;
    }

    panel.style.maxWidth = Math.max(0, width - gutter * 2) + "px";
    const above = Math.max(0, anchor.top - top - gutter - gap);
    const below = Math.max(0, top + height - anchor.bottom - gutter - gap);
    const needed = panel.scrollHeight + panel.offsetHeight - panel.clientHeight;
    const preferredRoom = placement === "above" ? above : below;
    const otherRoom = placement === "above" ? below : above;
    const useAbove = preferredRoom >= needed || preferredRoom >= otherRoom ? placement === "above" : placement === "below";
    panel.dataset.side = useAbove ? "above" : "below";
    panel.style.maxHeight = (useAbove ? above : below) + "px";
    const x = alignment === "end" ? anchor.right - panel.offsetWidth : anchor.left;
    panel.style.left = Math.max(left + gutter, Math.min(x, left + width - gutter - panel.offsetWidth)) + "px";
    panel.style.top = (useAbove ? anchor.top - gap - panel.offsetHeight : anchor.bottom + gap) + "px";
  }

  function close(restoreFocus = false) {
    if (panel.hidden) return;
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  function focusItem(item?: HTMLButtonElement) {
    item?.focus({ preventScroll: true });
    item?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  }

  function open(focus: "selected" | "first" | "last") {
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    position();
    const options = items();
    const selected = focus === "selected" ? options.find(item => item.getAttribute("aria-checked") === "true") : undefined;
    focusItem(selected ?? options.at(focus === "last" ? -1 : 0));
  }

  trigger.addEventListener("click", () => panel.hidden ? open("selected") : close(true));
  trigger.addEventListener("keydown", event => {
    if (event.key === "Escape" && !panel.hidden) { event.preventDefault(); close(true); }
    if (!trigger.hasAttribute("aria-haspopup") || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
    event.preventDefault();
    open(event.key === "ArrowUp" ? "last" : "first");
  });
  panel.addEventListener("keydown", event => {
    if (event.key === "Escape" || (event.key === "Tab" && event.shiftKey)) {
      event.preventDefault();
      close(true);
      return;
    }
    const options = items();
    if (!options.length) return;
    const current = options.findIndex(item => item === document.activeElement);
    let index: number;
    switch (event.key) {
      case "ArrowDown": index = (current + 1) % options.length; break;
      case "ArrowUp": index = (current + options.length - 1) % options.length; break;
      case "Home": index = 0; break;
      case "End": index = options.length - 1; break;
      default: return;
    }
    event.preventDefault();
    focusItem(options[index]);
  });

  function dismiss(event: Event) {
    if (event.target instanceof Node && !panel.contains(event.target) && !trigger.contains(event.target)) close();
  }
  document.addEventListener("pointerdown", dismiss);
  document.addEventListener("focusin", dismiss);
  window.addEventListener("resize", position);
  window.addEventListener("scroll", event => { if (event.target !== panel) position(); }, true);
  viewport?.addEventListener("resize", position);
  viewport?.addEventListener("scroll", position);
  return close;
}
