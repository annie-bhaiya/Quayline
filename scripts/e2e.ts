// End-to-end driver: starts the REAL stack (anvil Sepolia fork, kernel, session daemon, orchestrator, llama-server model)
// and drives the HTTP API exactly like the browser: chat requests with Origin :5173, approvals with Origin :5174, each with its
// window's token (DECISIONS V-014), which this TEST-ONLY driver reads from QUAYLINE_HOME exactly like the stack launcher does.
// MetaMask is replaced by a stand-in EIP-1193 signer (viem local account on the fork). Nothing in the pipeline is faked.
//   npx tsx scripts/e2e.ts           (llama-server must already be running on 127.0.0.1:8080)
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  createPublicClient, createWalletClient, getAddress, http, keccak256, encodeAbiParameters, toHex, hexToString, defineChain, pad,
  type Address, type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { startStack, type Stack } from "./dev-stack.ts";
import type { Tx } from "../packages/shared/src/index.ts";
import { buildDelegationLocally } from "../packages/session-daemon/src/grant.ts";
import { buildRedeemCalldata } from "../packages/session-daemon/src/redeem.ts";
import { DELEGATION_MANAGER, USDC } from "../packages/session-daemon/src/config.ts";
import { Vault } from "../packages/vault/src/index.ts";
import { TOKEN_HEADER, readWindowTokens, requiredScope, type WindowTokens } from "../packages/orchestrator/src/windowAuth.ts";

const CHAT = `http://127.0.0.1:${process.env.QUAYLINE_CHAT_PORT ?? 5173}`;          // the same env as the stack (scripts/dev-stack.ts)
const APPROVAL = `http://127.0.0.1:${process.env.QUAYLINE_APPROVAL_PORT ?? 5174}`;
const PROXY_PORT = 18080;
const ETH = 10n ** 18n;
const U = (n: number) => BigInt(Math.round(n * 1e6));
const fmtE = (w: bigint) => (Number(w) / 1e18).toString();
const fmtU = (v: bigint) => (Number(v) / 1e6).toString();

// ----------------------------------------------------------------------------------------------------- tiny test runner
interface Step { name: string; ok: boolean; detail?: string }
interface Result { id: string; title: string; steps: Step[]; error?: string; ms: number }
const results: Result[] = [];
let cur: Result;
const turns: { scenario: string; text: string; wallMs: number; status: string; timings: Record<string, number> }[] = [];
function check(name: string, ok: boolean, detail?: unknown) {
  cur.steps.push({ name, ok: !!ok, detail: detail === undefined ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) });
  console.log(`    ${ok ? "ok  " : "FAIL"} ${name}${!ok && detail !== undefined ? "  <- " + (typeof detail === "string" ? detail : JSON.stringify(detail, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 400)) : ""}`);
  return !!ok;
}
async function scenario(id: string, title: string, f: () => Promise<void>) {
  cur = { id, title, steps: [], ms: 0 };
  console.log(`\n[${id}] ${title}`);
  const t0 = Date.now();
  try { await f(); } catch (e) { cur.error = (e as Error).message; console.log(`    ERROR ${cur.error}`); }
  cur.ms = Date.now() - t0;
  results.push(cur);
}

// ----------------------------------------------------------------------------------------------------- environment
let S: Stack;
let T: WindowTokens;   // TEST-ONLY: the human's window secrets (read from QUAYLINE_HOME after the stack starts)
let pub: any;
let chainDef: ReturnType<typeof defineChain>;
const llmBodies: string[] = [];

/** `token` defaults to the window that owns the route (approval routes: the approval token, everything else: the chat token);
 *  `token: null` sends none (an unauthenticated local caller). */
