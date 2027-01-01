// Names for the addresses and function selectors the app already knows, read from contracts/chain.json (the same file the
// orchestrator and the kernel use). Presentation only: an unknown address or selector is shown as its hex, never guessed.
import chain from "../../../../contracts/chain.json";

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const SEL = /^0x[0-9a-fA-F]{8}$/;
const addresses = new Map<string, string>();
const selectors = new Map<string, string>();

/** "SwapRouter02" -> "Swap router 02", "redeemDelegations" -> "redeem delegations", "permit_eip2612" -> "permit (EIP-2612)" */
function words(key: string): string {
  const m = key.match(/^(.*)_eip(\d+)$/i);
  const base = (m ? m[1]! : key).replace(/([a-z])([A-Z0-9])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").trim();
  const s = base[0]!.toUpperCase() + base.slice(1);
  return m ? `${s} (EIP-${m[2]})` : s;
}

function walk(o: unknown, key: string, group: string): void {
  if (typeof o === "string") {
    if (ADDR.test(o) && !/^0x0{40}$/i.test(o)) addresses.set(o.toLowerCase(), group ? `${words(key)} (${group})` : words(key));
    else if (SEL.test(o) && !selectors.has(o.toLowerCase())) selectors.set(o.toLowerCase(), key.replace(/_eip\d+$/i, ""));
    return;
  }
  if (Array.isArray(o)) { for (const v of o) walk(v, key, group); return; }
  if (o && typeof o === "object") {
    const rec = o as Record<string, unknown>;
    if (typeof rec.symbol === "string" && typeof rec.address === "string") { addresses.set(rec.address.toLowerCase(), `${rec.symbol} token`); return; }
    const g = key === "" ? "" : key === "uniswapV3" ? "Uniswap v3" : key === "delegation" ? "MetaMask delegation" : group;
    for (const [k, v] of Object.entries(rec)) walk(v, k, g);
  }
}
walk(chain, "", "");

/** A known contract's name, or null. Tokens the user added are named from their own policy list (`tokens`). */
export function contractName(address: string, tokens: readonly { symbol: string; address: string }[] = []): string | null {
  const t = tokens.find((x) => x.address.toLowerCase() === address.toLowerCase());
  if (t) return `${t.symbol} token`;
  return addresses.get(address.toLowerCase()) ?? null;
}

/** A known function's name ("transfer"), or null. */
export function selectorName(selector: string): string | null {
  return selectors.get(selector.toLowerCase()) ?? null;
}
