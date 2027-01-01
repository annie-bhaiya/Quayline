// Generates contracts/vectors/approval_id.json — the golden vectors both TS and C++ must reproduce.
// Run: npx tsx contracts/gen-vectors.ts
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import canonicalize from "canonicalize";
import { serializeTransaction, hashMessage, type Hex } from "viem";

const sha256 = (b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest());
const hex = (b: Uint8Array) => "0x" + Buffer.from(b).toString("hex");
const fromHex = (h: string) => new Uint8Array(Buffer.from(h.slice(2), "hex"));
const utf8 = (s: string) => new TextEncoder().encode(s);

function stripLabels(v: any): any {
  if (Array.isArray(v)) return v.map(stripLabels);
  if (v && typeof v === "object") {
    const o: any = {};
    for (const [k, x] of Object.entries(v)) if (k !== "label") o[k] = stripLabels(x);
    return o;
  }
  return v;
}
function be64(n: bigint) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n); return b; }

type Tx = { chainId: number; nonce: string; maxPriorityFeePerGas: string; maxFeePerGas: string; gas: string; to: string; value: string; data: string };

function payloadFromTx(tx: Tx): string {
  return serializeTransaction({
    type: "eip1559", chainId: tx.chainId, nonce: Number(tx.nonce),
    maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas), maxFeePerGas: BigInt(tx.maxFeePerGas),
    gas: BigInt(tx.gas), to: tx.to as Hex, value: BigInt(tx.value), data: tx.data as Hex, accessList: [],
  });
}

function compute(intent: any, payloadHex: string, simDiff: any | null, expiry: string) {
  const canonicalIntent = canonicalize(stripLabels(intent))!;
  let diffHash = new Uint8Array(32);
  let canonicalDiff: string | null = null;
  if (simDiff) {
    const { blockNumber, ...rest } = simDiff;
    canonicalDiff = canonicalize(rest)!;
    diffHash = sha256(utf8(canonicalDiff));
  }
  const parts = [utf8(canonicalIntent), fromHex(payloadHex), diffHash, be64(BigInt(expiry))];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  return { canonicalIntent, canonicalDiff, payloadHex, diffHashHex: hex(diffHash), expiryHex: hex(be64(BigInt(expiry))), approvalId: hex(sha256(all)) };
}