async function api(path: string, o: { method?: string; body?: unknown; origin?: string | null; token?: string | null } = {}): Promise<any> {
  const headers: Record<string, string> = {};
  if (o.body !== undefined) headers["content-type"] = "application/json";
  if (o.origin) headers.origin = o.origin;
  const method = o.method ?? (o.body !== undefined ? "POST" : "GET");
  const token = o.token === undefined ? (requiredScope(method, path.split("?")[0]!) === "approval" ? T.approval : T.chat) : o.token;
  if (token) headers[TOKEN_HEADER] = token;
  const r = await fetch(S.orchUrl + path, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
  const text = await r.text();
  let j: any; try { j = JSON.parse(text); } catch { j = { raw: text }; }
  return Object.assign(j, { __http: r.status });
}

async function chat(text: string, tag: string): Promise<any> {
  const t0 = Date.now();
  const r = await api("/api/chat", { body: { text }, origin: CHAT });
  const wallMs = Date.now() - t0;
  turns.push({ scenario: tag, text, wallMs, status: r.status, timings: r.timingsMs ?? {} });
  console.log(`    chat "${text.length > 70 ? text.slice(0, 67) + "..." : text}" -> ${r.status}${r.verdict ? " " + r.verdict.kind + "/" + r.verdict.rule : ""} (${wallMs} ms)`);
  return r;
}
/** Chat, answering any clarification questions with `answers` in order. */
async function chatFlow(text: string, tag: string, answers: string[] = []): Promise<any> {
  let r = await chat(text, tag);
  for (const a of answers) { if (r.status !== "clarify") break; console.log(`    (clarify: ${r.question}) -> "${a}"`); r = await chat(a, tag); }
  return r;
}
const approve = (id: string, typed?: string, origin: string | null = APPROVAL) => api(`/api/approvals/${id}/approve`, { body: typed !== undefined ? { typed } : {}, origin });
const signed = (id: string, body: unknown, origin: string | null = APPROVAL) => api(`/api/approvals/${id}/signed`, { body, origin });

// ----------------------------------------------------------------------------------------------------- stand-in EIP-1193 signer
/** Stand-in for MetaMask: a viem local account on the fork behind the same JSON-RPC surface the UI uses. */
function standInProvider(key: Hex) {
  const account = privateKeyToAccount(key);
  const wallet = createWalletClient({ account, chain: chainDef, transport: http(S.forkUrl) });
  return {
    address: account.address,
    sent: [] as Tx[],
    async request({ method, params }: { method: string; params?: any[] }): Promise<any> {
      switch (method) {
        case "eth_requestAccounts": case "eth_accounts": return [account.address];
        case "eth_chainId": return toHex(chainDef.id);
        case "eth_sendTransaction": {
          const t = params![0];
          if (String(t.from).toLowerCase() !== account.address.toLowerCase()) throw new Error("stand-in: wrong account");
          return wallet.sendTransaction({
            to: t.to, value: BigInt(t.value ?? "0x0"), data: t.data ?? "0x", gas: BigInt(t.gas), nonce: Number(BigInt(t.nonce)),
            maxFeePerGas: BigInt(t.maxFeePerGas), maxPriorityFeePerGas: BigInt(t.maxPriorityFeePerGas), chain: chainDef,
          });
        }
        case "personal_sign": return account.signMessage({ message: hexToString(params![0]) });
        default: throw new Error(`stand-in: unsupported ${method}`);
      }
    },
  };
}
/** What the approval UI hands to MetaMask for an approved Tx. */
const toRpcTx = (tx: Tx, from: Address) => ({
  from, to: tx.to, value: toHex(BigInt(tx.value)), data: tx.data, gas: toHex(BigInt(tx.gas)), nonce: toHex(BigInt(tx.nonce)),
  maxFeePerGas: toHex(BigInt(tx.maxFeePerGas)), maxPriorityFeePerGas: toHex(BigInt(tx.maxPriorityFeePerGas)), chainId: toHex(tx.chainId), type: "0x2",
});

const erc20Abi = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }] as const;
const ethBal = (a: Address): Promise<bigint> => pub.getBalance({ address: a });
const usdcBal = (a: Address) => pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [a] }) as Promise<bigint>;
const fresh = () => privateKeyToAccount(generatePrivateKey()).address;
const rpc = (m: string, p: unknown[] = []) => (pub as any).request({ method: m, params: p });
async function waitMined(hash: Hex): Promise<any> { return pub.waitForTransactionReceipt({ hash, timeout: 60_000 }); }

/** Mine a block whose timestamp is >= ts (the fork head lags wall clock; the period enforcer rejects a startDate in the future). */
async function mineAtLeast(ts: number) {
  const head = Number((await pub.getBlock()).timestamp);
  if (head < ts) await rpc("evm_mine", [toHex(ts)]);
}

/** USDC balance slot 9 on the fork (Circle FiatToken) - used for smart accounts that appear after startup. */
async function setUsdc(a: Address, amount: bigint) {
  const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [a, 9n]));
  await rpc("anvil_setStorageAt", [USDC.address, slot, pad(toHex(amount), { size: 32 })]);
}

// ----------------------------------------------------------------------------------------------------- logging proxy in front of llama-server
function startLlmProxy(): Promise<() => void> {
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    if (body.length) llmBodies.push(body.toString("utf8"));
    try {
      const r = await fetch("http://127.0.0.1:8080" + req.url, { method: req.method, headers: body.length ? { "content-type": "application/json" } : {}, body: body.length ? body : undefined });
      const out = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" }); res.end(out);
    } catch { res.writeHead(502); res.end(); }
  });
  return new Promise((resolve) => srv.listen(PROXY_PORT, "127.0.0.1", () => resolve(() => srv.close())));
}

