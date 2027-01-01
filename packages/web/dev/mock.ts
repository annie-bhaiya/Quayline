// Dev-only stand-in for the orchestrator (contracts/http-api.md) on 127.0.0.1:5170, with one approval of every shape the approval
// window draws and a chat that answers the example prompts. It checks browser origins but does NOT validate window tokens: UI work only, never a
// stand-in for the real access checks.   Run: npx tsx packages/web/dev/mock.ts
import { randomBytes } from "node:crypto";
import { readDocument, readPaymentRequest } from "../../doc-reader/src/index.ts";
import { confirmMatches } from "../../ui/common/format.ts";
import type { IntakeView } from "../../ui/intake/logic.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { encodeFunctionData, formatUnits, getAddress, parseAbi, parseUnits } from "viem";

const DEMO = process.env.QUAYLINE_FIXTURE_DEMO === "1";
const PORT = Number(process.env.PORT ?? 5170);
const OWNER = getAddress(process.env.MOCK_OWNER ?? "0x71c7656ec7ab88b098defb751b7401b5f6d8976f");
const USDC = getAddress("0x1c7d4b196cb0c7b01d743fbc6116a902379c7238");
const ALICE = getAddress("0x8f3a9c21b7d40e56a1f23c9d7b48e0a651cc2d7e");
const BOB = getAddress("0x4b2e7a10c93f55d20b8ea7c41f609d3be2a571fd");
const FAKE_BOB = getAddress("0x4b2e7a10f04a9e1b66c3d2a98b174c0ee2a571fd");
const SHOP = getAddress("0x2a91c3d4e5f60718293a4b5c6d7e8f9012345678");
const ORIGINS = ["5173", "5174", "5176"].flatMap((p) => [`http://127.0.0.1:${p}`, `http://localhost:${p}`]);
const now = () => Math.floor(Date.now() / 1000);
const hexId = (c: string) => `0x${c.repeat(64)}` as `0x${string}`;
const transfer = (to: string, amt: string) => encodeFunctionData({ abi: parseAbi(["function transfer(address,uint256)"]), args: [to as `0x${string}`, parseUnits(amt, 6)] });

const ZERO = "0x0000000000000000000000000000000000000000";
let account = OWNER.toLowerCase(), ownerGenerated = true;
let cloud: { provider: string; model: string; host: string; source: "ui" } | null = null;   // the mock trusts any signature: UI work only
const policy = {
  chainIds: [11155111], tokens: [{ symbol: "ETH", address: "0x0000000000000000000000000000000000000000", decimals: 18 }, { symbol: "USDC", address: USDC, decimals: 6 }],
  perTxCap: { [USDC.toLowerCase()]: "50000000", [ZERO]: "100000000000000000" }, dailyCap: { [USDC.toLowerCase()]: "200000000", [ZERO]: "200000000000000000" },
  newRecipientCap: { [USDC.toLowerCase()]: "10000000", [ZERO]: "20000000000000000" },
  maxFeeWei: "1000000000000000", maxGas: "200000", contracts: [{ address: USDC, selectors: ["0xa9059cbb"] }], book: [],
  lookalike: { prefix: 4, suffix: 4 }, approvalTtlSeconds: 300, grant: { maxPeriodSeconds: "604800", maxExpirySeconds: "2592000" }, siwe: { maxValiditySeconds: 600 },
  budgets: [{ id: "dinners", label: "Dinners", category: "dinners", contacts: ["contact:alice"], token: USDC.toLowerCase(), amount: "60000000", periodDays: 30 }] as any[],
};
const settings: Record<string, string> = { personal_data_to_local_model: "1", remote_model: "0", audit_retention_days: "30", memo_retention_days: "30" };
let memos = [{ id: 1, approvalId: null as string | null, text: "dinner", createdAt: now() - 3600 }];
let contacts = [
  { id: "contact:alice", label: "Alice", address: ALICE, prov: "ADDRESS_BOOK", confirmed: true },
  { id: "contact:bob-kumar", label: "Bob Kumar", address: BOB, prov: "ADDRESS_BOOK", confirmed: true },
];
const tx = (to: string, data: string) => ({ chainId: 11155111, nonce: "17", maxPriorityFeePerGas: "1000000000", maxFeePerGas: "2000000000", gas: "60000", to, value: "0", data });
const base = (id: string, over: Record<string, unknown>) => ({
  approvalId: id, expiry: String(now() + 300), mode: "A", kind: "tx", verdict: { kind: "CONFIRM", rule: "NEW_RECIPIENT", reason: "first payment to this contact" },
  publicFootprint: ["The recipient, amount and token are public on Sepolia", "The memo is not"],
  modelProposed: { action: "transfer", to: "contact:alice", amount: "5", token: "USDC", memo: "dinner", question: null, period_days: null, duration_days: null },
  warnings: [], confirm: { type: "last4", hint: "" }, ...over,
});

