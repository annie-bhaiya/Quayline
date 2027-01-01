// Stroke icons, built with DOM calls (no innerHTML). Decorative: aria-hidden; buttons that show only an icon carry aria-label.
const NS = "http://www.w3.org/2000/svg";
const ICONS = {
  layers: ["m12 3 9 5-9 5-9-5 9-5Z", "m3 12 9 5 9-5", "m3 16 9 5 9-5"],
  chat: ["M20 11a7 7 0 0 1-7 7H8l-4 3v-6a7 7 0 0 1-1-4 7 7 0 0 1 7-7h3a7 7 0 0 1 7 7Z", "M8 11h.01", "M12 11h.01", "M16 11h.01"],
  people: ["M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", "M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0Z", "M22 21v-2a4 4 0 0 0-4-4", "M16 3a4 4 0 0 1 0 8"],
  sliders: ["M4 7h5m4 0h7M4 17h10m4 0h2", "M9 4v6m9 4v6"],
  sun: ["M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z", "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19m0-14-1.5 1.5m-11 11L5 19"],
  moon: ["M20.5 15.5A8.5 8.5 0 0 1 8.5 3.5a8.6 8.6 0 1 0 12 12Z"],
  monitor: ["rect 3 4 18 13 2", "M8 21h8m-4-4v4"],
  receive: ["M12 5v14", "m5 12 7 7 7-7"],
  eth: ["m12 2 6 10-6 3-6-3 6-10Z", "m6 15 6 7 6-7m-6-5 6 2m-6-2-6 2"],
  dollar: ["M12 3v18m4-14H9a2.5 2.5 0 0 0 0 5h6a2.5 2.5 0 0 1 0 5H8"],
  spark: ["M12 2c.7 6.4 3.6 9.3 10 10-6.4.7-9.3 3.6-10 10-.7-6.4-3.6-9.3-10-10 6.4-.7 9.3-3.6 10-10Z"],
  pause: ["M9 5v14", "M15 5v14"],
  play: ["m8 5 11 7-11 7Z"],
  lock: ["rect 4 11 16 10 2", "M8 11V7a4 4 0 0 1 8 0v4"],
  clip: ["m21 12-8.5 8.5a5 5 0 0 1-7-7L14 5a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 8"],
  scan: ["M4 8V6a2 2 0 0 1 2-2h2", "M16 4h2a2 2 0 0 1 2 2v2", "M20 16v2a2 2 0 0 1-2 2h-2", "M8 20H6a2 2 0 0 1-2-2v-2", "M8 12h8"],
  x: ["M18 6 6 18", "M6 6l12 12"],
  open: ["M14 4h6v6", "M20 4 10 14", "M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"],
  refresh: ["M20 11a8 8 0 0 0-14.5-4.5L4 8", "M4 4v4h4", "M4 13a8 8 0 0 0 14.5 4.5L20 16", "M20 20v-4h-4"],
  check: ["M20 6 9 17l-5-5"],
  alert: ["M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0", "M12 9v4", "M12 17h.01"],
  chevron: ["m6 9 6 6 6-6"],
  clock: ["M12 7v5l3 2", "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0"],
  copy: ["rect 9 9 12 12 2", "M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"],
  plus: ["M12 5v14", "M5 12h14"],
  send: ["M12 19V5", "m5 12 7-7 7 7"],
  wallet: ["M19 7V5a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-4a2 2 0 0 0 0 4h4v2a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V6", "M17 15h.01"],
  undo: ["M9 14 4 9l5-5", "M4 9h11a5 5 0 0 1 0 10h-3"],
  trash: ["M3 6h18", "M8 6V4h8v2", "M19 6l-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6"],
  image: ["rect 3 3 18 18 2", "M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3", "m21 15-5-5L5 21"],
  gem: ["M6 3h12l4 6-10 12L2 9z", "M2 9h20", "M12 21 8 9l4-6 4 6z"],
  swap: ["M7 4v16", "m3 8 4-4 4 4", "M17 20V4", "m21 16-4 4-4-4"],
  shield: ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"],
  arrow: ["M5 12h14", "m13 6 6 6-6 6"],
  eye: ["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6"],
} as const;
export type IconName = keyof typeof ICONS;

export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "i");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ICONS[name]) {
    if (d.startsWith("rect ")) {
      const [x, y, w, h, r] = d.slice(5).split(" ");
      const rect = document.createElementNS(NS, "rect");
      rect.setAttribute("x", x!); rect.setAttribute("y", y!); rect.setAttribute("width", w!); rect.setAttribute("height", h!); rect.setAttribute("rx", r!);
      svg.append(rect);
    } else {
      const p = document.createElementNS(NS, "path");
      p.setAttribute("d", d);
      svg.append(p);
    }
  }
  return svg;
}