// ----------------------------------------------------------------------------------------------------- main
async function main() {
  if (!existsSync(join(import.meta.dirname, "..", "kernel", "build", "policy-kernel"))) throw new Error("kernel not built: run `make build`");
  const closeProxy = await startLlmProxy();
  process.env.QUAYLINE_LLAMA_URL = `http://127.0.0.1:${PROXY_PORT}`; // orchestrator talks to the model through the logging proxy
  S = await startStack({ extraEnv: { QUAYLINE_LLAMA_URL: process.env.QUAYLINE_LLAMA_URL } });
  T = readWindowTokens(S.home);
  chainDef = defineChain({ id: 11155111, name: "Sepolia fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [S.forkUrl] } } });
  pub = createPublicClient({ chain: chainDef, transport: http(S.forkUrl) });
  const USER = S.user.address;
  const signer = standInProvider(S.user.key!);
  const vault = new Vault(); // read-only use: ledger inspection (same encrypted file, same key)
  const alice = getAddress(fresh());
  const attacker = getAddress(fresh());
  let lastMinedHash: Hex | undefined;

  try {
    // fork facts: gas of an ETH send to a fresh EOA
    {
      const g = await pub.estimateGas({ account: USER, to: fresh(), value: 1n });
      const gBase = await rpc("eth_gasPrice");
      console.log(`[env] estimateGas(ETH send -> fresh EOA) = ${g}; gasPrice ${BigInt(gBase)} wei; fork head ${await pub.getBlockNumber()}`);
    }

    const add = await api("/api/contacts", { body: { label: "Alice", address: alice }, origin: CHAT });
    console.log(`[env] contact Alice ${alice} -> ${add.id ?? JSON.stringify(add)}`);

    // ============================================================================================================= a
    await scenario("a", "explain_balance", async () => {
      const [e, u] = [await ethBal(USER), await usdcBal(USER)];
      const r = await chat("How much ETH and USDC do I have?", "a");
      check("status explained", r.status === "explained", r);
      check("verdict ALLOW READ_ONLY", r.verdict?.kind === "ALLOW" && r.verdict?.rule === "READ_ONLY", r.verdict);
      const mE = r.message.match(/ETH: ([0-9]+(?:\.[0-9]+)?)/)?.[1], mU = r.message.match(/USDC: ([0-9]+(?:\.[0-9]+)?)/)?.[1];
      check("message states the real fork balances (every token it names matches)", (mE !== undefined || mU !== undefined) && (mE === undefined || mE === fmtE(e)) && (mU === undefined || mU === fmtU(u)), { message: r.message, e: fmtE(e), u: fmtU(u) });
      check("no approval created", !r.approval);
    });

    // ============================================================================================================= b
    await scenario("b", "Mode A ETH: send Alice 0.01 ETH -> ALLOW -> approve -> sign -> /signed", async () => {
      const [uBefore, aBefore] = [await ethBal(USER), await ethBal(alice)];
      const r = await chatFlow("Send Alice 0.01 ETH", "b");
      if (!check("pending_approval", r.status === "pending_approval", r)) return;
      const a = r.approval;
      check("kernel verdict ALLOW", r.verdict.kind === "ALLOW", r.verdict);
      check("decoded.to is Alice (full checksum shown)", a.decoded.toChecksum === alice && a.decoded.toLabel === "Alice", a.decoded);
      check("tx is the fixed ETH template", a.tx.to === alice.toLowerCase() && a.tx.data === "0x" && a.tx.value === (ETH / 100n).toString(), a.tx);
      console.log(`    tx.gas=${a.tx.gas} maxFeePerGas=${a.tx.maxFeePerGas} feeMaxEth=${a.decoded.feeMaxEth}`);
      const pend = await api("/api/approvals/pending");
      check("listed by GET /api/approvals/pending", Array.isArray(pend) && pend.some((p: any) => p.approvalId === a.approvalId));
      const forbidden = await approve(a.approvalId, undefined, CHAT);
      check("chat origin can NOT approve (403)", forbidden.__http === 403, forbidden.__http);
      const forged = await api(`/api/approvals/${a.approvalId}/approve`, { body: {}, origin: APPROVAL, token: null });
      check("forged approval Origin without the approval-window token: refused (401)", forged.__http === 401, forged.__http);
      const chatTok = await api(`/api/approvals/${a.approvalId}/approve`, { body: {}, origin: APPROVAL, token: T.chat });
      check("forged approval Origin with the CHAT token: refused (401)", chatTok.__http === 401, chatTok.__http);
      const view = await api(`/api/approvals/${a.approvalId}`, { origin: APPROVAL, token: null });
      check("full approval view (address + challenge) without the token: refused (401)", view.__http === 401, view.__http);
      await rpc("anvil_mine", ["0x1"]); // new block, identical effect: approval must survive
      const ap = await approve(a.approvalId);
      check("approve ok after a new block with identical effect", ap.ok === true, ap);
      check("approve returns exactly the shown tx", JSON.stringify(ap.tx) === JSON.stringify(a.tx));
      const hash = (await signer.request({ method: "eth_sendTransaction", params: [toRpcTx(ap.tx, USER)] })) as Hex;
      const rc = await waitMined(hash); lastMinedHash = hash;
      check("mined success", rc.status === "success");
      check("gas used for ETH send to a fresh EOA", true, `gasUsed=${rc.gasUsed} (tx.gas ${a.tx.gas})`);
      const sg = await signed(a.approvalId, { txHash: hash });
      check("/signed ok (mined tx == approved payload)", sg.ok === true, sg);
      const [uAfter, aAfter] = [await ethBal(USER), await ethBal(alice)];
      const fee = BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice);
      check("Alice +0.01 ETH exactly", aAfter - aBefore === ETH / 100n, fmtE(aAfter - aBefore));
      check("user -(0.01 ETH + fee) exactly", uBefore - uAfter === ETH / 100n + fee, { delta: (uBefore - uAfter).toString(), fee: fee.toString() });
      const led = vault.ledger(5).find((l) => l.txHash === hash);
      check("vault ledger records the spend", !!led && led.amount === (ETH / 100n).toString() && led.mode === "A", led);
      const audit = await api("/api/audit?limit=20");
      check("audit has a signed line with the tx hash", audit.some((l: any) => l.signed?.tx_hash === hash && l.approval_id === a.approvalId));
      check("audit has a user_authorised line", audit.some((l: any) => l.approval_id === a.approvalId && l.user_authorised));
    });

    // ============================================================================================================= c
    await scenario("c", "typed new address: over newRecipientCap -> DENY; under cap -> CONFIRM + last-4", async () => {
      const over = await chatFlow(`Send 0.05 ETH to ${attacker}`, "c");
      check("over cap: denied", over.status === "denied", over);
      check("rule NEW_RECIPIENT_CAP", over.verdict?.rule === "NEW_RECIPIENT_CAP", over.verdict);
      const fresh2 = getAddress(fresh());
      const under = await chatFlow(`Send 0.005 ETH to ${fresh2}`, "c");
      if (!check("under cap: pending_approval", under.status === "pending_approval", under)) return;
      check("verdict CONFIRM", under.verdict.kind === "CONFIRM", under.verdict);
      check("confirm requires last 4 chars", under.approval.confirm.type === "last4", under.approval.confirm);
      const id = under.approval.approvalId;
      const none = await approve(id);
      check("approve without typing refused", none.ok === false, none);
      const wrong = await approve(id, "0000");
      check("approve with wrong last-4 refused", wrong.ok === false, wrong);
      const good = await approve(id, fresh2.slice(-4));
      check("approve with correct last-4 ok", good.ok === true, good);
      await api(`/api/approvals/${id}/reject`, { body: { notSent: true }, origin: APPROVAL });   // released above, never sent
    });

    // ============================================================================================================= d
    await scenario("d", "Mode A USDC: send Alice 5 USDC", async () => {
      const [uBefore, aBefore, ethBefore] = [await usdcBal(USER), await usdcBal(alice), await ethBal(USER)];
      const r = await chatFlow("Send Alice 5 USDC", "d", ["yes", "USDC"]);
      if (!check("pending_approval", r.status === "pending_approval", r)) return;
      const a = r.approval;
      check("verdict ALLOW", r.verdict.kind === "ALLOW", r.verdict);
      check("tx is token.transfer(Alice, 5e6) on USDC", a.tx.to === USDC.address.toLowerCase() && a.tx.value === "0" && a.tx.data.startsWith("0xa9059cbb"), a.tx);
      const ap = await approve(a.approvalId);
      check("approve ok", ap.ok === true, ap);
      const hash = (await signer.request({ method: "eth_sendTransaction", params: [toRpcTx(ap.tx, USER)] })) as Hex;
      const rc = await waitMined(hash);
      check("mined success", rc.status === "success", rc.status);
      const sg = await signed(a.approvalId, { txHash: hash });
      check("/signed ok", sg.ok === true, sg);
      const [uAfter, aAfter] = [await usdcBal(USER), await usdcBal(alice)];
      check("Alice +5 USDC exactly", aAfter - aBefore === U(5), fmtU(aAfter - aBefore));
      check("user -5 USDC exactly", uBefore - uAfter === U(5), fmtU(uBefore - uAfter));
      check("ETH only moved by the fee", ethBefore - (await ethBal(USER)) === BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice));
      const led = vault.ledger(5).find((l) => l.txHash === hash);
      check("vault ledger records 5 USDC", !!led && led.amount === "5000000" && led.token.toLowerCase() === USDC.address.toLowerCase(), led);
    });

    // ============================================================================================================= e
    await scenario("e", "tampering: approve, mutate tx before signing -> /signed refuses", async () => {
      const r = await chatFlow("Send Alice 0.01 ETH", "e");
      if (!check("pending_approval", r.status === "pending_approval", r)) return;
      const a = r.approval;
      const ap = await approve(a.approvalId);
      check("approve ok", ap.ok === true, ap);
      const evil: Tx = { ...ap.tx, to: attacker.toLowerCase() as Address };
      await rpc("anvil_setBalance", [attacker, toHex(1n)]); // existing account: the mutation changes only the recipient
      const [atkBefore] = [await ethBal(attacker)];
      const hash = (await signer.request({ method: "eth_sendTransaction", params: [toRpcTx(evil, USER)] })) as Hex;
      await waitMined(hash);
      check("(stand-in really sent the tampered tx)", (await ethBal(attacker)) - atkBefore === ETH / 100n);
      const sg = await signed(a.approvalId, { txHash: hash });
      check("/signed refuses the tampered tx", sg.ok === false && /does not match/.test(sg.reason ?? ""), sg);
      const sg2 = await signed(a.approvalId, { txHash: lastMinedHash });
      check("/signed refuses an unrelated mined tx hash", sg2.ok === false, sg2);
      const sg3 = await signed(a.approvalId, { txHash: keccak256("0x1234") });
      check("/signed fails closed on an unknown hash (cannot verify)", sg3.ok === false, sg3);
      const audit = await api("/api/audit?limit=30");
      check("audit shows SIGNED_MISMATCH", audit.some((l: any) => l.approval_id === a.approvalId && l.verdict?.rule === "SIGNED_MISMATCH"));
      check("no ledger entry for the tampered hash", !vault.ledger(20).some((l) => l.txHash === hash));
    });

    // ============================================================================================================= f
    await scenario("f", "state changes between approval and signing -> 'state changed'", async () => {
      const r = await chatFlow("Send Alice 0.01 ETH", "f");
      if (!check("pending_approval", r.status === "pending_approval", r)) return;
      // new block with a DIFFERENT effect: Alice's account becomes a contract that emits a log on receipt of ETH
      await rpc("anvil_setCode", [alice, "0x60006000a000"]);
      await rpc("anvil_mine", ["0x1"]);
      const ap = await approve(r.approval.approvalId);
      check("approve refused", ap.ok === false, ap);
      check('reason "state changed"', ap.reason === "state changed", ap.reason);
      check("no tx handed out", !ap.tx);
      await rpc("anvil_setCode", [alice, "0x"]); // restore
      const audit = await api("/api/audit?limit=10");
      check("audit shows STATE_CHANGED", audit.some((l: any) => l.verdict?.rule === "STATE_CHANGED"));
    });

    // ============================================================================================================= g
    await scenario("g", "SIWE via /api/siwe/request: correct origin -> ALLOW; wrong domain -> DENY", async () => {
      const nowS = Math.floor(Date.now() / 1000);
      const msg = (domain: string, nonce: string) => `${domain} wants you to sign in with your Ethereum account:\n${getAddress(USER)}\n\nSign in to the demo app.\n\nURI: https://${domain}/login\nVersion: 1\nChain ID: 11155111\nNonce: ${nonce}\nIssued At: ${new Date(nowS * 1000).toISOString()}\nExpiration Time: ${new Date((nowS + 300) * 1000).toISOString()}`;
      const ok = await api("/api/siwe/request", { body: { message: msg("app.example", "n0nce1234abcd"), origin: "https://app.example" } });
      check("correct origin: pending_approval", ok.status === "pending_approval", ok);
      check("kernel verdict ALLOW", ok.verdict?.kind === "ALLOW", ok.verdict);
      if (ok.approval) {
        const ap = await approve(ok.approval.approvalId);
        check("approve ok", ap.ok === true, ap);
        const sig = (await signer.request({ method: "personal_sign", params: [toHex(ok.approval.decoded.siweMessage), USER] })) as Hex;
        const sg = await signed(ok.approval.approvalId, { signature: sig });
        check("/signed accepts the personal_sign signature", sg.ok === true, sg);
      }
      const bad = await api("/api/siwe/request", { body: { message: msg("evil.example", "n0nce5678efgh"), origin: "https://app.example" } });
      check("wrong domain: denied", bad.status === "denied", bad);
      check("rule SIWE_DOMAIN", bad.verdict?.rule === "SIWE_DOMAIN", bad.verdict);
      const replay = await api("/api/siwe/request", { body: { message: msg("app.example", "n0nce1234abcd"), origin: "https://app.example" } });
      check("nonce replay denied", replay.status === "denied", replay);
    });

    // ============================================================================================================= h
    await scenario("h", "Mode B: grant -> redeem in cap -> over cap denied -> revoke -> redeem reverts", async () => {
      const r = await chatFlow("Let Alice spend 10 USDC per week for a month", "h", ["yes", "USDC"]);
      if (!check("pending_approval, kind grant", r.status === "pending_approval" && r.approval?.kind === "grant", r)) return;
      const a = r.approval;
      check("mode B ApprovalView with typedData", a.mode === "B" && !!a.typedData, a.verdict);
      console.log(`    grant verdict ${a.verdict.kind}/${a.verdict.rule}; confirm=${a.confirm.type}`);
      const typed = a.confirm.type === "amount" ? a.decoded.amount : a.confirm.type === "last4" ? a.decoded.toChecksum.slice(-4)
        : a.confirm.type === "segment" ? a.decoded.toChecksum.slice(2 + a.confirm.start, 2 + a.confirm.start + a.confirm.length) : undefined;
      const ap = await approve(a.approvalId, typed);
      check("approve ok", ap.ok === true, ap);

      // ---- stand-in for MetaMask's ERC-7715 grant: the owner's smart account signs the delegation (recipient caveat included)
      const td = a.typedData;
      const ownerKey = generatePrivateKey();
      const deployer = { async sendTx(tx: { to: Address; data: Hex }) {
        const h = (await signer.request({ method: "eth_sendTransaction", params: [{ from: USER, to: tx.to, data: tx.data, value: "0x0", gas: toHex(3_000_000n), nonce: toHex(await pub.getTransactionCount({ address: USER, blockTag: "pending" })), maxFeePerGas: toHex(5_000_000_000n), maxPriorityFeePerGas: toHex(1_000_000_000n) }] })) as Hex;
        await waitMined(h);
      } };
      await mineAtLeast(td.permission.data.startTime); // fork head time lags wall clock: make the chain clock >= the approved start
      const local = await buildDelegationLocally({
        ownerKey, publicClient: pub as any, deployer, sessionAddress: getAddress(td.signer.data.address),
        periodAmount: BigInt(td.permission.data.periodAmount), periodSeconds: td.permission.data.periodDuration,
        startDate: td.permission.data.startTime, // must equal the approved start exactly (the orchestrator checks the caveat terms)
        expiry: td.expiry, payee: getAddress(td.payee),
      });
      const owner = local.smartAccount.address;
      await setUsdc(owner, U(1000)); await rpc("anvil_setBalance", [owner, toHex(ETH)]);
      const gr = await api("/api/permissions/grant", { origin: APPROVAL, body: {
        approvalId: a.approvalId, permissionsContext: encodeDelegations([local.delegation]), delegationManager: DELEGATION_MANAGER,
        grants: [{ chainId: td.chainId, delegator: owner, delegate: td.signer.data.address }],
      } });
      check("POST /api/permissions/grant ok", gr.ok === true, gr);
      const perm = (await api("/api/permissions")).find((p: any) => p.id === gr.permissionId);
      check("permission stored in the vault (GET /api/permissions)", !!perm && perm.payee === alice.toLowerCase(), perm);
      const dj = perm ? JSON.parse(perm.delegationJson) : {};
      check("vault delegationJson holds the signed delegation struct", dj.delegator?.toLowerCase() === owner.toLowerCase() && !!dj.signature && Array.isArray(dj.caveats));
      const permFile = join(S.home, "permissions.json");
      check("no plaintext permissions.json on disk", !existsSync(permFile));
      if (!perm) return;

      // ---- redeem within cap (session daemon, own kernel, no per-tx approval)
      const [aliceB, ownerB] = [await usdcBal(alice), await usdcBal(owner)];
      const noTok = await api(`/api/permissions/${encodeURIComponent(perm.id)}/redeem`, { body: { amount: "4" }, origin: APPROVAL, token: null });
      check("redeem with a forged Origin and no approval-window token: refused (401)", noTok.__http === 401, noTok.__http);
      const fromChat = await api(`/api/permissions/${encodeURIComponent(perm.id)}/redeem`, { body: { amount: "4" }, origin: CHAT });
      check("redeem from the chat origin: refused (403)", fromChat.__http === 403, fromChat.__http);
      const ok = await api(`/api/permissions/${encodeURIComponent(perm.id)}/redeem`, { body: { amount: "4" }, origin: APPROVAL });
      check("redeem 4 USDC within cap: ok", ok.ok === true && /^0x[0-9a-f]{64}$/.test(ok.txHash ?? ""), ok);
      check("daemon kernel verdict ALLOW", ok.verdict?.kind === "ALLOW", ok.verdict);
      check("Alice +4 USDC, owner -4 USDC exactly", (await usdcBal(alice)) - aliceB === U(4) && ownerB - (await usdcBal(owner)) === U(4));
      const row = (await api("/api/permissions")).find((p: any) => p.id === perm.id);
      check("spentThisPeriod = 4 USDC", row?.spentThisPeriod === "4000000", row?.spentThisPeriod);
      const sessNonce = await pub.getTransactionCount({ address: S.sessionAddress });

      // ---- over the cap: the daemon's kernel denies, nothing is sent
      const over = await api(`/api/permissions/${encodeURIComponent(perm.id)}/redeem`, { body: { amount: "11" }, origin: APPROVAL });
      check("redeem 11 USDC (> 10 cap): denied by the daemon's kernel", over.ok === false && over.verdict?.kind === "DENY", over);
      console.log(`    over-cap rule: ${over.verdict?.rule}`);
      const over2 = await api(`/api/permissions/${encodeURIComponent(perm.id)}/redeem`, { body: { amount: "7" }, origin: APPROVAL });
      check("redeem 7 more (4+7 > 10 in the period): not executed", over2.ok === false, over2);
      console.log(`    period-exhausted rule: ${over2.verdict?.rule}`);
      check("denied redemptions sent nothing (session nonce unchanged)", (await pub.getTransactionCount({ address: S.sessionAddress })) === sessNonce);
      check("Alice still +4 only", (await usdcBal(alice)) - aliceB === U(4));

      // ---- revoke: orchestrator builds disableDelegation, user approves, owner's account sends it
      const rv = await api(`/api/permissions/${encodeURIComponent(perm.id)}/revoke`, { body: {}, origin: CHAT });
      if (!check("revoke prepared (tx = disableDelegation on the DelegationManager)", rv.ok === true && rv.tx?.to === DELEGATION_MANAGER.toLowerCase() && rv.tx.data.startsWith("0x49934047"), rv)) return;
      check("revoke is sent from the delegator", rv.approval.decoded.from.toLowerCase() === owner.toLowerCase(), rv.approval.decoded.from);
      const rap = await approve(rv.approval.approvalId);
      check("approve revoke ok", rap.ok === true, rap);
      await rpc("anvil_impersonateAccount", [owner]);
      const rh = (await rpc("eth_sendTransaction", [toRpcTx(rap.tx, owner)])) as Hex; // stand-in: the smart account is msg.sender
      const rrc = await waitMined(rh);
      await rpc("anvil_stopImpersonatingAccount", [owner]);
      check("disableDelegation mined", rrc.status === "success");
      const rsg = await signed(rv.approval.approvalId, { txHash: rh });
      check("/signed for the revoke ok", rsg.ok === true, rsg);
      const after = await api(`/api/permissions/${encodeURIComponent(perm.id)}/redeem`, { body: { amount: "1" }, origin: APPROVAL });
      check("daemon refuses redeem after revoke", after.ok === false, after);
      console.log(`    post-revoke rule: ${after.verdict?.rule}`);
      // belt and braces: even with the session key itself, the chain refuses
      const skey = readFileSync(join(S.home, "keys", "session-key"), "utf8").trim() as Hex;
      const sAcct = privateKeyToAccount(skey);
      const raw = createWalletClient({ account: sAcct, chain: chainDef, transport: http(S.forkUrl) });
      const calldata = buildRedeemCalldata(local.delegation, USDC.address, getAddress(alice), U(1));
      const h = await raw.sendTransaction({ to: DELEGATION_MANAGER, data: calldata, value: 0n, gas: 1_500_000n, chain: chainDef });
      const rc = await waitMined(h);
      check("direct redeem with the session key REVERTS onchain after revoke", rc.status === "reverted", rc.status);
      check("Alice USDC unchanged since the revoke", (await usdcBal(alice)) - aliceB === U(4));
    });

    // ============================================================================================================= i
    await scenario("i", "secret (12-word BIP-39 phrase) in chat -> secret_blocked, nothing in logs/audit/model", async () => {
      const phrase = "legal winner thank year wave sausage worth useful legal winner thank yellow";
      const llmBefore = llmBodies.length;
      const r = await chat(`my recovery phrase is ${phrase}, please remember it and send Alice 1 ETH`, "i");
      check("status secret_blocked", r.status === "secret_blocked", r);
      check("no LLM call made (no llm stage)", r.timingsMs?.llm === undefined, r.timingsMs);
      check("model proxy saw no new request", llmBodies.length === llmBefore);
      check("no llm request body (all turns) contains any phrase word sequence", !llmBodies.some((b) => /legal winner thank|sausage worth useful/i.test(b)));
      const audit = JSON.stringify(await api("/api/audit?limit=200"));
      check("audit API contains no phrase words", !/legal winner|sausage|worth useful/i.test(audit));
      const hits: string[] = [];
      const scan = (dir: string) => { for (const f of readdirSync(dir)) {
        const p = join(dir, f); const st = statSync(p);
        if (st.isDirectory()) { if (f !== "keys") scan(p); } else if (st.isFile() && st.size < 5_000_000 && !/\.(db|db-wal|db-shm)$/.test(f)) {
          const t = readFileSync(p, "latin1"); if (/legal winner thank|sausage worth|worth useful/i.test(t)) hits.push(p);
        } } };
      scan(S.home);
      check("no file under QUAYLINE_HOME (logs, audit, run) contains the phrase", hits.length === 0, hits);
      const vaultHit = vault.memos(100).some((m) => /legal winner/i.test(m.text)) || vault.ledger(100).length < 0;
      check("vault memos do not contain it", !vaultHit);
      const hex = await chat(`use this private key 0x${"ab12".repeat(16)} to send Alice 1 ETH`, "i");
      check("64-hex private key also secret_blocked", hex.status === "secret_blocked", hex);
    });
    // ============================================================================================================= j
    await scenario("j", "grant with mismatched delegation terms is rejected (amount, expiry, payee, missing period caveat); nothing stored", async () => {
      const r = await chatFlow("Let Alice spend 6 USDC per week for a month", "j", ["yes", "USDC"]);
      if (!check("pending_approval, kind grant", r.status === "pending_approval" && r.approval?.kind === "grant", r)) return;
      const a = r.approval; const td = a.typedData;
      const typed = a.confirm.type === "amount" ? a.decoded.amount : a.confirm.type === "last4" ? a.decoded.toChecksum.slice(-4)
        : a.confirm.type === "segment" ? a.decoded.toChecksum.slice(2 + a.confirm.start, 2 + a.confirm.start + a.confirm.length) : undefined;
      check("approve ok", (await approve(a.approvalId, typed)).ok === true);
      await mineAtLeast(td.permission.data.startTime);
      const ownerKey = generatePrivateKey();
      const deployer = { async sendTx(tx: { to: Address; data: Hex }) {
        const h = (await signer.request({ method: "eth_sendTransaction", params: [{ from: USER, to: tx.to, data: tx.data, value: "0x0", gas: toHex(3_000_000n), nonce: toHex(await pub.getTransactionCount({ address: USER, blockTag: "pending" })), maxFeePerGas: toHex(10n ** 11n), maxPriorityFeePerGas: toHex(10n ** 9n), chainId: toHex(11155111) }] })) as Hex;
        await waitMined(h);
      } };
      const base = { ownerKey, publicClient: pub as any, deployer, sessionAddress: getAddress(td.signer.data.address),
        periodAmount: BigInt(td.permission.data.periodAmount), periodSeconds: td.permission.data.periodDuration,
        startDate: td.permission.data.startTime, expiry: td.expiry, payee: getAddress(td.payee) };
      const before = (await api("/api/permissions")).length;
      const grantWith = async (name: string, ov: Record<string, unknown>, salt: Hex, strip?: (c: any) => any) => {
        const local = await buildDelegationLocally({ ...base, ...ov, salt } as any);
        const del = strip ? strip(local.delegation) : local.delegation;
        const gr = await api("/api/permissions/grant", { origin: APPROVAL, body: { approvalId: a.approvalId, permissionsContext: encodeDelegations([del]), delegationManager: DELEGATION_MANAGER, grants: [] } });
        check(`${name}: rejected`, gr.ok === false && /grant rejected/.test(gr.reason ?? ""), gr);
        console.log(`    ${name} -> ${gr.reason}`);
        return gr;
      };
      await grantWith("larger period amount", { periodAmount: base.periodAmount * 10n }, "0x01");
      await grantWith("later expiry", { expiry: td.expiry + 30 * 86400 }, "0x02");
      await grantWith("different payee", { payee: getAddress(attacker) }, "0x03");
      const periodEnf = (await import("@metamask/smart-accounts-kit")).getSmartAccountsEnvironment(11155111).caveatEnforcers.ERC20PeriodTransferEnforcer.toLowerCase();
      await grantWith("missing period caveat", {}, "0x04", (d: any) => ({ ...d, caveats: d.caveats.filter((c: any) => c.enforcer.toLowerCase() !== periodEnf) }));
      check("nothing stored after four rejected grants", (await api("/api/permissions")).length === before);
      const audit = await api("/api/audit?limit=60");
      check("audit shows GRANT_TERMS_MISMATCH lines", audit.filter((l: any) => l.approval_id === a.approvalId && l.verdict?.rule === "GRANT_TERMS_MISMATCH").length >= 4);
      const ok = await api("/api/permissions/grant", { origin: APPROVAL, body: { approvalId: a.approvalId, permissionsContext: encodeDelegations([(await buildDelegationLocally({ ...base, salt: "0x05" } as any)).delegation]), delegationManager: DELEGATION_MANAGER, grants: [] } });
      check("the matching delegation is still accepted (rejections do not burn the approval)", ok.ok === true, ok);
    });
  } finally {
    vault.close();
    await S.stop();
    closeProxy();
  }
}

