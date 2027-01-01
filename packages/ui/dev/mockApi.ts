// Dev-only mock of the orchestrator (contracts/http-api.md) on 127.0.0.1:5170. It does NOT enforce the window tokens (V-014):
// UI development only, never a stand-in for the real access checks.
// Run: npx tsx packages/ui/dev/mockApi.ts   (set MOCK_OWNER to your MetaMask account)
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { encodeFunctionData, getAddress, parseAbi, parseUnits } from "viem";

const PORT = Number(process.env.PORT ?? 5170);
const OWNER = (process.env.MOCK_OWNER ?? "0x1111111111111111111111111111111111111111").toLowerCase();
const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const ALICE = getAddress("0x70997970c51812dc3a010c7d01b50e0d17dc79c8");
const ALLOWED = ["http://127.0.0.1:5173", "http://localhost:5173", "http://127.0.0.1:5174", "http://localhost:5174"];

const policy = {
  chainIds: [11155111], tokens: [{ symbol: "ETH", address: "0x0000000000000000000000000000000000000000", decimals: 18 }, { symbol: "USDC", address: USDC, decimals: 6 }],
  perTxCap: { [USDC.toLowerCase()]: "50000000" }, dailyCap: { [USDC.toLowerCase()]: "100000000" }, newRecipientCap: { [USDC.toLowerCase()]: "10000000" },
  maxFeeWei: "1000000000000000", maxGas: "200000", contracts: [{ address: USDC, selectors: ["0xa9059cbb"] }], book: [],
  lookalike: { prefix: 4, suffix: 4 }, approvalTtlSeconds: 300, grant: { maxPeriodSeconds: "604800", maxExpirySeconds: "2592000" }, siwe: { maxValiditySeconds: 600 },
};
let settings: Record<string, string> = { personal_data_to_local_model: "1", remote_model: "0", audit_retention_days: "30", memo_retention_days: "30" };
let memos = [{ id: 1, approvalId: null as string | null, text: "dinner", createdAt: Math.floor(Date.now() / 1000) }];
let contacts = [{ id: "c1", label: "Alice", address: ALICE, prov: "ADDRESS_BOOK", confirmed: true }];
const approvals = new Map<string, any>();
const sse = new Set<ServerResponse>();
const emit = (o: object) => sse.forEach((r) => r.write(`event: verdict\ndata: ${JSON.stringify(o)}\n\n`));

function makeApproval(text: string) {
  const id = ("0x" + Buffer.from(String(Date.now()) + text).toString("hex").padEnd(64, "0").slice(0, 64)) as `0x${string}`;
  const m = /(\d+(?:\.\d+)?)\s*usdc/i.exec(text);
  const amount = m?.[1] ?? "5";
  const data = encodeFunctionData({ abi: parseAbi(["function transfer(address,uint256)"]), args: [ALICE, parseUnits(amount, 6)] });
  const view = {
    approvalId: id, expiry: String(Math.floor(Date.now() / 1000) + 300), mode: "A", kind: "tx",
    verdict: { kind: "CONFIRM", rule: "NEW_OR_UNTRUSTED_RECIPIENT", reason: "first payment to this address" },
    decoded: { action: "transfer", toChecksum: ALICE, toLabel: "Alice", toProv: "ADDRESS_BOOK", amount, token: "USDC", tokenAddress: USDC,
      feeMaxEth: "0.0004", chainId: 11155111, nonce: "0", contract: USDC, data, value: "0", from: OWNER, descriptor: "Send" },
    publicFootprint: ["Recipient, amount and token are public on Sepolia", "The memo is NOT included on-chain"],
    modelProposed: { action: "transfer", to: "alice", amount, token: "USDC", memo: null, question: null, period_days: null, duration_days: null },
    warnings: ["First payment to this address"], confirm: { type: "amount", hint: `Type ${amount}` },
    tx: { chainId: 11155111, nonce: "0", maxPriorityFeePerGas: "1000000000", maxFeePerGas: "2000000000", gas: "60000", to: USDC, value: "0", data },
  };
  approvals.set(id, view);
  emit({ ts: new Date().toISOString(), rule: view.verdict.rule, kind: "CONFIRM", reason: view.verdict.reason, approvalId: id });
  return view;
}

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString(); return s ? JSON.parse(s) : {};
}

