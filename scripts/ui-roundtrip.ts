// Drives one chat -> pending approval -> approve -> signed round trip through the REAL stack on ALTERNATE UI ports,
// using node fetch with the same Origin headers the browsers send (no browser needed). Also checks that both Vite apps serve.
// Each window's token (DECISIONS V-014) is read from QUAYLINE_HOME, as the stack launcher does (TEST-ONLY stand-in for the human).
//   npx tsx scripts/ui-roundtrip.ts        env: QUAYLINE_CHAT_PORT (5183), QUAYLINE_APPROVAL_PORT (5184)
import { createPublicClient, createWalletClient, defineChain, getAddress, http, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { startStack } from "./dev-stack.ts";
import { TOKEN_HEADER, readWindowTokens } from "../packages/orchestrator/src/windowAuth.ts";

const chatPort = Number(process.env.QUAYLINE_CHAT_PORT ?? 5183), approvalPort = Number(process.env.QUAYLINE_APPROVAL_PORT ?? 5184);
const CHAT = `http://127.0.0.1:${chatPort}`, APPROVAL = `http://127.0.0.1:${approvalPort}`;
let fails = 0;
const ck = (n: string, ok: boolean, d?: unknown) => { if (!ok) fails++; console.log(`${ok ? "ok  " : "FAIL"} ${n}${!ok && d !== undefined ? "  <- " + JSON.stringify(d).slice(0, 300) : ""}`); };

const S = await startStack({ ui: true, chatPort, approvalPort });
try {
  const T = readWindowTokens(S.home);
  // the token follows the window: Origin :approval -> approval token, anything else -> chat token; `token: null` sends none
  const api = async (path: string, o: { method?: string; body?: unknown; origin?: string; token?: string | null } = {}) => {
    const tok = o.token === undefined ? (o.origin === APPROVAL ? T.approval : T.chat) : o.token;
    const r = await fetch(S.orchUrl + path, { method: o.method ?? (o.body !== undefined ? "POST" : "GET"),
      headers: { ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...(o.origin ? { origin: o.origin } : {}), ...(tok ? { [TOKEN_HEADER]: tok } : {}) }, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
    const t = await r.text(); let j: any; try { j = JSON.parse(t); } catch { j = { raw: t }; } return Object.assign(j, { __http: r.status, __headers: r.headers });
  };
  // 1. both Vite apps serve their page and entry module
  for (const [n, u] of [["chat", CHAT], ["approval", APPROVAL]] as const) {
    const html = await (await fetch(u + "/")).text();
    const m = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].find((x) => !x[1]!.startsWith("/@vite"));
    const js = m ? await fetch(new URL(m[1]!, u + "/")) : null;
    ck(`${n} UI serves index.html on ${u}`, /<html/i.test(html) && !!m, html.slice(0, 80));
    ck(`${n} UI entry module ${m?.[1]} (HTTP ${js?.status})`, js?.status === 200);
  }
  // 2. CORS: preflight from the alternate origins is allowed; default ports are no longer allowed
  const pre = (origin: string) => fetch(S.orchUrl + "/api/chat", { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": `content-type, ${TOKEN_HEADER}` } });
  const p1 = await pre(CHAT);
  ck("preflight from the chat origin: allow-origin echoes it", p1.status === 204 && p1.headers.get("access-control-allow-origin") === CHAT, [p1.status, Object.fromEntries(p1.headers)]);
  ck("preflight allows the window-token header", (p1.headers.get("access-control-allow-headers") ?? "").includes(TOKEN_HEADER), p1.headers.get("access-control-allow-headers"));
  const p2 = await pre("http://127.0.0.1:5173");
  ck("origin on the default port (not configured) is refused", p2.status === 403, p2.status);

  const alice = getAddress(privateKeyToAccount(generatePrivateKey()).address);
  const add = await api("/api/contacts", { body: { label: "Alice", address: alice }, origin: CHAT });
  ck("POST /api/contacts -> id is contact:<slug>", add.id === "contact:alice", add);
  const list = await api("/api/contacts", { origin: CHAT });
  ck("GET /api/contacts lists it", Array.isArray(list) && list.some((c: any) => c.id === "contact:alice"));

  // 3. chat -> pending approval
  const t0 = Date.now();
  const chat = await api("/api/chat", { body: { text: "Send Alice 0.01 ETH", origin: CHAT }, origin: CHAT });
  console.log(`chat -> ${chat.status} (${Date.now() - t0} ms) ${chat.verdict?.kind}/${chat.verdict?.rule}`);
  ck("chat returns pending_approval + ApprovalView", chat.status === "pending_approval" && chat.approval?.approvalId, chat);
  const mc = (chat.modelCalls ?? []).find((c: any) => !c.error);
  ck("chat response shows the model call: exact messages sent + raw reply", !!mc && mc.messages?.at(-1)?.content?.includes("REQUEST: Send Alice 0.01 ETH") && typeof mc.raw === "string" && mc.raw.length > 0, chat.modelCalls?.map((c: any) => ({ runtime: c.runtime, error: c.error })));
  console.log(`model call: ${mc?.runtime} ${mc?.model} ${mc?.ms} ms; raw reply: ${mc?.raw}`);
  const a = chat.approval;
  ck("CORS header on the chat response is the chat origin", chat.__headers.get("access-control-allow-origin") === CHAT);
  // 4. approval window polls pending with its own origin
  const pend = await api("/api/approvals/pending", { origin: APPROVAL });
  ck("approval origin sees it in GET /api/approvals/pending", Array.isArray(pend) && pend.some((v: any) => v.approvalId === a.approvalId));
  const one = await api(`/api/approvals/${a.approvalId}`, { origin: APPROVAL });
  ck("GET /api/approvals/:id returns the same view", one.approvalId === a.approvalId && one.decoded?.from === S.user.address, one.decoded);
  // 5. chat origin cannot approve; approval origin can
  ck("chat origin approve -> 403", (await api(`/api/approvals/${a.approvalId}/approve`, { body: {}, origin: CHAT })).__http === 403);
  ck("forged approval Origin, no token -> 401", (await api(`/api/approvals/${a.approvalId}/approve`, { body: {}, origin: APPROVAL, token: null })).__http === 401);
  ck("forged approval Origin, chat token -> 401", (await api(`/api/approvals/${a.approvalId}/approve`, { body: {}, origin: APPROVAL, token: T.chat })).__http === 401);
  const ap = await api(`/api/approvals/${a.approvalId}/approve`, { body: {}, origin: APPROVAL });
  ck("approval origin approve -> ok + exact tx", ap.ok === true && JSON.stringify(ap.tx) === JSON.stringify(a.tx), ap);
  // 6. MetaMask stand-in sends the tx, approval window posts the hash
  const chain = defineChain({ id: 11155111, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [S.forkUrl] } } });
  const acct = privateKeyToAccount(S.user.key!);
  const wallet = createWalletClient({ account: acct, chain, transport: http(S.forkUrl) });
  const pub = createPublicClient({ chain, transport: http(S.forkUrl) });
  const tx = ap.tx;
  const hash: Hex = await wallet.sendTransaction({ to: tx.to as Address, value: BigInt(tx.value), data: tx.data, gas: BigInt(tx.gas), nonce: Number(tx.nonce), maxFeePerGas: BigInt(tx.maxFeePerGas), maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas), chain });
  const rc = await pub.waitForTransactionReceipt({ hash });
  ck("tx mined", rc.status === "success");
  const sg = await api(`/api/approvals/${a.approvalId}/signed`, { body: { txHash: hash }, origin: APPROVAL });
  ck("POST /signed ok", sg.ok === true, sg);
  const aud = await api("/api/audit?limit=20", { origin: CHAT });
  ck("GET /api/audit has the signed line", aud.some((l: any) => l.signed?.tx_hash === hash));
  ck("approval no longer pending", !(await api("/api/approvals/pending", { origin: APPROVAL })).some((v: any) => v.approvalId === a.approvalId));
  const bal = await pub.getBalance({ address: alice });
  ck("Alice received 0.01 ETH", bal === 10n ** 16n, bal);
  const del = await api(`/api/contacts/${encodeURIComponent("contact:alice")}`, { method: "DELETE", origin: CHAT });
  ck("DELETE /api/contacts/contact%3Aalice ok", del.ok === true, del);
} finally { await S.stop(); }
console.log(fails ? `\n${fails} FAILED` : "\nall round-trip checks passed");
process.exit(fails ? 1 : 0);
