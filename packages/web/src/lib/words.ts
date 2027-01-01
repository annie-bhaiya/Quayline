// The amount written out, cheque style, so a wrong figure cannot hide: "5" USDC -> "Five USDC exactly", "12.5" -> "Twelve and 50/100 USDC".
// Pure. Only for amounts a person can read at a glance: up to 2 decimals and below one trillion. Anything else returns null and the
// cheque says "check the figures" instead of inventing a long phrase nobody reads.

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen",
  "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES: [bigint, string][] = [[1_000_000_000n, "billion"], [1_000_000n, "million"], [1_000n, "thousand"]];

function under1000(n: number): string {
  const parts: string[] = [];
  if (n >= 100) { parts.push(`${ONES[Math.floor(n / 100)]} hundred`); n %= 100; }
  if (n >= 20) { parts.push(n % 10 ? `${TENS[Math.floor(n / 10)]}-${ONES[n % 10]}` : TENS[Math.floor(n / 10)]!); }
  else if (n > 0 || parts.length === 0) parts.push(ONES[n]!);
  return parts.join(" ");
}

/** Whole number in words ("1203" -> "one thousand two hundred three"). */
export function integerWords(n: bigint): string {
  if (n === 0n) return "zero";
  const out: string[] = [];
  let rest = n;
  for (const [size, name] of SCALES) {
    if (rest >= size) { out.push(`${under1000(Number(rest / size))} ${name}`); rest %= size; }
  }
  if (rest > 0n) out.push(under1000(Number(rest)));
  return out.join(" ");
}

/** "Five USDC exactly" / "Twelve and 50/100 USDC" / "Zero and 01/100 ETH", or null when the amount is not a plain decimal with at most
 *  2 decimals below 1e12 (then show the figures only). */
export function amountInWords(amount: string, token: string): string | null {
  const m = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!m) return null;
  const whole = BigInt(m[1]!);
  const cents = (m[2] ?? "").padEnd(2, "0");
  const w = integerWords(whole);
  const head = w[0]!.toUpperCase() + w.slice(1);
  return cents === "00" || cents === "" ? `${head} ${token} exactly` : `${head} and ${cents}/100 ${token}`;
}

/** Figures as written on the cheque: up to 2 decimals are padded to 2 ("5" -> "5.00"); longer amounts are shown exactly, never rounded. */
export function chequeFigures(amount: string): string {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim());
  return m ? `${m[1]}.${(m[2] ?? "").padEnd(2, "0")}` : amount.trim();
}

/** Split "5 USDC" / "20.00 USDC" into figures and unit (the orchestrator sends both forms). */
export function splitAmount(s: string, token?: string): { figures: string; unit: string } {
  const t = s.trim();
  const m = /^([\d.,]+)\s*([A-Za-z][A-Za-z0-9.]*)?$/.exec(t);
  if (!m) return { figures: t, unit: token ?? "" };
  return { figures: m[1]!, unit: m[2] ?? token ?? "" };
}