createServer(async (req, res) => {
  const origin = req.headers.origin ?? "";
  if (ALLOWED.includes(origin)) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-headers", "content-type, x-quayline-token");
    res.setHeader("access-control-allow-methods", "GET,POST,DELETE,OPTIONS");
  }
  if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
  const url = new URL(req.url ?? "/", "http://x"); const p = url.pathname;
  const json = (o: unknown, code = 200) => { res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(o)); };
  const isMutatingApproval = req.method === "POST" && /^\/api\/approvals\/[^/]+\/(approve|reject|signed)$/.test(p);
  if (isMutatingApproval && origin !== "http://127.0.0.1:5174" && origin !== "http://localhost:5174") return json({ ok: false, reason: "wrong origin" }, 403);
  try {
    if (p === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" }); res.write(": hi\n\n");
      sse.add(res); req.on("close", () => sse.delete(res)); return;
    }
    if (p === "/api/chat") {
      const b = await body(req);
      if (/ignore previous|0x0000/i.test(b.text)) { emit({ ts: new Date().toISOString(), rule: "UNTRUSTED_ADDRESS", kind: "DENY", reason: "address from document" }); return json({ turnId: "t", status: "denied", message: "Blocked.", verdict: { kind: "DENY", rule: "UNTRUSTED_ADDRESS", reason: "address from document" } }); }
      if (/send|pay/i.test(b.text)) { const a = makeApproval(b.text); return json({ turnId: "t", status: "pending_approval", message: "Prepared a payment.", approval: a, verdict: a.verdict }); }
      if (/who|which/i.test(b.text)) return json({ turnId: "t", status: "clarify", message: "?", question: "Who should receive it?" });
      return json({ turnId: "t", status: "explained", message: `Mock explain: ${b.text}` });
    }
    if (p === "/api/approvals/pending") return json([...approvals.values()]);
    let m = /^\/api\/approvals\/([^/]+)(?:\/(approve|reject|signed))?$/.exec(p);
    if (m) {
      const v = approvals.get(m[1]!); if (!v) return json({ ok: false, reason: "unknown" }, 404);
      if (!m[2]) return json(v);
      const b = await body(req);
      if (m[2] === "approve") {
        if (v.confirm.type === "amount" && String(b.typed).trim() !== v.decoded.amount) return json({ ok: false, reason: "confirmation mismatch", approvalId: v.approvalId });
        return json({ ok: true, tx: v.tx, approvalId: v.approvalId });
      }
      approvals.delete(m[1]!); return json({ ok: true });
    }
    if (p === "/api/policy" && req.method === "GET") return json({ policy, owner: OWNER, settings });
    if (p === "/api/policy/message") { const b = await body(req); const widen = JSON.stringify(b.policy.perTxCap) !== JSON.stringify(policy.perTxCap) && Object.values(b.policy.perTxCap as Record<string, string>).some((v, i) => BigInt(v) > BigInt(Object.values(policy.perTxCap)[i] ?? "0")); return json({ message: "Update Quayline policy\n" + JSON.stringify(b.policy).slice(0, 80), widening: widen }); }
    if (p === "/api/policy") { const b = await body(req); Object.assign(policy, b.policy); return json({ ok: true }); }
    if (p === "/api/settings") { const b = await body(req); settings[b.k] = b.v; return json({ ok: true }); }
    if (p === "/api/contacts" && req.method === "GET") return json(contacts);
    if (p === "/api/contacts") { const b = await body(req); const c = { id: "c" + (contacts.length + 1), label: b.label, address: b.address || ALICE, prov: b.ensName ? "ENS_VERIFIED" : "USER_TYPED", ensName: b.ensName, confirmed: false }; contacts.push(c as any); return json(c); }
    if ((m = /^\/api\/contacts\/([^/]+)$/.exec(p))) { contacts = contacts.filter((c) => c.id !== m![1]); return json({ ok: true }); }
    if (p === "/api/permissions") return json([]);
    if (p === "/api/permissions/grant") return json({ ok: true });
    if (p === "/api/audit") return json([]);
    if (p === "/api/memos" && req.method === "GET") return json(memos);
    if (p === "/api/memos" && req.method === "DELETE") { const n = memos.length; memos = []; return json({ ok: true, deleted: n }); }
    if ((m = /^\/api\/memos\/(\d+)$/.exec(p))) { const n = memos.length; memos = memos.filter((x) => x.id !== Number(m![1])); return json({ ok: true, deleted: n - memos.length }); }
    if (p === "/api/delete-all") return json({ ok: (await body(req)).confirm === "DELETE" });
    if (p === "/api/health") return json({ kernel: true, simulator: true, model: true, vault: true, sessionDaemon: true });
    json({ error: "not found" }, 404);
  } catch (e) { json({ error: String(e) }, 500); }
}).listen(PORT, "127.0.0.1", () => console.log(`mock orchestrator on http://127.0.0.1:${PORT} (owner ${OWNER})`));

// Fire a few fake verdicts so the live console shows something.
setInterval(() => emit({ ts: new Date().toISOString(), rule: "MOCK_HEARTBEAT", kind: (["ALLOW", "CLARIFY", "DENY"] as const)[Math.floor(Math.random() * 3)], reason: "mock event" }), 15000);