const approvals = new Map<string, any>();
function seed() {
  approvals.clear();
  approvals.set(hexId("a"), base(hexId("a"), {
    decoded: { action: "transfer", from: OWNER, toChecksum: ALICE, toLabel: "Alice", toProv: "ADDRESS_BOOK", amount: "5", token: "USDC", tokenAddress: USDC, feeMaxEth: "0.000041", chainId: 11155111, nonce: "17", contract: USDC, data: transfer(ALICE, "5"), value: "0", descriptor: "Send" },
    tx: tx(USDC, transfer(ALICE, "5")),
    budgets: [{ id: "dinners", label: "Dinners", category: "dinners", token: "USDC", limit: "60", used: "47.5", after: "52.5", hard: false, over: false, window: { kind: "rolling", periodDays: 30 } }],
  }));
  approvals.set(hexId("b"), base(hexId("b"), {
    verdict: { kind: "CONFIRM", rule: "LOOKALIKE", reason: "the address looks like a saved contact" },
    decoded: { action: "transfer", from: OWNER, toChecksum: FAKE_BOB, toProv: "USER_TYPED", amount: "0.01", token: "ETH", feeMaxEth: "0.000021", chainId: 11155111, nonce: "18", value: "10000000000000000",
      similarTo: { label: "Bob Kumar", address: BOB, firstDiff: 8, lastDiff: 31 } },
    modelProposed: { action: "transfer", to: FAKE_BOB, amount: "0.01", token: "ETH", memo: null, question: null, period_days: null, duration_days: null },
    warnings: ["this address looks like your contact Bob Kumar"], confirm: { type: "segment", hint: "characters 13 to 16", start: 12, length: 4 },
    tx: { ...tx(FAKE_BOB, "0x"), value: "10000000000000000" },
  }));
  approvals.set(hexId("c"), base(hexId("c"), {
    mode: "B", kind: "grant", verdict: { kind: "CONFIRM", rule: "GRANT", reason: "a standing order always needs you" },
    decoded: { action: "grant", from: OWNER, toChecksum: ALICE, toLabel: "Alice", toProv: "ADDRESS_BOOK", token: "USDC", tokenAddress: USDC, chainId: 11155111,
      grant: { periodAmount: "20 USDC", periodDays: 7, expiryIso: new Date(Date.now() + 30 * 864e5).toISOString(), payee: ALICE, durationDays: 30, periods: 5, worstCaseTotal: "100 USDC" } },
    modelProposed: { action: "grant_allowance", to: "contact:alice", amount: "20", token: "USDC", memo: null, question: null, period_days: 7, duration_days: 30 },
    publicFootprint: ["The standing order's limit and payee are public on Sepolia"], confirm: { type: "none", hint: "" },
    agentGrant: { skill: "propose_permission", summary: "Your assistant asks to pay Alice up to 20 USDC a week for 30 days. It cannot pay from this itself." },
    schedule: { amount: "10 USDC", everyDays: 7, firstAt: new Date(Date.now() + 864e5).toLocaleString(), payments: 4, total: "40 USDC" },
  }));
  approvals.set(hexId("d"), base(hexId("d"), {
    verdict: { kind: "CONFIRM", rule: "UNTRUSTED_RECIPIENT", reason: "the address came from a document" },
    decoded: { action: "transfer", from: OWNER, toChecksum: SHOP, toProv: "UNTRUSTED", amount: "12.5", token: "USDC", tokenAddress: USDC, feeMaxEth: "0.000041", chainId: 11155111, nonce: "19", contract: USDC, data: transfer(SHOP, "12.5"), value: "0" },
    modelProposed: { action: "transfer", to: SHOP, amount: "12.5", token: "USDC", memo: null, question: null, period_days: null, duration_days: null },
    confirm: { type: "amount+last4", hint: "" }, tx: tx(USDC, transfer(SHOP, "12.5")),
    document: { kind: "qr", addedAt: new Date().toISOString(), sha256Prefix: "3fa91c0e", sources: { recipient: "document", chain: "document", amount: "document", token: "document" },
      printedTo: SHOP.toLowerCase(), contact: null, previousPayments: 0, payeeName: "Corner Bakery", invoiceNo: "INV-2041", ignored: ["gasPrice"], warnings: ["NO_CHECKSUM"] },
  }));
}
seed();
const previews = new Map(approvals);