const ME = "0x8ba1f109551bd432803012645ac136ddd64dba72";
const ALICE = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const USDC = { symbol: "USDC", address: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", decimals: 6 };
const ETH = { symbol: "ETH", address: "0x0000000000000000000000000000000000000000", decimals: 18 };
const transferData = (to: string, amt: bigint) =>
  "0xa9059cbb" + to.slice(2).padStart(64, "0") + amt.toString(16).padStart(64, "0");

const cases: any[] = [];
function txCase(name: string, intent: any, tx: Tx, simDiff: any | null, expiry: string) {
  const payloadHex = payloadFromTx(tx);
  cases.push({ name, input: { intent, tx, simDiff, expiry }, expected: compute(intent, payloadHex, simDiff, expiry) });
}
function digestCase(name: string, intent: any, digest: string, expiry: string) {
  cases.push({ name, input: { intent, payloadDigest: digest, simDiff: null, expiry }, expected: compute(intent, digest, null, expiry) });
}

const usdcIntent = { action: "transfer", chainId: 11155111, from: ME, token: USDC, to: { address: ALICE, prov: "ADDRESS_BOOK", label: "Alice" }, amount: "5000000" };
const usdcTx: Tx = { chainId: 11155111, nonce: "7", maxPriorityFeePerGas: "1000000000", maxFeePerGas: "3000000000", gas: "65000", to: USDC.address, value: "0", data: transferData(ALICE, 5000000n) };
const usdcDiff = { blockNumber: "12089000", reverted: false, ethTransfers: [], erc20Transfers: [{ token: USDC.address, from: ME, to: ALICE, amount: "5000000" }], approvals: [], codeChanges: [], unknownEvents: [] };
txCase("usdc_transfer_alice_5", usdcIntent, usdcTx, usdcDiff, "1795000120");
txCase("usdc_transfer_label_ignored", { ...usdcIntent, to: { ...usdcIntent.to, label: "Mallory" } }, usdcTx, usdcDiff, "1795000120");
txCase("usdc_transfer_blocknumber_ignored", usdcIntent, usdcTx, { ...usdcDiff, blockNumber: "12089999" }, "1795000120");
txCase("usdc_transfer_nonce_0", usdcIntent, { ...usdcTx, nonce: "0" }, usdcDiff, "1795000120");
txCase("usdc_transfer_expiry_changed", usdcIntent, usdcTx, usdcDiff, "1795000121");
txCase("usdc_transfer_diff_extra_approval", usdcIntent, usdcTx, { ...usdcDiff, approvals: [{ token: USDC.address, owner: ME, spender: ALICE, amount: "1", kind: "erc20" }] }, "1795000120");

const ethIntent = { action: "transfer", chainId: 11155111, from: ME, token: ETH, to: { address: ALICE, prov: "USER_TYPED" }, amount: "50000000000000000" };
const ethTx: Tx = { chainId: 11155111, nonce: "0", maxPriorityFeePerGas: "0", maxFeePerGas: "2000000000", gas: "21000", to: ALICE, value: "50000000000000000", data: "0x" };
const ethDiff = { blockNumber: "12089000", reverted: false, ethTransfers: [{ from: ME, to: ALICE, amount: "50000000000000000" }], erc20Transfers: [], approvals: [], codeChanges: [], unknownEvents: [] };
txCase("eth_transfer_user_typed", ethIntent, ethTx, ethDiff, "1795000000");
txCase("eth_transfer_untrusted_prov", { ...ethIntent, to: { address: ALICE, prov: "UNTRUSTED", label: "invoice payee" } }, ethTx, ethDiff, "1795000000");
txCase("eth_transfer_big_values", { ...ethIntent, amount: "123456789012345678901234567890" },
  { ...ethTx, nonce: "9007199254740991", value: "123456789012345678901234567890", maxFeePerGas: "340282366920938463463374607431768211455", gas: "30000000" },
  { ...ethDiff, ethTransfers: [{ from: ME, to: ALICE, amount: "123456789012345678901234567890" }] }, "18446744073709551615");

const siweMsg = "app.example wants you to sign in with your Ethereum account:\n0x8bA1f109551bD432803012645Ac136ddd64DBA72\n\nSign in\n\nURI: https://app.example\nVersion: 1\nChain ID: 11155111\nNonce: abcd1234efgh\nIssued At: 2026-11-08T14:00:00Z\nExpiration Time: 2026-11-08T14:10:00Z";
digestCase("siwe_login", { action: "siwe", chainId: 11155111, from: ME, siwe: { message: siweMsg, origin: "https://app.example" } }, hashMessage(siweMsg), "1795000300");
digestCase("grant_allowance_weekly", { action: "grant_allowance", chainId: 11155111, from: ME, token: USDC, to: { address: ALICE, prov: "ADDRESS_BOOK", label: "Podcast" }, amount: "10000000", periodSeconds: "604800", expiry: "1797600000" },
  "0x" + "ab".repeat(32), "1795000300");

// V-046 nft_transfer: ERC-721 safeTransferFrom(from, to, tokenId) on the collection, value 0. The contract's name() is a label (not hashed).
const COLL = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const safeTransferData = (from: string, to: string, id: bigint) =>
  "0x42842e0e" + from.slice(2).padStart(64, "0") + to.slice(2).padStart(64, "0") + id.toString(16).padStart(64, "0");
const nftIntent = { action: "nft_transfer", chainId: 11155111, from: ME, to: { address: ALICE, prov: "ADDRESS_BOOK", label: "Alice" }, nft: { collection: COLL, tokenId: "42", standard: "erc721", label: "Test Apes" } };
const nftTx: Tx = { chainId: 11155111, nonce: "8", maxPriorityFeePerGas: "1000000000", maxFeePerGas: "3000000000", gas: "90000", to: COLL, value: "0", data: safeTransferData(ME, ALICE, 42n) };
const nftDiff = { blockNumber: "12089000", reverted: false, ethTransfers: [], erc20Transfers: [], approvals: [], codeChanges: [], unknownEvents: [], nftTransfers: [{ token: COLL, from: ME, to: ALICE, tokenId: "42", ownerAfter: ALICE }] };
txCase("nft_transfer_alice_42", nftIntent, nftTx, nftDiff, "1795000120");
txCase("nft_transfer_name_label_ignored", { ...nftIntent, nft: { ...nftIntent.nft, label: "Totally Different Name" } }, nftTx, nftDiff, "1795000120");
txCase("nft_transfer_oz4_approval_clear", nftIntent, nftTx, { ...nftDiff, approvals: [{ token: COLL, owner: ME, spender: ETH.address, amount: "42", kind: "erc721" }] }, "1795000120");
const BIG_ID = 2n ** 256n - 1n;
txCase("nft_transfer_max_token_id_untrusted", { ...nftIntent, to: { address: ALICE, prov: "UNTRUSTED" }, nft: { collection: COLL, tokenId: BIG_ID.toString(), standard: "erc721" } },
  { ...nftTx, data: safeTransferData(ME, ALICE, BIG_ID) }, { ...nftDiff, nftTransfers: [{ ...nftDiff.nftTransfers[0]!, tokenId: BIG_ID.toString() }] }, "1795000120");
// V-047 swaps: the swap terms are part of canonical(i); allowancesAfter (only on swap diffs) is part of diffHash. Appended, so every
// vector above stays byte-identical. Calldata as kernel/tests/data/swap_calldata.json (viem-encoded).
const ROUTER = "0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e", WETH = "0xfff9976782d46cc05630d1f6ebab18b2324d6b14", POOL500 = "0x3289680dd4d6c10bb19b899729cda5eef58aeff1";
const swapIntent = { action: "swap", chainId: 11155111, from: ME, token: ETH, amount: "10000000000000000",
  swap: { step: "swap", tokenOut: USDC, fee: 500, quotedOut: "318600000", minOut: "317007000", slippageBps: 50, deadline: "1795001200" } };
const swapData = "0x5ae401dc" + (1795001200n).toString(16).padStart(64, "0") + (64n).toString(16).padStart(64, "0") + "1".padStart(64, "0") + "20".padStart(64, "0") + "e4".padStart(64, "0")
  + "04e45aaf" + WETH.slice(2).padStart(64, "0") + USDC.address.slice(2).padStart(64, "0") + (500n).toString(16).padStart(64, "0") + ME.slice(2).padStart(64, "0")
  + (10n ** 16n).toString(16).padStart(64, "0") + (317007000n).toString(16).padStart(64, "0") + "0".padStart(64, "0") + "0".repeat(56);
const swapTx: Tx = { chainId: 11155111, nonce: "7", maxPriorityFeePerGas: "1000000000", maxFeePerGas: "3000000000", gas: "180000", to: ROUTER, value: "10000000000000000", data: swapData };
const swapDiff = { blockNumber: "12089000", reverted: false,
  ethTransfers: [{ from: ME, to: ROUTER, amount: "10000000000000000" }, { from: ROUTER, to: WETH, amount: "10000000000000000" }],
  erc20Transfers: [{ token: USDC.address, from: POOL500, to: ME, amount: "318100000" }, { token: WETH, from: ROUTER, to: POOL500, amount: "10000000000000000" }],
  approvals: [], codeChanges: [], unknownEvents: [{ address: WETH, topic0: "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c" }, { address: POOL500, topic0: "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67" }] };
txCase("swap_eth_to_usdc", swapIntent, swapTx, swapDiff, "1795000120");
const approveIntent = { action: "swap", chainId: 11155111, from: ME, token: USDC, amount: "30000000",
  swap: { step: "approve", tokenOut: ETH, fee: 3000, quotedOut: "942000000000000", minOut: "937290000000000", slippageBps: 50, deadline: "1795001200" } };
const approveTx: Tx = { chainId: 11155111, nonce: "8", maxPriorityFeePerGas: "1000000000", maxFeePerGas: "3000000000", gas: "60000", to: USDC.address,
  value: "0", data: "0x095ea7b3" + ROUTER.slice(2).padStart(64, "0") + (30000000n).toString(16).padStart(64, "0") };
const approveDiff = { blockNumber: "12089000", reverted: false, ethTransfers: [], erc20Transfers: [], codeChanges: [], unknownEvents: [],
  approvals: [{ token: USDC.address, owner: ME, spender: ROUTER, amount: "30000000", kind: "erc20" }],
  allowancesAfter: [{ token: USDC.address, owner: ME, spender: ROUTER, amount: "30000000" }] };
txCase("swap_step1_exact_approve_with_allowance_read", approveIntent, approveTx, approveDiff, "1795000120");

writeFileSync(new URL("./vectors/approval_id.json", import.meta.url), JSON.stringify({ version: 1, cases }, null, 2) + "\n");
console.log(`wrote ${cases.length} vectors`);
for (const c of cases) console.log(c.name, c.expected.approvalId);
