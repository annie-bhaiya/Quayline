// A small element builder. Text always goes in as text nodes, never as HTML.
export type Kid = Node | string | number | null | undefined | false;
type Props = Record<string, unknown>;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props | null = null, ...kids: (Kid | Kid[])[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = String(v);
    else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    else if (k === "for") node.setAttribute("for", String(v));
    else if (k.startsWith("aria-") || k.startsWith("data-") || k === "role") node.setAttribute(k, v === true ? "true" : String(v));
    else if (k in node) (node as unknown as Props)[k] = v;
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  append(node, ...kids);
  return node;
}

export function append(parent: Element, ...kids: (Kid | Kid[])[]): void {
  for (const k of kids.flat()) {
    if (k === null || k === undefined || k === false) continue;
    parent.append(typeof k === "number" ? String(k) : k);
  }
}

export function clear(node: Element): void { node.replaceChildren(); }

let seq = 0;
/** Unique id for label/input pairs. */
export const uid = (p = "f"): string => `${p}-${++seq}`;