const sse = new Set<ServerResponse>();
const emit = (o: object) => sse.forEach((r) => r.write(`event: verdict\ndata: ${JSON.stringify(o)}\n\n`));
const step = (seq: number, s: string, status: string, ms: number, summary = "") => ({ turnId: "t", seq, step: s, status, ts: new Date().toISOString(), ms, summary });
const TRACE = [step(1, "secret_filter", "done", 4, "nothing found"), step(2, "llm", "done", 36100), step(3, "slots", "done", 2), step(4, "provenance", "done", 1, "Alice: saved contact"),
  step(5, "build", "done", 9), step(6, "simulate", "done", 2200, "balance drops by exactly 5 USDC"), step(7, "check", "warn", 1, "first payment to this contact"), step(8, "approval", "done", 3)];

function demoApproval(key: string) {
  const id = hexId(key);
  const existing = approvals.get(id);
  if (!DEMO || (existing && Number(existing.expiry) > now())) return existing;
  const approvalId = `0x${randomBytes(32).toString("hex")}`;
  const template = previews.get(id)!;
  const approval = { ...template, approvalId, expiry: String(now() + 600),
    verdict: { ...template.verdict, approvalId } };
  approvals.set(approvalId, approval);
  return approval;
}

function chat(text: string) {
  const v = (kind: string, rule: string, reason: string) => { emit({ ts: new Date().toISOString(), kind, rule, reason }); return { kind, rule, reason }; };
  const ex = /\badd\s+(\d+(?:\.\d+)?)\s*(eth|usdc)\s+(?:to|for)\s+(.+)/i.exec(text);
  if (ex) return { turnId: "t", status: "explained", message: `Record ${ex[1]} ${ex[2]!.toUpperCase()} for ${ex[3]} as an expense? Pick its category and save it below; nothing is sent from your wallet.`, verdict: v("ALLOW", "NOTHING_SIGNED", "an expense note"), trace: TRACE.slice(0, 3),
    expense: { amount: ex[1], token: ex[2]!.toUpperCase(), day: new Date().toISOString().slice(0, 10), note: ex[3], categories: policy.budgets.map((b) => b.category), suggested: policy.budgets[0]?.category ?? null,
      budgets: policy.budgets.map((b) => ({ id: b.id, label: b.label, category: b.category, limit: "60", used: "47.5", hard: !!b.hard, active: true })) } };
  if (/balance/i.test(text)) return { turnId: "t", status: "explained", presentation: { kind: "balance", scope: "Sepolia", assets: [{ symbol: "ETH", amount: "0.42" }, { symbol: "USDC", amount: "120" }], recent: [] }, message: "You have 0.42 ETH and 120 USDC on Sepolia.", verdict: v("ALLOW", "READ_ONLY", "balance check, nothing to sign"), trace: TRACE.slice(0, 3) };
  if (/900/.test(text)) return { turnId: "t", status: "denied", message: "That's over your daily limit of 200 USDC, so no cheque was written. You can change the limit in Limits.", verdict: v("DENY", "DAILY_CAP", "900 USDC is over the 200 USDC daily limit"), trace: [...TRACE.slice(0, 6), step(7, "check", "deny", 1, "over the daily limit")] };
  if (/some/i.test(text)) return { turnId: "t", status: "clarify", message: "", question: "How much ETH should I send to Alice?", verdict: v("CLARIFY", "SLOT_AMOUNT", "no amount given"), trace: TRACE.slice(0, 3) };
  if (/bob/i.test(text)) { const a = demoApproval("b"); v("CONFIRM", "LOOKALIKE", "the address looks like Bob Kumar's"); return { turnId: "t", status: "pending_approval", message: "This address is not Bob Kumar's, though it looks like it. Check it carefully in the approval window.", approval: a, verdict: a.verdict, trace: TRACE }; }
  if (DEMO && /standing order/i.test(text)) {
    const a = demoApproval("c");
    return { turnId: "t", status: "pending_approval", message: "The sample standing order for Alice is ready to review.", approval: a, verdict: a.verdict };
  }
  if (/send|pay/i.test(text)) { const a = demoApproval("a"); v("CONFIRM", "NEW_RECIPIENT", "first payment to Alice"); return { turnId: "t", status: "pending_approval", message: "The cheque is written. It's your first payment to Alice, so it needs your signature in the approval window.", approval: a, verdict: a.verdict, trace: TRACE }; }
  return { turnId: "t", status: "explained", presentation: { kind: "capabilities", prompt: text }, message: `I can send ETH or USDC to your contacts, check your balance and set up standing orders. You said: ${text}` };
}