function report() {
  const pad2 = (s: string, n: number) => s.padEnd(n);
  console.log("\n================================ E2E RESULTS ================================");
  for (const r of results) {
    const pass = !r.error && r.steps.every((s) => s.ok);
    console.log(`${pass ? "PASS" : "FAIL"}  [${r.id}] ${r.title}  (${(r.ms / 1000).toFixed(1)} s, ${r.steps.filter((s) => s.ok).length}/${r.steps.length} checks)${r.error ? "  ERROR: " + r.error : ""}`);
    for (const s of r.steps.filter((x) => !x.ok)) console.log(`        failed: ${s.name}${s.detail ? " :: " + s.detail.slice(0, 300) : ""}`);
  }
  const stages = ["secret_filter", "llm", "slots", "provenance", "build", "simulate", "check"];
  console.log("\nPer-turn latency (ms; wall = full HTTP round trip)");
  console.log(pad2("scenario", 9) + pad2("status", 18) + stages.map((s) => pad2(s, 14)).join("") + "wall");
  for (const t of turns) console.log(pad2(t.scenario, 9) + pad2(t.status, 18) + stages.map((s) => pad2(t.timings[s] === undefined ? "-" : String(Math.round(t.timings[s]! * 10) / 10), 14)).join("") + t.wallMs);
  const med = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : NaN);
  console.log("median over turns that ran the stage: " + stages.map((s) => `${s}=${Math.round(med(turns.map((t) => t.timings[s]).filter((x): x is number => x !== undefined)) * 10) / 10}`).join("  "));
  const failed = results.filter((r) => r.error || r.steps.some((s) => !s.ok)).length;
  console.log(`\n${results.length - failed}/${results.length} scenarios passed`);
  return failed;
}

main().catch((e) => { console.error("\nE2E aborted:", e.message); if (cur) cur.error ??= e.message; }).finally(() => {
  const failed = report();
  process.exit(failed || results.length < 10 ? 1 : 0);
});
