/** A short signal travels along the header braid when the workspace changes. */
export function mountBraid() {
  const header = document.querySelector<HTMLElement>(".workspace-head, .surface-head")!;
  const ns = "http://www.w3.org/2000/svg";
  const braid = document.createElementNS(ns, "svg");
  braid.setAttribute("viewBox", "0 0 240 40");
  braid.setAttribute("aria-hidden", "true");
  braid.setAttribute("preserveAspectRatio", "none");
  braid.setAttribute("focusable", "false");
  braid.classList.add("header-braid");
  const lanes = [
    "M0 20H46C80 20 78 3 105 3S141 37 166 37S198 20 215 20H240",
    "M0 20H40C72 20 82 31 102 31S137 6 163 6S193 20 220 20H240",
    "M0 20H48C65 20 78 14 100 14S138 27 164 27S199 20 218 20H240",
  ];
  const pulses = lanes.map((curve, i) => {
    const wire = document.createElementNS(ns, "path");
    wire.setAttribute("d", curve);
    wire.setAttribute("pathLength", "100");
    wire.setAttribute("class", "wire lane-" + i);
    const pulse = wire.cloneNode() as SVGPathElement;
    pulse.classList.replace("wire", "pulse");
    braid.append(wire, pulse);
    return pulse;
  });
  header.firstElementChild!.after(braid);
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  function trace() {
    for (const [index, pulse] of pulses.entries()) {
      pulse.getAnimations().forEach(animation => animation.cancel());
      if (reduce.matches || document.hidden) continue;
      pulse.animate([{strokeDashoffset: "16", opacity: 1}, {strokeDashoffset: "-100", opacity: 1}],
        {duration: 950, delay: index * 75, easing: "cubic-bezier(.32,.04,.24,1)"});
    }
  }
  reduce.addEventListener("change", () => {
    if (reduce.matches) pulses.forEach(p => p.getAnimations().forEach(a => a.cancel()));
  });
  trace();
  return trace;
}
