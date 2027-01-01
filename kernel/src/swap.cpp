// V-047: token swaps on Uniswap v3 (Sepolia) from two fixed templates, and their check.
//
// A swap is two SEQUENTIAL approvals, each one transaction (contracts/kernel-protocol.md "swap"):
//   step "approve": tokenIn.approve(SwapRouter02, amountIn)  (ERC-20 in only; exact amount, the pinned router, never unlimited)
//   step "swap":    SwapRouter02.multicall(deadline, [exactInputSingle(...)])            ETH or ERC-20 out to the user
//                   SwapRouter02.multicall(deadline, [exactInputSingle(... -> router), unwrapWETH9(minOut, user)])   ETH out
// The router, the factory, WETH and the pool init code hash are constants here (not policy): a policy edit cannot point a swap at
// another contract. The pool is derived by CREATE2, so the only events a swap may emit are that pool's Swap and WETH's
// Deposit / Withdrawal. The quote is untrusted input: the bound is minOut (>= the floor from the policy's slippage) and the simulation.
#include "swap.hpp"

namespace kernel {

namespace {

const std::string kZeroAddr = "0x0000000000000000000000000000000000000000";
// contracts/chain.json "uniswapV3" (Sepolia). kernel/tests/test_swap.cpp checks these equal that file.
const SwapChain kSepolia{11155111, "0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e", "0x0227628f3f023bb0b980b67d528571c95c6dac1c",
                         "0xfff9976782d46cc05630d1f6ebab18b2324d6b14", "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54"};
const char* kSwapTopic = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";      // Swap(address,address,int256,int256,uint160,uint128,int24)
const char* kDepositTopic = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";   // Deposit(address,uint256)
const char* kWithdrawalTopic = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65"; // Withdrawal(address,uint256)
constexpr uint64_t kMaxDeadlineSeconds = 1800;
constexpr uint64_t kDefaultSlippageBps = 50;

Verdict V(const char* kind, const std::string& reason, const char* rule) {
  Verdict v; v.kind = kind; v.reason = reason; v.rule = rule; return v;
}
U256 map_get(const std::map<std::string, U256>& m, const std::string& k) {
  auto it = m.find(k);
  return it == m.end() ? U256() : it->second;
}
const json* opt(const json& o, const char* k) {
  if (!o.is_object()) return nullptr;
  auto it = o.find(k);
  return (it == o.end() || it->is_null()) ? nullptr : &*it;
}

// ---------------------------------------------------------------- ABI words
void put_word(Bytes& d, const U256& v) { auto be = v.to_be(); d.insert(d.end(), be.begin(), be.end()); }
void put_u64(Bytes& d, uint64_t v) { put_word(d, U256::from_u64(v)); }
void put_addr(Bytes& d, const std::string& a) { d.insert(d.end(), 12, 0); Bytes b = from_hex(a); d.insert(d.end(), b.begin(), b.end()); }
void put_sel(Bytes& d, const char* sig) { Bytes s = from_hex(selector_hex(sig)); d.insert(d.end(), s.begin(), s.end()); }

const char* kEis = "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))";
const char* kMulticall = "multicall(uint256,bytes[])";
const char* kUnwrap = "unwrapWETH9(uint256,address)";

Bytes eis_calldata(const std::string& tin, const std::string& tout, uint64_t fee, const std::string& recipient, const U256& amountIn, const U256& minOut) {
  Bytes d;
  put_sel(d, kEis);
  put_addr(d, tin); put_addr(d, tout); put_u64(d, fee); put_addr(d, recipient); put_word(d, amountIn); put_word(d, minOut); put_u64(d, 0);
  return d;
}
Bytes unwrap_calldata(const U256& minOut, const std::string& to) {
  Bytes d;
  put_sel(d, kUnwrap);
  put_word(d, minOut); put_addr(d, to);
  return d;
}
Bytes multicall_calldata(uint64_t deadline, const std::vector<Bytes>& calls) {
  Bytes d;
  put_sel(d, kMulticall);
  put_u64(d, deadline);
  put_u64(d, 64);                       // offset of the bytes[] (after the two head words)
  put_u64(d, calls.size());
  uint64_t off = 32 * calls.size();     // element offsets are relative to the start of the offsets area
  for (const auto& c : calls) { put_u64(d, off); off += 32 + ((c.size() + 31) / 32) * 32; }
  for (const auto& c : calls) {
    put_u64(d, c.size());
    d.insert(d.end(), c.begin(), c.end());
    d.insert(d.end(), (32 - c.size() % 32) % 32, 0);
  }
  return d;
}
Bytes approve_calldata(const std::string& spender, const U256& amount) {
  Bytes d;
  put_sel(d, "approve(address,uint256)");
  put_addr(d, spender); put_word(d, amount);
  return d;
}

// ---------------------------------------------------------------- the swap terms of a ResolvedIntent
struct Terms {
  std::string step;
  Token tokenOut;
  uint64_t fee = 0, slippageBps = 0, deadline = 0;
  U256 quotedOut, minOut;
};
Token parse_tok(const json& j, const char* what) {
  if (!j.is_object()) bad(std::string(what) + " must be a Token object");
  Token t;
  const json* a = opt(j, "address");
  if (!a || !a->is_string() || !is_address(a->get_ref<const std::string&>())) bad(std::string(what) + ".address must be a lowercase address");
  t.address = a->get<std::string>();
  if (const json* s = opt(j, "symbol")) { if (!s->is_string()) bad(std::string(what) + ".symbol"); t.symbol = s->get<std::string>(); }
  if (const json* d = opt(j, "decimals")) { if (!d->is_number_unsigned() || d->get<uint64_t>() > 255) bad(std::string(what) + ".decimals"); t.decimals = d->get<unsigned>(); }
  return t;
}
uint64_t small_uint(const json& o, const char* k, uint64_t max) {
  const json* v = opt(o, k);
  if (!v || !v->is_number_unsigned() || v->get<uint64_t>() > max) bad(std::string("intent.swap.") + k + " must be an integer <= " + std::to_string(max));
  return v->get<uint64_t>();
}
Terms parse_terms(const json& intent) {
  const json* s = opt(intent, "swap");
  if (!s || !s->is_object()) bad("intent.swap required for a swap");
  Terms t;
  const json* st = opt(*s, "step");
  if (!st || !st->is_string() || (st->get<std::string>() != "approve" && st->get<std::string>() != "swap")) bad("intent.swap.step must be \"approve\" or \"swap\"");
  t.step = st->get<std::string>();
  const json* to = opt(*s, "tokenOut");
  if (!to) bad("intent.swap.tokenOut required");
  t.tokenOut = parse_tok(*to, "intent.swap.tokenOut");
  t.fee = small_uint(*s, "fee", 1000000);
  t.slippageBps = small_uint(*s, "slippageBps", 10000);
  t.quotedOut = parse_dec(s->value("quotedOut", json()), "intent.swap.quotedOut");
  t.minOut = parse_dec(s->value("minOut", json()), "intent.swap.minOut");
  t.deadline = parse_u64_dec(s->value("deadline", json()), "intent.swap.deadline");
  return t;
}

uint64_t policy_slippage(const json& p) {
  const json* pol = opt(p, "policy");
  const json* v = pol ? opt(*pol, "maxSlippageBps") : nullptr;
  if (!v) return kDefaultSlippageBps;           // absent = the default (V-047), never "unlimited"
  if (!v->is_number_unsigned() || v->get<uint64_t>() > 10000) bad("policy.maxSlippageBps must be an integer 0..10000");
  return v->get<uint64_t>();
}

// ---------------------------------------------------------------- simulation diff (full detail, unlike transfer's counts)
struct Diff {
  bool reverted = false;
  struct Mv { std::string token, from, to; U256 amount; };   // token = 0x0 for ETH
  std::vector<Mv> moves;
  struct Ap { std::string token, owner, spender; U256 amount; std::string kind; };
  std::vector<Ap> approvals;
  size_t codeChanges = 0, nftTransfers = 0;
  struct Ev { std::string address, topic0; };
  std::vector<Ev> events;
  struct Al { std::string token, owner, spender; U256 amount; };
  std::vector<Al> allowancesAfter;
  bool hasAllowances = false;
};
std::string addr_of(const json& o, const char* k) {
  const json* v = opt(o, k);
  if (!v || !v->is_string() || !is_address(v->get_ref<const std::string&>())) bad(std::string("simDiff entry ") + k + " must be a lowercase address");
  return v->get<std::string>();
}
const json& arr_of(const json& o, const char* k) {
  if (!o.contains(k) || !o[k].is_array()) bad(std::string("simDiff.") + k + " must be an array");
  return o[k];
}
Diff parse_diff(const json& j) {
  if (!j.is_object()) bad("simDiff must be an object");
  Diff d;
  if (!j.contains("reverted") || !j["reverted"].is_boolean()) bad("simDiff.reverted must be boolean");
  d.reverted = j["reverted"].get<bool>();
  for (const auto& e : arr_of(j, "ethTransfers")) d.moves.push_back({kZeroAddr, addr_of(e, "from"), addr_of(e, "to"), parse_dec(e.value("amount", json()), "simDiff amount")});
  for (const auto& e : arr_of(j, "erc20Transfers")) d.moves.push_back({addr_of(e, "token"), addr_of(e, "from"), addr_of(e, "to"), parse_dec(e.value("amount", json()), "simDiff amount")});
  for (const auto& e : arr_of(j, "approvals"))
    d.approvals.push_back({addr_of(e, "token"), addr_of(e, "owner"), addr_of(e, "spender"), parse_dec(e.value("amount", json()), "simDiff amount"), e.value("kind", std::string())});
  d.codeChanges = arr_of(j, "codeChanges").size();
  if (const json* n = opt(j, "nftTransfers")) { if (!n->is_array()) bad("simDiff.nftTransfers must be an array"); d.nftTransfers = n->size(); }   // V-046 field
  for (const auto& e : arr_of(j, "unknownEvents")) {
    const json* t = opt(e, "topic0");
    d.events.push_back({addr_of(e, "address"), t && t->is_string() ? lower(t->get<std::string>()) : std::string()});
  }
  if (const json* a = opt(j, "allowancesAfter")) {
    if (!a->is_array()) bad("simDiff.allowancesAfter must be an array");
    d.hasAllowances = true;
    for (const auto& e : *a) d.allowancesAfter.push_back({addr_of(e, "token"), addr_of(e, "owner"), addr_of(e, "spender"), parse_dec(e.value("amount", json()), "simDiff amount")});
  }
  return d;
}

// ---------------------------------------------------------------- helpers
bool is_eth(const std::string& a) { return a == kZeroAddr; }
std::string router_token(const SwapChain& c, const std::string& a) { return is_eth(a) ? c.weth : a; }

struct Ctx {
  const json& intentJson;
  uint64_t now, expiry;
  Bytes payload;
  const json* simDiff;
  Verdict approve(const char* kind, const std::string& reason, const char* rule) const {
    Verdict v = V(kind, reason, rule);
    ApprovalParts a = compute_approval(intentJson, payload, simDiff, expiry);
    v.approvalId = a.approvalId;
    v.expiry = std::to_string(expiry);
    return v;
  }
};

// Why a swap-step tx differs from the template, as specifically as the calldata allows.
Verdict diagnose_swap_tx(const SwapChain& c, const Tx& tx, const std::string& expectedRecipient) {
  if (tx.to != c.router) return V("DENY", "the swap must go to the pinned Uniswap SwapRouter02 and this transaction goes elsewhere", "SWAP_ROUTER");
  // multicall(deadline, [exactInputSingle(..., recipient, ...), ...]): find the inner recipient if the shape allows
  const Bytes& d = tx.data;
  if (d.size() >= 4 + 32 * 5 && to_hex(d.data(), 4) == selector_hex(kMulticall)) {
    size_t first = 4 + 64 + 32;   // after selector, deadline, offset, length: the first element's offset word
    if (d.size() >= first + 32) {
      auto rel = U256::from_be(d.data() + first, 32).to_u64();
      if (rel && *rel < d.size()) {
        size_t el = 4 + 64 + 32 + *rel;   // start of the element's length word
        size_t body = el + 32;
        if (d.size() >= body + 4 + 32 * 4 && to_hex(d.data() + body, 4) == selector_hex(kEis)) {
          std::string rcpt = to_hex(d.data() + body + 4 + 32 * 3 + 12, 20);
          if (rcpt != expectedRecipient) return V("DENY", "the swap would pay its output to another address than your account", "SWAP_RECIPIENT");
        }
      }
    }
  }
  return V("DENY", "transaction differs from the fixed swap template", "TEMPLATE_MISMATCH");
}
Verdict diagnose_approve_tx(const SwapChain& c, const Tx& tx, const std::string& tokenIn, const U256& amountIn) {
  const Bytes& d = tx.data;
  if (d.size() == 68 && to_hex(d.data(), 4) == selector_hex("approve(address,uint256)")) {
    std::string spender = to_hex(d.data() + 4 + 12, 20);
    U256 amt = U256::from_be(d.data() + 36, 32);
    if (amt >= U256::pow2(255)) return V("DENY", "unlimited token approval", "BLOCKED_SIGNATURE_TYPE");
    if (spender != c.router) return V("DENY", "the approval must name the pinned Uniswap SwapRouter02 as spender", "SWAP_SPENDER");
    if (amt != amountIn) return V("DENY", "the approval must be for exactly the amount you swap", "SWAP_APPROVE_AMOUNT");
    if (tx.to != tokenIn) return V("DENY", "the approval is on another token contract than the one you swap", "TEMPLATE_MISMATCH");
  }
  return V("DENY", "transaction differs from the fixed approve template", "TEMPLATE_MISMATCH");
}

}  // namespace

const SwapChain* swap_chain(uint64_t chainId) { return chainId == kSepolia.chainId ? &kSepolia : nullptr; }

std::string uniswap_pool(const SwapChain& c, const std::string& a, const std::string& b, uint64_t fee) {
  const std::string& t0 = a < b ? a : b;
  const std::string& t1 = a < b ? b : a;
  Bytes enc;
  put_addr(enc, t0); put_addr(enc, t1); put_u64(enc, fee);
  Bytes salt = keccak256(enc);
  Bytes pre = {0xff};
  Bytes f = from_hex(c.factory), h = from_hex(c.initCodeHash);
  pre.insert(pre.end(), f.begin(), f.end());
  pre.insert(pre.end(), salt.begin(), salt.end());
  pre.insert(pre.end(), h.begin(), h.end());
  Bytes k = keccak256(pre);
  return to_hex(k.data() + 12, 20);
}

Tx build_swap_tx(const Intent& in, const json& intentJson) {
  const SwapChain* c = swap_chain(in.chainId);
  if (!c) throw KernelError("NO_TEMPLATE", "no swap template for this chain");
  if (!in.hasToken || !in.hasAmount) bad("token and amount required");
  Terms t = parse_terms(intentJson);
  Tx tx;
  tx.chainId = in.chainId;
  if (t.step == "approve") {
    if (is_eth(in.token.address)) throw KernelError("NO_TEMPLATE", "ETH needs no approval");
    tx.to = in.token.address;
    tx.data = approve_calldata(c->router, in.amount);
    return tx;
  }
  const bool ethIn = is_eth(in.token.address), ethOut = is_eth(t.tokenOut.address);
  std::vector<Bytes> calls;
  calls.push_back(eis_calldata(router_token(*c, in.token.address), router_token(*c, t.tokenOut.address), t.fee, ethOut ? c->router : in.from, in.amount, t.minOut));
  if (ethOut) calls.push_back(unwrap_calldata(t.minOut, in.from));
  tx.to = c->router;
  tx.value = ethIn ? in.amount : U256();
  tx.data = multicall_calldata(t.deadline, calls);
  return tx;
}

json method_build_swap(const json& p, const Intent& in) {
  Tx t = build_swap_tx(in, p["intent"]);
  t.nonce = parse_dec(p.value("nonce", json()), "nonce");
  if (t.nonce > U256::from_u64((1ULL << 53) - 1)) bad("nonce exceeds 2^53-1");
  t.maxFeePerGas = parse_dec(p.value("maxFeePerGas", json()), "maxFeePerGas");
  t.maxPriorityFeePerGas = parse_dec(p.value("maxPriorityFeePerGas", json()), "maxPriorityFeePerGas");
  t.gas = parse_dec(p.value("gas", json()), "gas");
  return json{{"tx", tx_to_json(t)}};
}

Verdict check_swap(const json& p, const Intent& in, const Policy& pol, uint64_t now) {
  Terms t;
  try { t = parse_terms(p["intent"]); }
  catch (const KernelError& e) { return V("DENY", std::string("malformed swap: ") + e.what(), "SWAP_MALFORMED"); }
  const bool approveStep = t.step == "approve";
  // 1-2: chain, both tokens on the allowlist (by contract address, with matching metadata)
  if (!pol.chain_allowed(in.chainId)) return V("DENY", "chain not allowed by policy", "CHAIN_NOT_ALLOWED");
  const SwapChain* c = swap_chain(in.chainId);
  if (!c) return V("DENY", "swaps are only supported on Sepolia", "SWAP_UNSUPPORTED_CHAIN");
  auto listed = [&](const Token& x) {
    const Token* k = pol.find_token(x.address);
    return k && k->decimals == x.decimals && (k->symbol.empty() || k->symbol == x.symbol);
  };
  if (!in.hasToken || !listed(in.token)) return V("DENY", "the token you swap from is not in your token list (matching on contract address)", "TOKEN_NOT_ALLOWLISTED");
  if (!listed(t.tokenOut)) return V("DENY", "the token you swap to is not in your token list (matching on contract address)", "TOKEN_NOT_ALLOWLISTED");
  if (router_token(*c, in.token.address) == router_token(*c, t.tokenOut.address)) return V("DENY", "both sides of the swap are the same token", "SWAP_SAME_TOKEN");
  // 3-5: amount and the caps of the token you pay with (a swap spends it like a payment)
  if (!in.hasAmount || in.amount.is_zero()) return V("CLARIFY", "amount is missing or zero", "AMOUNT_MISSING");
  if (in.amount > map_get(pol.perTxCap, in.token.address)) return V("DENY", "amount exceeds the per-transaction cap", "PER_TX_CAP");
  auto spent = parse_spent(p.contains("spentToday") ? p["spentToday"] : json());
  if (add_sat(map_get(spent, in.token.address), in.amount) > map_get(pol.dailyCap, in.token.address))
    return V("DENY", "amount would exceed today's spending cap", "DAILY_CAP");
  // 6-8: pool fee tier, minimum output against the policy's slippage, deadline
  if (t.fee != 100 && t.fee != 500 && t.fee != 3000 && t.fee != 10000) return V("DENY", "not a Uniswap v3 fee tier", "SWAP_FEE_TIER");
  const uint64_t maxBps = policy_slippage(p);
  if (t.slippageBps > maxBps) return V("DENY", "slippage is above the maximum in your policy", "SWAP_SLIPPAGE");
  // floor = quotedOut x (1 - maxBps/10000); checked without division: minOut x 10000 >= quotedOut x (10000 - maxBps)
  if (t.quotedOut.is_zero() || t.minOut.is_zero() || t.minOut > t.quotedOut ||
      mul_sat(t.minOut, U256::from_u64(10000)) < mul_sat(t.quotedOut, U256::from_u64(10000 - maxBps)))
    return V("DENY", "minimum output is below the floor set by the quote and your maximum slippage", "SWAP_MIN_OUT");
  if (t.deadline <= now || t.deadline - now > kMaxDeadlineSeconds) return V("DENY", "swap deadline is in the past or too far ahead", "SWAP_DEADLINE");
  if (approveStep && is_eth(in.token.address)) return V("DENY", "ETH needs no approval step", "TEMPLATE_MISMATCH");

  // 9: the tx equals the template
  if (!p.contains("tx") || p["tx"].is_null()) return V("DENY", "no transaction supplied to compare with the template", "TEMPLATE_MISMATCH");
  Tx tx = parse_tx(p["tx"]);
  Tx exp = build_swap_tx(in, p["intent"]);
  if (tx.to != exp.to || tx.value != exp.value || tx.data != exp.data)
    return approveStep ? diagnose_approve_tx(*c, tx, in.token.address, in.amount) : diagnose_swap_tx(*c, tx, is_eth(t.tokenOut.address) ? c->router : in.from);
  // 10: fees, chain
  if (mul_sat(tx.gas, tx.maxFeePerGas) > pol.maxFeeWei || tx.gas > pol.maxGas || tx.maxPriorityFeePerGas > tx.maxFeePerGas)
    return V("DENY", "gas or fee outside policy limits", "FEE_SANITY");
  if (tx.chainId != in.chainId) return V("DENY", "transaction chain differs from intent chain", "CHAIN_MISMATCH");
  // 11: simulation
  if (!p.contains("simDiff") || p["simDiff"].is_null()) return V("DENY", "no simulation supplied", "NOT_SIMULATED");
  const json& sd = p["simDiff"];
  Diff d = parse_diff(sd);
  if (d.reverted) return V("DENY", "simulation reverted", "SIM_REVERTED");
  if (d.codeChanges) return V("DENY", "simulation shows code changes", "FORBIDDEN_SIDE_EFFECT");
  if (d.nftTransfers) return V("DENY", "simulation moves an NFT", "FORBIDDEN_SIDE_EFFECT");
  Ctx ctx{p["intent"], now, 0, serialize_tx(tx), &sd};
  if (pol.approvalTtl > UINT64_MAX - now) bad("approval expiry overflows");
  ctx.expiry = now + pol.approvalTtl;

  if (approveStep) {
    // exactly one Approval(user -> router, amountIn) on tokenIn, nothing else
    bool ok = d.moves.empty() && d.events.empty() && d.approvals.size() == 1 && d.approvals[0].kind == "erc20" && d.approvals[0].token == in.token.address &&
              d.approvals[0].owner == in.from && d.approvals[0].spender == c->router && d.approvals[0].amount == in.amount;
    if (!ok) return V("DENY", "simulated effects differ from an exact approval of the swap amount to the router", "SIM_DIFF_MISMATCH");
    for (const auto& a : d.allowancesAfter) if (a.amount != in.amount || a.spender != c->router) return V("DENY", "allowance after the approval differs from the swap amount", "SIM_DIFF_MISMATCH");
    return ctx.approve("ALLOW", "exact approval of the swap amount to the Uniswap router", "SWAP_APPROVE_OK");
  }

  const bool ethIn = is_eth(in.token.address), ethOut = is_eth(t.tokenOut.address);
  // approvals: only the router spending the user's tokenIn (some ERC-20s log the lowered allowance on transferFrom)
  for (const auto& a : d.approvals)
    if (a.kind != "erc20" || a.token != in.token.address || a.owner != in.from || a.spender != c->router)
      return V("DENY", "simulation shows an approval other than the router spending the swapped token", "FORBIDDEN_SIDE_EFFECT");
  // events: the derived pool's Swap (exactly once), WETH Deposit (ETH in) / Withdrawal (ETH out); anything else is refused
  const std::string pool = uniswap_pool(*c, router_token(*c, in.token.address), router_token(*c, t.tokenOut.address), t.fee);
  size_t swaps = 0;
  for (const auto& e : d.events) {
    if (e.address == pool && e.topic0 == kSwapTopic) { ++swaps; continue; }
    if (e.address == c->weth && ((ethIn && e.topic0 == kDepositTopic) || (ethOut && e.topic0 == kWithdrawalTopic))) continue;
    return V("DENY", "simulation shows events from other contracts than the Uniswap pool and WETH", "FORBIDDEN_SIDE_EFFECT");
  }
  if (swaps != 1) return V("DENY", "simulation does not show exactly one swap in the expected pool", "SIM_DIFF_MISMATCH");
  // your balances: exactly -amountIn of tokenIn and at least +minOut of tokenOut; nothing else of yours moves
  U256 inOut, inIn, outIn, outOut;   // <token><direction>: tokenIn sent / received, tokenOut sent / received
  for (const auto& m : d.moves) {
    const bool fromMe = m.from == in.from, toMe = m.to == in.from;
    if (!fromMe && !toMe) continue;
    if (fromMe && toMe) return V("DENY", "simulation shows a transfer from your account to itself", "SIM_DIFF_MISMATCH");
    if (m.token == in.token.address) { if (fromMe) inOut = add_sat(inOut, m.amount); else inIn = add_sat(inIn, m.amount); }
    else if (m.token == t.tokenOut.address) { if (fromMe) outOut = add_sat(outOut, m.amount); else outIn = add_sat(outIn, m.amount); }
    else return V("DENY", "simulation moves a token of yours that is not part of this swap", "SIM_DIFF_MISMATCH");
  }
  if (inOut != in.amount || !inIn.is_zero() || !outOut.is_zero())
    return V("DENY", "simulation does not take exactly the amount you swap", "SIM_DIFF_MISMATCH");
  if (outIn < t.minOut) return V("DENY", "simulation pays out less than the minimum output", "SIM_DIFF_MISMATCH");
  // no allowance left: for an ERC-20 in, the simulator reads allowance(user, router) after the swap; it must be there and 0
  if (!ethIn) {
    bool seen = false;
    for (const auto& a : d.allowancesAfter) {
      if (!a.amount.is_zero()) return V("DENY", "an allowance would be left after the swap", "SWAP_ALLOWANCE_LEFT");
      if (a.token == in.token.address && a.owner == in.from && a.spender == c->router) seen = true;
    }
    if (!seen) return V("DENY", "the simulation did not report the allowance left after the swap", "SWAP_ALLOWANCE_LEFT");
  }
  return ctx.approve("ALLOW", "swap within your policy; the price is not a market price on a testnet", "SWAP_OK");
}

}  // namespace kernel