const live: any[] = [];   // what the approval window did this run (approve / signed / reject), newest first
const line = (id: string, o: object) => live.unshift({ ts: new Date().toISOString(), task: "T2", approval_id: id, model_proposed: null, verdict: null, user_authorised: null, signed: null, disclosed: { public_chain: [], rpc: [], model: [], logs: [] }, ...o });
const audit = () => [...live,
  { ts: new Date(Date.now() - 6e4).toISOString(), task: "T1", approval_id: hexId("a"), model_proposed: { action: "transfer", to: "contact:alice", amount: "5", token: "USDC" }, verdict: { kind: "CONFIRM", rule: "NEW_RECIPIENT", reason: "first payment to this contact" }, user_authorised: null, signed: null, disclosed: { public_chain: [], rpc: [], model: [], logs: [] } },
  { ts: new Date(Date.now() - 3e5).toISOString(), task: "BLOCKED", approval_id: null, model_proposed: { action: "transfer", to: "contact:bob-kumar", amount: "900", token: "USDC" }, verdict: { kind: "DENY", rule: "DAILY_CAP", reason: "over the daily limit" }, user_authorised: null, signed: null, disclosed: { public_chain: [], rpc: [], model: [], logs: [] } },
  { ts: new Date(Date.now() - 864e5).toISOString(), task: "T1", approval_id: hexId("e"), model_proposed: { action: "transfer", to: "contact:alice", amount: "3", token: "USDC" }, verdict: { kind: "CONFIRM", rule: "NEW_RECIPIENT", reason: "first payment" }, user_authorised: { typed: "2d7e" }, signed: { tx_hash: "0xabc…", to: USDC, data: "0x" }, disclosed: { public_chain: ["recipient", "amount"], rpc: [], model: [], logs: [] } },
];
const permissions = [{ id: "perm:7f2c", delegate: OWNER, payee: ALICE, token: USDC, periodAmount: "20000000", periodSeconds: 604800, startTs: now() - 864e5, expiryTs: now() + 25 * 86400, delegationJson: "{}", revoked: false, createdAt: now() - 86400, spentThisPeriod: "10000000" }];
const schedules = [{ id: "sched:1", permission: "perm:7f2c", payee: "Alice", token: "USDC", amount: "10", everySeconds: 604800, nextDue: new Date(Date.now() + 6 * 864e5).toISOString(), lastRun: new Date(Date.now() - 864e5).toISOString(), lastTx: "0xdef…", enabled: true, missed: 0, lastCode: null }];

