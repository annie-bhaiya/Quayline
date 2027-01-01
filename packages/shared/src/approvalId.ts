// Reference implementation of contracts/approval-id.md (TS side). The C++ kernel is authoritative at
// runtime; this exists for golden-vector parity tests and for the approval UI to display/compare ids.
import { createHash } from "node:crypto";
import canonicalize from "canonicalize";
import { serializeTransaction, type Hex as VHex } from "viem";
import type { ResolvedIntent, SimDiff, Tx, Hex } from "./types.ts";

const sha256 = (b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest());
const toHex = (b: Uint8Array) => ("0x" + Buffer.from(b).toString("hex")) as Hex;
const fromHex = (h: string) => new Uint8Array(Buffer.from(h.slice(2), "hex"));
const utf8 = (s: string) => new TextEncoder().encode(s);

export function stripLabels<T>(v: T): T {
  if (Array.isArray(v)) return v.map(stripLabels) as T;
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (k !== "label") o[k] = stripLabels(x);
    return o as T;
  }
  return v;
}

export function canonicalIntent(i: ResolvedIntent): string { return canonicalize(stripLabels(i))!; }

export function txPayload(tx: Tx): Hex {
  return serializeTransaction({
    type: "eip1559", chainId: tx.chainId, nonce: Number(tx.nonce),
    maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas), maxFeePerGas: BigInt(tx.maxFeePerGas),
    gas: BigInt(tx.gas), to: tx.to as VHex, value: BigInt(tx.value), data: tx.data as VHex, accessList: [],
  }) as Hex;
}

export function diffHash(d: SimDiff | null | undefined): Hex {
  if (!d) return toHex(new Uint8Array(32));
  const { blockNumber: _ignored, ...rest } = d;
  return toHex(sha256(utf8(canonicalize(rest)!)));
}

export function be64(n: bigint): Uint8Array { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n); return b; }

export function computeApprovalId(p: { intent: ResolvedIntent; tx?: Tx; payloadDigest?: Hex; simDiff?: SimDiff | null; expiry: string }): Hex {
  const payload = p.tx ? txPayload(p.tx) : p.payloadDigest;
  if (!payload) throw new Error("approvalId needs tx or payloadDigest");
  const parts = [utf8(canonicalIntent(p.intent)), fromHex(payload), fromHex(diffHash(p.simDiff)), be64(BigInt(p.expiry))];
  const all = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0; for (const x of parts) { all.set(x, o); o += x.length; }
  return toHex(sha256(all));
}
