#include <algorithm>
#include <functional>

#include "internal.hpp"
#include "swap.hpp"

namespace kernel {

json Verdict::to_json() const {
  json j = {{"kind", kind}, {"reason", reason}, {"rule", rule}};
  if (approvalId) j["approvalId"] = *approvalId;
  if (expiry) j["expiry"] = *expiry;
  return j;
}
json method_ping(const json&) { return json{{"version", "1"}, {"features", json::array({"budgets", "budgets2", "swap"})}}; }

namespace {

const U256 kZero;

U256 map_get(const std::map<std::string, U256>& m, const std::string& k) {
  auto it = m.find(k);
  return it == m.end() ? kZero : it->second;
}

Verdict V(const char* kind, const std::string& reason, const char* rule) {
  Verdict v;
  v.kind = kind; v.reason = reason; v.rule = rule;
  return v;
}

// ------------------------------------------------------------ SimDiff
struct SimDiff {
  bool reverted = false;
  struct Eth { std::string from, to; U256 amount; };
  struct Erc { std::string token, from, to; U256 amount; };
  std::vector<Eth> eth;
  std::vector<Erc> erc;
  size_t approvals = 0, codeChanges = 0, unknownEvents = 0;
  size_t nftTransfers = 0;  // V-046: an NFT moving is a side effect for every action but nft_transfer
};
const json& arr(const json& o, const char* k) {
  if (!o.contains(k) || !o[k].is_array()) bad(std::string("simDiff.") + k + " must be an array");
  return o[k];
}
std::string addr_field(const json& o, const char* k) {
  if (!o.is_object() || !o.contains(k) || !o[k].is_string() || !is_address(o[k].get_ref<const std::string&>()))
    bad(std::string("simDiff entry ") + k + " must be a lowercase address");
  return o[k].get<std::string>();
}
SimDiff parse_simdiff(const json& j) {
  if (!j.is_object()) bad("simDiff must be an object");
  SimDiff d;
  if (!j.contains("reverted") || !j["reverted"].is_boolean()) bad("simDiff.reverted must be boolean");
  d.reverted = j["reverted"].get<bool>();
  for (const auto& e : arr(j, "ethTransfers")) d.eth.push_back({addr_field(e, "from"), addr_field(e, "to"), parse_dec(e.value("amount", json()), "simDiff amount")});
  for (const auto& e : arr(j, "erc20Transfers"))
    d.erc.push_back({addr_field(e, "token"), addr_field(e, "from"), addr_field(e, "to"), parse_dec(e.value("amount", json()), "simDiff amount")});
  d.approvals = arr(j, "approvals").size();
  d.codeChanges = arr(j, "codeChanges").size();
  d.unknownEvents = arr(j, "unknownEvents").size();
  d.nftTransfers = static_cast<size_t>(simdiff_nft_count(j));  // V-046
  return d;
}
bool has_side_effect(const SimDiff& d) { return d.approvals || d.codeChanges || d.unknownEvents || d.nftTransfers; }

uint64_t get_now(const json& p) {
  if (!p.contains("now")) bad("now required");
  return parse_u64_dec(p["now"], "now");
}

// ------------------------------------------------------------ context
struct Ctx {
  const json& intentJson;
  const Intent& in;
  const Policy& pol;
  uint64_t now = 0, expiry = 0;
  Bytes payload;
  const json* simDiff = nullptr;
  Verdict approve(const char* kind, const std::string& reason, const char* rule) const {
    Verdict v = V(kind, reason, rule);
    ApprovalParts a = compute_approval(intentJson, payload, simDiff, expiry);
    v.approvalId = a.approvalId;
    v.expiry = std::to_string(expiry);
    return v;
  }
};
uint64_t expiry_of(uint64_t now, const Policy& pol) {
  if (pol.approvalTtl > UINT64_MAX - now) bad("approval expiry overflows");
  return now + pol.approvalTtl;
}

// ------------------------------------------------------------ steps shared by transfer / grant / redemption
std::optional<Verdict> step_chain_token(const Intent& in, const Policy& pol) {
  if (!pol.chain_allowed(in.chainId)) return V("DENY", "chain not allowed by policy", "CHAIN_NOT_ALLOWED");
  const Token* t = in.hasToken ? pol.find_token(in.token.address) : nullptr;
  if (!t) return V("DENY", "token contract is not on the allowlist (matching on contract address, not symbol)", "TOKEN_NOT_ALLOWLISTED");
  if (t->decimals != in.token.decimals || (!t->symbol.empty() && t->symbol != in.token.symbol))
    return V("DENY", "token metadata does not match the allowlisted token", "TOKEN_NOT_ALLOWLISTED");
  return std::nullopt;
}
std::optional<Verdict> step_provenance(const Intent& in) {
  if (!in.hasTo || in.to.prov == "NO_MATCH") return V("DENY", "model introduced an address", "ADDRESS_NOT_PROVENANCED");
  return std::nullopt;
}

// Steps 12-15. Returns a verdict when the recipient needs confirmation or is denied; nullopt = clean.
std::optional<Verdict> review_recipient(const Ctx& c) {
  const Intent& in = c.in;
  const Policy& pol = c.pol;
  bool inBook = pol.in_book(in.to.address);
  bool fresh = in.to.prov == "UNTRUSTED" || !inBook;
  // The cap first: a look-alike or homoglyph recipient is at least as suspect as any other new one, so its CONFIRM must not
  // let it skip the DENY a plain new address gets (a poisoned look-alike of a contact could otherwise take up to perTxCap).
  // The denial still names the look-alike / homoglyph finding, so nobody is led to save the address as a contact.
  if (fresh && in.amount > map_get(pol.newRecipientCap, in.token.address)) {
    std::string why = "amount exceeds the cap for new or untrusted recipients";
    if (in.to.label) {
      if (auto h = homoglyph_reason(*in.to.label)) why += "; also: " + *h + " (do not save this recipient as a contact)";
    }
    for (const auto& b : pol.book) {
      if (is_lookalike(in.to.address, b.address, pol.prefix, pol.suffix)) {
        why += "; also: the address resembles saved contact " + (b.label.empty() ? b.address : b.label) + " but differs (do not save it as a contact)";
        break;
      }
    }
    return c.approve("DENY", why, "NEW_RECIPIENT_CAP");
  }
  if (in.to.label) {
    if (auto why = homoglyph_reason(*in.to.label)) return c.approve("CONFIRM", *why, "HOMOGLYPH");
  }
  for (const auto& b : pol.book) {
    if (is_lookalike(in.to.address, b.address, pol.prefix, pol.suffix))
      return c.approve("CONFIRM", "recipient address resembles saved contact " + (b.label.empty() ? b.address : b.label) + " but differs", "LOOKALIKE");
  }
  if (fresh) {
    if (in.to.prov == "ENS_VERIFIED") return c.approve("CONFIRM", "ENS name resolved but the address is not saved in your contacts", "ENS_UNSAVED");
    return c.approve("CONFIRM", "new or untrusted recipient", "NEW_OR_UNTRUSTED_RECIPIENT");
  }
  return std::nullopt;
}

// ------------------------------------------------------------ transfer
Verdict check_transfer(const json& p, const Intent& in, const Policy& pol, uint64_t now) {
  auto spent = parse_spent(p.contains("spentToday") ? p["spentToday"] : json());
  std::optional<Tx> tx;
  if (p.contains("tx") && !p["tx"].is_null()) tx = parse_tx(p["tx"]);
  std::optional<SimDiff> diff;
  const json* sd = nullptr;
  if (p.contains("simDiff") && !p["simDiff"].is_null()) { diff = parse_simdiff(p["simDiff"]); sd = &p["simDiff"]; }

  if (auto v = step_chain_token(in, pol)) return *v;                       // 1, 2
  if (auto v = step_provenance(in)) return *v;                             // 3
  if (!in.hasAmount || in.amount.is_zero()) return V("CLARIFY", "amount is missing or zero", "AMOUNT_MISSING");  // 4
  if (in.amount > map_get(pol.perTxCap, in.token.address)) return V("DENY", "amount exceeds the per-transaction cap", "PER_TX_CAP");  // 5
  if (add_sat(map_get(spent, in.token.address), in.amount) > map_get(pol.dailyCap, in.token.address))
    return V("DENY", "amount would exceed today's spending cap", "DAILY_CAP");  // 6

  bool isEth = in.token.address == "0x0000000000000000000000000000000000000000";
  // 7: tx must equal build() output
  if (!tx) return V("DENY", "no transaction supplied to compare with the template", "TEMPLATE_MISMATCH");
  {
    std::string expTo = isEth ? in.to.address : in.token.address;
    U256 expValue = isEth ? in.amount : U256();
    Bytes expData = isEth ? Bytes() : transfer_calldata(in.to.address, in.amount);
    if (tx->to != expTo || tx->value != expValue || tx->data != expData) {
      CallDecode cd = decode_calldata(tx->to, tx->value, tx->data, &pol);
      bool blockedType = cd.blocked && cd.known && (cd.name == "approve" || cd.name == "increaseAllowance" || cd.name == "setApprovalForAll" || cd.name == "permit");
      if (blockedType) return V("DENY", cd.reason, "BLOCKED_SIGNATURE_TYPE");
      return V("DENY", "transaction differs from the fixed transfer template", "TEMPLATE_MISMATCH");
    }
  }
  // 8: fees, chain
  if (mul_sat(tx->gas, tx->maxFeePerGas) > pol.maxFeeWei || tx->gas > pol.maxGas || tx->maxPriorityFeePerGas > tx->maxFeePerGas)
    return V("DENY", "gas or fee outside policy limits", "FEE_SANITY");
  if (tx->chainId != in.chainId) return V("DENY", "transaction chain differs from intent chain", "CHAIN_MISMATCH");
  // 9
  if (!diff) return V("DENY", "no simulation supplied", "NOT_SIMULATED");
  if (diff->reverted) return V("DENY", "simulation reverted", "SIM_REVERTED");
  // 10
  bool match;
  if (isEth) {
    match = diff->eth.size() == 1 && diff->erc.empty() && diff->eth[0].from == in.from && diff->eth[0].to == in.to.address && diff->eth[0].amount == in.amount;
  } else {
    match = diff->erc.size() == 1 && diff->eth.empty() && diff->erc[0].token == in.token.address && diff->erc[0].from == in.from &&
            diff->erc[0].to == in.to.address && diff->erc[0].amount == in.amount;
  }
  if (!match) return V("DENY", "simulated effects differ from the stated transfer", "SIM_DIFF_MISMATCH");
  // 11
  if (has_side_effect(*diff)) return V("DENY", "simulation shows approvals, code changes or unknown events", "FORBIDDEN_SIDE_EFFECT");

  Ctx c{p["intent"], in, pol, now, expiry_of(now, pol), serialize_tx(*tx), sd};
  // 11b (V-042): a HARD budget the payment would exceed is a refusal. It runs before the recipient review (12-15) so that a
  // CONFIRM there cannot hide it. Usage missing for a hard budget that applies: refuse too (fail closed).
  std::optional<std::map<std::string, U256>> used;
  if (p.contains("budgetUsed") && !p["budgetUsed"].is_null()) used = parse_budget_used(p["budgetUsed"]);
  for (const auto& b : pol.budgets) {
    if (!b.hard || !b.covers(in.to.address, in.token.address)) continue;
    if (!used) return V("DENY", "a blocking budget applies to this payee but its usage was not supplied", "BUDGET_UNKNOWN");
    if (add_sat(map_get(*used, b.id), in.amount) > b.amount) return V("DENY", "this payment would exceed a budget that blocks payments over it", "BUDGET_HARD_EXCEEDED");
  }
  if (auto v = review_recipient(c)) return *v;  // 12-15
  // 15b: budget (allowance over a set of payees with a window, V-029/V-042). The orchestrator supplies budgetUsed = what was
  // already counted against it in its window; a payment that would exceed a soft budget needs the user's confirmation. This
  // rule runs only when everything above would ALLOW, so it can tighten a verdict but never loosen one.
  for (const auto& b : pol.budgets) {
    if (b.hard || !b.covers(in.to.address, in.token.address)) continue;
    if (!used) return c.approve("CONFIRM", "a budget applies to this payee but its usage was not supplied", "BUDGET_UNKNOWN");
    if (add_sat(map_get(*used, b.id), in.amount) > b.amount)
      return c.approve("CONFIRM", "this payment would exceed the budget set for this payee", "BUDGET_EXCEEDED");
  }
  return c.approve("ALLOW", "within policy", "POLICY_OK");  // 16
}

// ------------------------------------------------------------ grant_allowance
Verdict check_grant(const json& p, const Intent& in, const Policy& pol, uint64_t now) {
  if (auto v = step_chain_token(in, pol)) return *v;
  if (auto v = step_provenance(in)) return *v;
  if (!in.period || in.period->is_zero() || !in.expiry || in.expiry->is_zero()) return V("CLARIFY", "grant needs both a period and an expiry", "GRANT_UNBOUNDED");
  if (!in.hasAmount || in.amount.is_zero()) return V("CLARIFY", "amount is missing or zero", "AMOUNT_MISSING");
  if (in.amount > map_get(pol.perTxCap, in.token.address)) return V("DENY", "per-period amount exceeds the cap", "PER_TX_CAP");
  if (*in.period > pol.grantMaxPeriod) return V("DENY", "grant period exceeds policy maximum", "GRANT_PERIOD");
  if (*in.expiry > add_sat(U256::from_u64(now), pol.grantMaxExpiry)) return V("DENY", "grant expires later than policy allows", "GRANT_EXPIRY");
  if (*in.expiry <= U256::from_u64(now)) return V("DENY", "grant expiry is in the past", "GRANT_EXPIRY");
  Bytes digest;
  if (!p.contains("payloadDigest") || !p["payloadDigest"].is_string()) return V("DENY", "no signing digest supplied", "DIGEST_MISSING");
  digest = from_hex(p["payloadDigest"].get_ref<const std::string&>());
  if (digest.size() != 32) bad("payloadDigest must be 32 bytes");
  const json* sd = (p.contains("simDiff") && !p["simDiff"].is_null()) ? &p["simDiff"] : nullptr;
  Ctx c{p["intent"], in, pol, now, expiry_of(now, pol), digest, sd};
  if (auto v = review_recipient(c)) return *v;
  return c.approve("CONFIRM", "grant must be confirmed in MetaMask", "GRANT_REQUIRES_CONFIRMATION");
}

// ------------------------------------------------------------ revoke_allowance
Verdict check_revoke(const json& p, const Intent& in, const Policy& pol, uint64_t now) {
  if (!pol.chain_allowed(in.chainId)) return V("DENY", "chain not allowed by policy", "CHAIN_NOT_ALLOWED");
  if (in.permissionId.empty()) return V("CLARIFY", "which permission should be revoked?", "PERMISSION_MISSING");
  if (!p.contains("tx") || p["tx"].is_null()) return V("DENY", "no transaction supplied", "TEMPLATE_MISMATCH");
  Tx tx = parse_tx(p["tx"]);
  CallDecode cd = decode_calldata(tx.to, tx.value, tx.data, nullptr);
  if (cd.name != "disableDelegation" || !tx.value.is_zero() || !pol.contract_allows(tx.to, selector_hex("disableDelegation((address,address,bytes32,(address,bytes,bytes)[],uint256,bytes))")) ||
      !cd.fields.contains("delegator") || cd.fields["delegator"].get<std::string>() != in.from) {
    if (cd.blocked && cd.known) return V("DENY", cd.reason, "BLOCKED_SIGNATURE_TYPE");
    return V("DENY", "transaction is not disableDelegation on the allowlisted DelegationManager for this account", "TEMPLATE_MISMATCH");
  }
  if (mul_sat(tx.gas, tx.maxFeePerGas) > pol.maxFeeWei || tx.gas > pol.maxGas || tx.maxPriorityFeePerGas > tx.maxFeePerGas)
    return V("DENY", "gas or fee outside policy limits", "FEE_SANITY");
  if (tx.chainId != in.chainId) return V("DENY", "transaction chain differs from intent chain", "CHAIN_MISMATCH");
  if (!p.contains("simDiff") || p["simDiff"].is_null()) return V("DENY", "no simulation supplied", "NOT_SIMULATED");
  SimDiff d = parse_simdiff(p["simDiff"]);
  if (d.reverted) return V("DENY", "simulation reverted", "SIM_REVERTED");
  if (!d.eth.empty() || !d.erc.empty() || d.approvals || d.codeChanges || d.nftTransfers)
    return V("DENY", "revocation must not move funds, approve or change code", "FORBIDDEN_SIDE_EFFECT");
  Ctx c{p["intent"], in, pol, now, expiry_of(now, pol), serialize_tx(tx), &p["simDiff"]};
  return c.approve("ALLOW", "revokes an existing delegation only", "REVOKE_OK");
}

// ------------------------------------------------------------ siwe
std::string origin_host(const std::string& origin) {
  size_t s = origin.rfind("://") == std::string::npos ? std::string::npos : origin.find("://");
  if (s == std::string::npos) return "";
  std::string scheme = origin.substr(0, s);
  if (scheme != "https" && scheme != "http") return "";
  std::string rest = origin.substr(s + 3);
  size_t e = rest.find_first_of("/?#");
  std::string host = rest.substr(0, e);
  if (host.empty() || host.find('@') != std::string::npos || host.find(' ') != std::string::npos) return "";
  return lower(host);
}

Verdict check_siwe(const json& p, const Intent& in, const Policy& pol, uint64_t now) {
  if (!in.hasSiwe || in.siweMessage.empty()) return V("DENY", "no sign-in message supplied", "SIWE_MALFORMED");
  Siwe s;
  try { s = parse_siwe(in.siweMessage); } catch (const KernelError& e) { return V("DENY", std::string("malformed sign-in message: ") + e.what(), "SIWE_MALFORMED"); }
  Bytes digest = eip191_hash(in.siweMessage);
  if (p.contains("payloadDigest") && p["payloadDigest"].is_string() && from_hex(p["payloadDigest"].get_ref<const std::string&>()) != digest)
    return V("DENY", "signing digest does not match the sign-in message", "DIGEST_MISMATCH");
  std::string host = origin_host(in.siweOrigin);
  std::string uriHost = origin_host(s.uri);
  if (host.empty() || lower(s.domain) != host || uriHost != host)
    return V("DENY", "sign-in domain does not match the site you are on", "SIWE_DOMAIN");
  if (*s.chainId != in.chainId) return V("DENY", "sign-in chain id does not match", "SIWE_CHAIN");
  bool alnum = s.nonce.size() >= 8;
  for (char ch : s.nonce) if (!isalnum(static_cast<unsigned char>(ch))) alnum = false;
  if (!alnum) return V("DENY", "sign-in nonce is too short or not alphanumeric", "SIWE_NONCE");
  int64_t n = static_cast<int64_t>(now);
  if (!s.expirationUnix || !s.issuedAtUnix) return V("DENY", "sign-in message has no expiration", "SIWE_EXPIRY");
  int64_t exp = *s.expirationUnix, iat = *s.issuedAtUnix, mx = static_cast<int64_t>(pol.siweMaxValidity);
  if (exp <= n || exp < iat || exp - iat > mx || exp - n > mx) return V("DENY", "sign-in validity window is expired or too long", "SIWE_EXPIRY");
  if (s.address != in.from) return V("DENY", "sign-in address is not your account", "SIWE_ADDRESS");
  const json* sd = (p.contains("simDiff") && !p["simDiff"].is_null()) ? &p["simDiff"] : nullptr;
  Ctx c{p["intent"], in, pol, now, expiry_of(now, pol), digest, sd};
  return c.approve("ALLOW", "sign-in message is well formed for this site", "SIWE_OK");
}

}  // namespace

json method_check(const json& p) {
  if (!p.is_object()) bad("params must be an object");
  if (!p.contains("intent")) bad("intent required");
  Intent in = parse_intent(p["intent"]);
  Policy pol = parse_policy(p.contains("policy") ? p["policy"] : json::object());
  uint64_t now = get_now(p);
  const std::string& a = in.action;
  if (a == "explain_balance" || a == "explain_tx" || a == "explain_signature") return V("ALLOW", "read-only explanation, nothing is signed", "READ_ONLY").to_json();
  if (a == "clarify") return V("CLARIFY", "more information needed", "CLARIFY").to_json();
  if (a == "log_expense") return V("ALLOW", "records an expense note, nothing is signed", "NOTHING_SIGNED").to_json();
  if (a == "transfer") return check_transfer(p, in, pol, now).to_json();
  if (a == "grant_allowance") return check_grant(p, in, pol, now).to_json();
  if (a == "revoke_allowance") return check_revoke(p, in, pol, now).to_json();
  if (a == "siwe") return check_siwe(p, in, pol, now).to_json();
  if (a == "nft_transfer" || a == "nft_import") return check_nft(p, in, pol, now).to_json();  // V-046 (nft.cpp)
  if (a == "swap") return check_swap(p, in, pol, now).to_json();   // V-047 (swap.cpp)
  return V("DENY", "unknown action", "UNKNOWN_ACTION").to_json();
}

// ------------------------------------------------------------ build / approvalId / verify
json method_build(const json& p) {
  if (!p.is_object() || !p.contains("intent")) bad("intent required");
  Intent in = parse_intent(p["intent"]);
  if (in.action == "nft_transfer") return build_nft_transfer(p, in);  // V-046 (nft.cpp)
  if (in.action == "swap") return method_build_swap(p, in);   // V-047 (swap.cpp)
  if (in.action != "transfer") throw KernelError("NO_TEMPLATE", "no fixed template for action " + in.action);
  if (!in.hasTo || in.to.prov == "NO_MATCH") throw KernelError("ADDRESS_NOT_PROVENANCED", "model introduced an address");
  if (!in.hasToken || !in.hasAmount) bad("token and amount required");
  Tx t;
  t.chainId = in.chainId;
  t.nonce = parse_dec(p.value("nonce", json()), "nonce");
  if (t.nonce > U256::from_u64((1ULL << 53) - 1)) bad("nonce exceeds 2^53-1");
  t.maxFeePerGas = parse_dec(p.value("maxFeePerGas", json()), "maxFeePerGas");
  t.maxPriorityFeePerGas = parse_dec(p.value("maxPriorityFeePerGas", json()), "maxPriorityFeePerGas");
  t.gas = parse_dec(p.value("gas", json()), "gas");
  if (in.token.address == "0x0000000000000000000000000000000000000000") {
    t.to = in.to.address; t.value = in.amount;
  } else {
    t.to = in.token.address; t.data = transfer_calldata(in.to.address, in.amount);
  }
  return json{{"tx", tx_to_json(t)}};
}

json method_approval_id(const json& p) {
  ApprovalParts a = approval_from_params(p);
  return json{{"approvalId", a.approvalId}};
}

json method_verify(const json& p) {
  ApprovalParts a = approval_from_params(p);
  if (!p.contains("approvalId") || !p["approvalId"].is_string()) bad("approvalId required");
  uint64_t now = get_now(p), exp = parse_u64_dec(p["expiry"], "expiry");
  if (p["approvalId"].get<std::string>() != a.approvalId) return json{{"ok", false}, {"reason", "approval id does not match the presented intent, payload, effects and expiry"}};
  if (now > exp) return json{{"ok", false}, {"reason", "approval has expired"}};
  return json{{"ok", true}, {"reason", "approval id matches"}};
}

// ------------------------------------------------------------ Mode B redemption
json method_check_redemption(const json& p) {
  if (!p.is_object() || !p.contains("intent")) bad("intent required");
  Intent in = parse_intent(p["intent"]);
  Policy pol = parse_policy(p.contains("policy") ? p["policy"] : json::object());
  auto spent = parse_spent(p.contains("spentToday") ? p["spentToday"] : json());
  uint64_t now = get_now(p);
  if (in.action != "transfer") return V("DENY", "redemption must correspond to a transfer intent", "REDEMPTION_MISMATCH").to_json();
  if (auto v = step_chain_token(in, pol)) return v->to_json();
  if (auto v = step_provenance(in)) return v->to_json();
  if (!in.hasAmount || in.amount.is_zero()) return V("CLARIFY", "amount is missing or zero", "AMOUNT_MISSING").to_json();
  if (in.amount > map_get(pol.perTxCap, in.token.address)) return V("DENY", "amount exceeds the per-transaction cap", "PER_TX_CAP").to_json();
  if (add_sat(map_get(spent, in.token.address), in.amount) > map_get(pol.dailyCap, in.token.address))
    return V("DENY", "amount would exceed today's spending cap", "DAILY_CAP").to_json();

  if (!p.contains("redeemCalldata") || !p["redeemCalldata"].is_string()) bad("redeemCalldata required");
  Bytes cd = from_hex(p["redeemCalldata"].get_ref<const std::string&>());
  Redeem r;
  try { r = decode_redeem(cd); } catch (const KernelError& e) { return V("DENY", std::string("not a valid redeemDelegations call: ") + e.what(), "REDEMPTION_MALFORMED").to_json(); }
  if (r.contexts.size() != 1 || r.modes.size() != 1 || r.execs.size() != 1)
    return V("DENY", "exactly one delegation, mode and execution are allowed per redemption", "REDEMPTION_MALFORMED").to_json();
  if (to_hex(r.modes[0]) != "0x0000000000000000000000000000000000000000000000000000000000000000")
    return V("DENY", "only the single-call default execution mode is allowed", "REDEMPTION_MODE").to_json();
  Execution ex;
  try { ex = decode_execution(r.execs[0]); } catch (const KernelError&) { return V("DENY", "execution cannot be decoded", "REDEMPTION_MALFORMED").to_json(); }
  // ERC-20: the execution is token.transfer(to, amount) with no value. Native ETH (V-022): a plain value transfer, target = the
  // payee itself, value = amount, empty calldata (a call INTO the payee could run code; the delegation's ExactCalldata("0x") pins
  // the same onchain).
  const bool isEth = in.token.address == "0x0000000000000000000000000000000000000000";
  if (isEth ? (ex.target != in.to.address || ex.value != in.amount || !ex.callData.empty())
            : (ex.target != in.token.address || !ex.value.is_zero() || ex.callData != transfer_calldata(in.to.address, in.amount)))
    return V("DENY", isEth ? "redeemed execution is not a plain ETH transfer of the amount to the payee"
                           : "redeemed execution is not transfer(to, amount) on the allowlisted token", "REDEMPTION_MISMATCH").to_json();
  if (p.contains("delegation") && p["delegation"].is_object()) {
    const json& d = p["delegation"];
    if (d.contains("delegator") && (!d["delegator"].is_string() || lower(d["delegator"].get<std::string>()) != in.from))
      return V("DENY", "delegation was not granted by this account", "REDEMPTION_MISMATCH").to_json();
  }
  if (!p.contains("simDiff") || p["simDiff"].is_null()) return V("DENY", "no simulation supplied", "NOT_SIMULATED").to_json();
  SimDiff d = parse_simdiff(p["simDiff"]);
  if (d.reverted) return V("DENY", "simulation reverted", "SIM_REVERTED").to_json();
  const bool simOk = isEth
      ? (d.eth.size() == 1 && d.erc.empty() && d.eth[0].from == in.from && d.eth[0].to == in.to.address && d.eth[0].amount == in.amount)
      : (d.erc.size() == 1 && d.eth.empty() && d.erc[0].token == in.token.address && d.erc[0].from == in.from && d.erc[0].to == in.to.address && d.erc[0].amount == in.amount);
  if (!simOk) return V("DENY", "simulated effects differ from the stated transfer", "SIM_DIFF_MISMATCH").to_json();
  if (has_side_effect(d)) return V("DENY", "simulation shows approvals, code changes or unknown events", "FORBIDDEN_SIDE_EFFECT").to_json();
  Ctx c{p["intent"], in, pol, now, expiry_of(now, pol), keccak256(cd), &p["simDiff"]};
  if (auto v = review_recipient(c)) return v->to_json();
  return c.approve("ALLOW", "redemption matches the transfer template within policy", "REDEMPTION_OK").to_json();
}

}  // namespace kernel