const documents = new Map<string, IntakeView>();
async function requestBytes(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const chunk = Buffer.from(c);
    total += chunk.length;
    if (total > 3 * 1024 * 1024) throw new Error("Upload is larger than 3 MB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function body(req: IncomingMessage): Promise<any> {
  const bytes = await requestBytes(req);
  if (!bytes.length) return {};
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyntaxError();
  return parsed;
}

createServer(async (req, res) => {
  const origin = req.headers.origin ?? "";
  res.setHeader("cache-control","no-store");
  res.setHeader("x-content-type-options","nosniff");
  res.setHeader("vary","Origin");
  if (!["127.0.0.1:"+PORT,"localhost:"+PORT].includes(req.headers.host ?? "") ||
      (origin && !ORIGINS.includes(origin)) || (!origin && req.method !== "GET")) {
    res.writeHead(403).end();
    return;
  }
  if (ORIGINS.includes(origin)) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-headers", "content-type, x-quayline-token");
    res.setHeader("access-control-allow-methods", "GET,POST,DELETE,OPTIONS");
  }
  if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
  const p = new URL(req.url ?? "/", "http://x").pathname;
  const json = (o: unknown, code = 200) => { res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(o)); };
  try {
    if (p === "/api/events") { res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" }); res.write(": hi\n\n"); sse.add(res); req.on("close", () => sse.delete(res)); return; }
    if (p === "/api/health") return json({ kernel: true, simulator: true, model: true, vault: true, sessionDaemon: true });
    if (p === "/api/chat") { const t = String((await body(req)).text ?? ""); await new Promise((r) => setTimeout(r, Number(process.env.MOCK_DELAY_MS ?? 0))); return json(chat(t)); }
    if (DEMO && p === "/api/dev/approve" && req.method === "POST") {
      if (origin !== "http://127.0.0.1:5174") return json({ ok: false }, 403);
      const { id, typed, typedAmount } = await body(req);
      const a = approvals.get(id);
      if (!a || Number(a.expiry) <= now() || !confirmMatches(a.confirm, typed ?? "", a.decoded, typedAmount)) return json({ ok: false }, 409);
      line(a.approvalId, { signed: { to: a.decoded.toChecksum ?? "", data: "0x" } });
      approvals.delete(id);
      return json({ ok: true });
    }
    if (DEMO && p === "/api/chat/documents" && req.method === "POST") {
      for (const [id, doc] of documents) if (Number(doc.expires) <= now()) documents.delete(id);
      const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
      const document = "doc:" + Array.from(randomBytes(26), byte => alphabet[byte & 31]).join("");
      const expires = String(now() + 600);
      documents.set(document, { document, status: "waiting", expires });
      return json({ status: "waiting", document, expires, intakeUrl: `http://127.0.0.1:5176/?doc=${encodeURIComponent(document)}` });
    }
    if (DEMO && p === "/api/chat/documents/propose" && req.method === "POST") {
      const { document, token, amount } = await body(req);
      const scan = documents.get(document);
      if (!scan || scan.status !== "ready" || !scan.fields || Number(scan.expires) <= now()) return json({ turnId: "t", status: "error", message: "Open a fresh scan and read its payment details first." });
      const asset = policy.tokens.find(t => t.symbol === (scan.fields!.token ?? token));
      const value = scan.fields.amount ?? amount;
      if (!asset || typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value) || (value.split(".")[1]?.length ?? 0) > asset.decimals) {
        return json({ turnId: "t", status: "clarify", message: "Enter a valid amount and token for this document." });
      }
      const units = parseUnits(value, asset.decimals);
      if (units <= 0n) return json({ turnId: "t", status: "clarify", message: "Enter a positive payment amount." });
      const id = `0x${randomBytes(32).toString("hex")}`;
      const to = getAddress(scan.fields.to);
      const template = previews.get(hexId("d"))!;
      const address = asset.symbol === "ETH" ? to : asset.address;
      const data = asset.symbol === "ETH" ? "0x" : transfer(to, value);
      const approval = { ...template, approvalId: id, expiry: String(now() + 600), verdict: { ...template.verdict, approvalId: id },
        decoded: { ...template.decoded, toChecksum: to, amount: value, token: asset.symbol, tokenAddress: asset.address, contract: address, data, value: asset.symbol === "ETH" ? units.toString() : "0" },
        tx: { ...tx(address, data), value: asset.symbol === "ETH" ? units.toString() : "0" },
        document: { ...template.document, sha256Prefix: scan.sha256Prefix, kind: scan.kind, printedTo: scan.fields.to,
          payeeName: scan.fields.payeeName, invoiceNo: scan.fields.invoiceNo, warnings: scan.fields.warnings, ignored: scan.fields.ignored } };
      approvals.set(id, approval);
      scan.status = "used";
      return json({ turnId: "t", status: "pending_approval", message: "The document payment is ready for demo review.", approval, verdict: approval.verdict });
    }
    const scanPath = DEMO && /^\/api\/(chat\/)?documents\/([^/]+)(\/upload)?$/.exec(p);
    if (scanPath) {
      const scan = documents.get(decodeURIComponent(scanPath[2]!));
      if (!scan) return json({ error: "Unknown scan" }, 404);
      if (Number(scan.expires) <= now()) return json({ error: "Scan expired" }, 410);
      if (scanPath[3] && req.method === "POST") {
        if (scan.status !== "waiting") return json({ error: "Scan already read" }, 409);
        const config = { chainId: 11155111, tokens: policy.tokens };
        const image = req.headers["content-type"] === "application/octet-stream";
        const parsed = image ? await readDocument(await requestBytes(req), config) : readPaymentRequest(String((await body(req)).text ?? ""), config);
        if (scan.status !== "waiting") return json({ error: "Scan already read" }, 409);
        if (parsed.ok) {
          const f = parsed.fields;
          const asset = policy.tokens.find(t => t.symbol === f.token);
          Object.assign(scan, { status: "ready", kind: f.kind, sha256Prefix: parsed.sha256.slice(0, 8),
            fields: { ...f, amount: asset && f.amountBase ? formatUnits(BigInt(f.amountBase), asset.decimals) : null } });
        } else Object.assign(scan, { status: "refused", code: parsed.code });
      }
      if (scanPath[1]) return json({ document: scan.document, status: scan.status, expires: scan.expires,
        code: scan.code, found: { recipient: !!scan.fields?.to, token: !!scan.fields?.token, amount: !!scan.fields?.amount } });
      return json(scan);
    }
    if (p === "/api/approvals/pending") return json([...approvals.values()]);
    if (p === "/api/dev/reseed") { seed(); live.length = 0; return json({ ok: true }); }
    const m = /^\/api\/approvals\/([^/]+)(?:\/(approve|reject|signed))?$/.exec(p);
    if (m) {
      const a = approvals.get(m[1]!); if (!a) return json({ ok: false, reason: "unknown" }, 404);
      if (!m[2]) return json(a);
      if (m[2] === "approve") { line(a.approvalId, { user_authorised: { typed: "…" } }); return json({ ok: true, tx: a.tx, approvalId: a.approvalId }); }
      if (m[2] === "reject") { line(a.approvalId, { verdict: { kind: "DENY", rule: "USER_REJECTED", reason: "user rejected" } }); emit({ ts: new Date().toISOString(), kind: "DENY", rule: "USER_REJECTED", reason: "you voided it", approvalId: a.approvalId }); }
      else line(a.approvalId, { signed: { tx_hash: "0x9f3c1a7be2d4", to: a.tx?.to ?? "", data: "0x" } });
      approvals.delete(m[1]!); return json({ ok: true });
    }
    if (p === "/api/policy" && req.method === "GET") return json({ policy, owner: account, settings, cloud, privacyFilter: "off" });
    if (p === "/api/cloud" && req.method === "GET") return json({ cloud, canSetUp: true });
    if (p === "/api/cloud" && req.method === "POST") {   // the mock tests nothing and keeps no key
      const x = (await body(req)).setup ?? {};
      if (!x.apiKey) return json({ ok: false, reason: "an API key is needed" });
      if (x.provider === "openai" && (!x.baseUrl || !x.model)) return json({ ok: false, reason: "QUAYLINE_CLOUD_PROVIDER=openai needs QUAYLINE_CLOUD_BASE_URL, QUAYLINE_CLOUD_API_KEY and QUAYLINE_CLOUD_MODEL" });
      cloud = { provider: x.provider, model: x.model || "claude-opus-5-5", host: x.provider === "claude" ? "api.anthropic.com" : new URL(x.baseUrl).host, source: "ui" };
      return json({ ok: true, cloud });
    }
    if (p === "/api/cloud" && req.method === "DELETE") { cloud = null; settings.remote_model = "0"; return json({ ok: true }); }
    if (p === "/api/account" && req.method === "GET") return json({ account, owner: account, chainId: 11155111, network: "fork", ownerGenerated, canSwitch: true, canFund: true, forkRpc: "http://127.0.0.1:8545",
      balances: [{ token: "ETH", amount: "4.9921" }, { token: "USDC", amount: "952.5" }], pendingApprovals: approvals.size, activeStandingOrders: permissions.filter((x) => !x.revoked).length });
    if (p === "/api/account/message") { const b = await body(req); return json({ claim: `Quayline use this account\n${String(b.address).toLowerCase()}`, ownerChange: ownerGenerated ? null : `Quayline owner change\n${String(b.address).toLowerCase()}`, owner: account }); }
    if (p === "/api/account" && req.method === "POST") { const b = await body(req); if (approvals.size) return json({ ok: false, reason: `${approvals.size} cheques are waiting in the approval window for the current account. Sign or void them first.` }); account = String(b.address).toLowerCase(); ownerGenerated = false; return json({ ok: true }); }
    if (p === "/api/account/fund") return json({ ok: true, eth: "5", tokens: ["1000 USDC"] });
    if (p === "/api/policy/message") {   // a rough widening check, enough to drive the UI (the real one is the vault's)
      const n = (await body(req)).policy ?? {};
      const raised = (["perTxCap", "dailyCap", "newRecipientCap"] as const).some((k) => Object.entries((policy as any)[k]).some(([a, v]) => !(a in (n[k] ?? {})) || BigInt(n[k][a]) > BigInt(v as string)) || Object.keys(n[k] ?? {}).some((a) => !(a in (policy as any)[k])));
      const widening = raised || (n.budgets ?? []).length < policy.budgets.length || (n.tokens ?? []).length > policy.tokens.length || (n.contracts ?? []).length > policy.contracts.length || (n.maxSlippageBps ?? 50) > ((policy as any).maxSlippageBps ?? 50);
      return json({ message: "Update Quayline policy", widening });
    }
    if (p === "/api/policy") { Object.assign(policy, (await body(req)).policy); return json({ ok: true }); }
    if (p === "/api/settings") { const b = await body(req); settings[b.k] = b.v; return json({ ok: true }); }
    if (p === "/api/contacts" && req.method === "GET") return json(contacts);
    if (p === "/api/budgets") return json({ budgets: policy.budgets.map((b) => ({ id: b.id, label: b.label ?? null, category: b.category ?? b.id, members: (b.contacts ?? [b.contact]).map((c: string) => ({ contact: c, payee: contacts.find((x) => x.id === c)?.label ?? null })),
      token: policy.tokens.find((t) => t.address.toLowerCase() === b.token.toLowerCase())?.symbol ?? "?", limit: "60", used: "47.5", remaining: "12.5",
      window: b.start ? { kind: "fixed", start: b.start, end: b.end, state: "active" } : { kind: "rolling", period_days: b.periodDays }, hard: !!b.hard, active: true })) });
    if (p === "/api/expenses" && req.method === "POST") return json({ id: 1 });
    if (p === "/api/contacts" && req.method === "POST") { const b = await body(req); const c = { id: `contact:${String(b.label).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, label: b.label, address: b.address ?? ALICE, prov: "ADDRESS_BOOK", confirmed: true }; contacts.push(c); return json(c); }
    if (p.startsWith("/api/contacts/") && req.method === "DELETE") { const id = decodeURIComponent(p.slice("/api/contacts/".length)); contacts = contacts.filter((c) => c.id !== id); return json({ ok: true }); }
    if (p === "/api/permissions") return json(permissions);
    if (/^\/api\/permissions\/[^/]+\/revoke$/.test(p)) return json({ ok: true, approval: approvals.get(hexId("a")) });
    if (p === "/api/schedules" && req.method === "GET") return json(schedules);
    if (p === "/api/audit") return json(audit());
    if (p === "/api/memos" && req.method === "GET") return json(memos);
    if (p === "/api/memos" && req.method === "DELETE") { const n = memos.length; memos = []; return json({ ok: true, deleted: n }); }
    if (p.startsWith("/api/memos/") && req.method === "DELETE") { const id = Number(p.split("/").pop()); memos = memos.filter((x) => x.id !== id); return json({ ok: true, deleted: 1 }); }
    if (p === "/api/delete-all") return json({ ok: (await body(req)).confirm === "DELETE" });
    if (p === "/api/chat/documents") return json({ status: "waiting", document: "doc:abcdefghijklmnopqrstuvwxyz", expires: String(now() + 600), intakeUrl: "http://127.0.0.1:5176/?doc=doc:abcdefghijklmnopqrstuvwxyz" });
    if (p.startsWith("/api/documents/")) return json({ document: "doc:abcdefghijklmnopqrstuvwxyz", status: "waiting", expires: String(now() + 600) });
    json({ error: "not found" }, 404);
  } catch (e) { if (e instanceof SyntaxError) json({ error: "Expected a JSON object" }, 400); else json({ error: "Fixture request failed" }, 500); }
}).listen(PORT, "127.0.0.1", () => console.log(`mock orchestrator on http://127.0.0.1:${PORT}`));
