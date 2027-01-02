/** Canonical decimal string: "05.50" -> "5.5", "5.0" -> "5". Returns null when not a plain decimal. */
export function normalizeDecimal(s: string): string | null {
  const t = s.trim();
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(t)) return null;
  let [i = "0", f = ""] = t.split(".");
  i = i.replace(/^0+(?=\d)/, "") || "0";
  f = f.replace(/0+$/, "");
  return f ? `${i}.${f}` : i;
}
