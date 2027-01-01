// Minimal ERC-7730 (clear signing, v1) renderer: decodes calldata with the descriptor's function
// signature and formats fields per the descriptor. Rendered ONLY from calldata + shipped descriptors.
import { decodeFunctionData, getAddress, parseAbiItem, toFunctionSelector, type AbiFunction } from "viem";
import { formatBase } from "../common/format.ts";
import usdc from "./erc7730/usdc-sepolia.json";
import dm from "./erc7730/delegation-manager-sepolia.json";

export interface Descriptor {
  context: { contract: { deployments: { chainId: number; address: string }[] } };
  metadata: { token?: { name: string; ticker: string; decimals: number } } & Record<string, unknown>;
  display: { formats: Record<string, FormatSpec> };
}
export interface FieldSpec { path: string; label: string; format?: string; params?: { tokenPath?: string } & Record<string, unknown> }
export interface FormatSpec { intent: string; fields: FieldSpec[]; required?: string[] }

export const DESCRIPTORS: Descriptor[] = [usdc as unknown as Descriptor, dm as unknown as Descriptor];

export interface RenderedField { label: string; value: string; raw: string }
export interface Rendered {
  intent: string;        // descriptor intent text
  summary: string;       // e.g. "Send 5 USDC to 0xAbC…"
  fields: RenderedField[];
  functionName: string;
  recipient?: string;    // checksummed address from the calldata, when the descriptor has an addressName field
}

export function findDescriptor(chainId: number, contract: string, descriptors = DESCRIPTORS): Descriptor | undefined {
  const c = contract.toLowerCase();
  return descriptors.find((d) => d.context.contract.deployments.some((x) => x.chainId === chainId && x.address.toLowerCase() === c));
}

function getPath(args: Record<string, unknown> | readonly unknown[], path: string): unknown {
  // viem decodes unnamed/named tuples as objects when named; top-level args is a positional array.
  const abiNames = path.split(".");
  return abiNames.reduce<unknown>((cur, k) => (cur as Record<string, unknown>)?.[k], args);
}

function fmtValue(v: unknown): string {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return `[${v.length} item${v.length === 1 ? "" : "s"}]`;
  if (typeof v === "string" && v.length > 74) return `${v.slice(0, 40)}…(${(v.length - 2) / 2} bytes)`;
  return String(v);
}

/** Render calldata for `contract` on `chainId`. Returns null if no descriptor/format matches the selector. */
export function renderCalldata(
  chainId: number, contract: string, data: string, descriptors: Descriptor[] = DESCRIPTORS,
): Rendered | null {
  const d = findDescriptor(chainId, contract, descriptors);
  if (!d || data.length < 10) return null;
  const selector = data.slice(0, 10).toLowerCase();
  for (const [sig, spec] of Object.entries(d.display.formats)) {
    const abi = parseAbiItem(`function ${sig}`) as AbiFunction;
    if (toFunctionSelector(abi).toLowerCase() !== selector) continue;
    let decoded: { functionName: string; args?: readonly unknown[] };
    try { decoded = decodeFunctionData({ abi: [abi], data: data as `0x${string}` }) as typeof decoded; } catch { return null; }
    // Name positional args by ABI input names so descriptor paths ("_to", "_delegation.delegate") resolve.
    const named: Record<string, unknown> = {};
    abi.inputs.forEach((inp, i) => { if (inp.name) named[inp.name] = decoded.args?.[i]; });

    const fields: RenderedField[] = [];
    let amountText: string | undefined, recipient: string | undefined;
    for (const f of spec.fields) {
      const raw = getPath(named, f.path);
      if (raw === undefined) return null;
      let value: string;
      if (f.format === "tokenAmount") {
        const tokenPath = f.params?.tokenPath;
        const decimals = d.metadata.token?.decimals, ticker = d.metadata.token?.ticker;
        if (tokenPath === "@.to" && decimals !== undefined && ticker) value = `${formatBase(raw as bigint, decimals)} ${ticker}`;
        else value = `${String(raw)} (token unknown, base units)`;
        amountText ??= value;
      } else if (f.format === "addressName" || f.format === "address") {
        value = getAddress(raw as string);
        if (f.path === "_to") recipient ??= value;
      } else value = fmtValue(raw);
      fields.push({ label: f.label, value, raw: fmtValue(raw) });
    }
    const summary = amountText && recipient ? `${spec.intent} ${amountText} to ${recipient}` : spec.intent;
    return { intent: spec.intent, summary, fields, functionName: decoded.functionName, recipient };
  }
  return null;
}
