#include "internal.hpp"

namespace kernel {

U256 parse_dec(const json& v, const char* what) {
  if (v.is_number_unsigned()) return U256::from_u64(v.get<uint64_t>());
  if (v.is_string()) if (auto u = U256::from_dec(v.get_ref<const std::string&>())) return *u;
  bad(std::string(what) + " must be a canonical decimal string");
}
static std::string addr_of(const json& v, const char* what) {
  if (!v.is_string() || !is_address(v.get_ref<const std::string&>())) bad(std::string(what) + " must be a lowercase 0x address");
  return v.get<std::string>();
}
static const json* opt(const json& o, const char* k) {
  auto it = o.find(k);
  return (it == o.end() || it->is_null()) ? nullptr : &*it;
}
static Token parse_token(const json& j) {
  if (!j.is_object()) bad("token must be an object");
  Token t;
  const json* a = opt(j, "address");
  if (!a) bad("token.address required");
  t.address = addr_of(*a, "token.address");
  if (const json* s = opt(j, "symbol")) { if (!s->is_string()) bad("token.symbol"); t.symbol = s->get<std::string>(); }
  if (const json* d = opt(j, "decimals")) { if (!d->is_number_unsigned() || d->get<uint64_t>() > 255) bad("token.decimals"); t.decimals = d->get<unsigned>(); }
  return t;
}
static std::map<std::string, U256> parse_map(const json& j, const char* what) {
  std::map<std::string, U256> m;
  if (!j.is_object()) bad(std::string(what) + " must be an object");
  for (auto it = j.begin(); it != j.end(); ++it) {
    if (!is_address(it.key())) bad(std::string(what) + " keys must be lowercase addresses");
    m[it.key()] = parse_dec(it.value(), what);
  }
  return m;
}

const Token* Policy::find_token(const std::string& a) const {
  for (const auto& t : tokens) if (t.address == a) return &t;
  return nullptr;
}
bool Policy::chain_allowed(uint64_t c) const {
  for (auto x : chainIds) if (x == c) return true;
  return false;
}
bool Policy::contract_allows(const std::string& a, const std::string& sel) const {
  for (const auto& c : contracts) if (c.address == a) for (const auto& s : c.selectors) if (s == sel) return true;
  return false;
}
bool Policy::is_known_contract(const std::string& a) const {
  for (const auto& c : contracts) if (c.address == a) return true;
  return false;
}
bool Policy::in_book(const std::string& a) const {
  for (const auto& b : book) if (b.address == a) return true;
  return false;
}

Policy parse_policy(const json& j) {
  if (!j.is_object()) bad("policy must be an object");
  Policy p;
  if (const json* v = opt(j, "chainIds")) {
    if (!v->is_array()) bad("policy.chainIds");
    for (const auto& c : *v) { if (!c.is_number_unsigned()) bad("policy.chainIds"); p.chainIds.push_back(c.get<uint64_t>()); }
  }
  if (const json* v = opt(j, "tokens")) {
    if (!v->is_array()) bad("policy.tokens");
    for (const auto& t : *v) p.tokens.push_back(parse_token(t));
  }
  if (const json* v = opt(j, "perTxCap")) p.perTxCap = parse_map(*v, "policy.perTxCap");
  if (const json* v = opt(j, "dailyCap")) p.dailyCap = parse_map(*v, "policy.dailyCap");
  if (const json* v = opt(j, "newRecipientCap")) p.newRecipientCap = parse_map(*v, "policy.newRecipientCap");
  if (const json* v = opt(j, "maxFeeWei")) p.maxFeeWei = parse_dec(*v, "policy.maxFeeWei");
  if (const json* v = opt(j, "maxGas")) p.maxGas = parse_dec(*v, "policy.maxGas");
  if (const json* v = opt(j, "contracts")) {
    if (!v->is_array()) bad("policy.contracts");
    for (const auto& c : *v) {
      if (!c.is_object()) bad("policy.contracts[]");
      ContractRule r;
      r.address = addr_of(c.value("address", json()), "contract.address");
      if (const json* s = opt(c, "selectors")) {
        if (!s->is_array()) bad("contract.selectors");
        for (const auto& x : *s) {
          if (!x.is_string() || x.get_ref<const std::string&>().size() != 10 || !is_hex_string(x.get_ref<const std::string&>())) bad("selector");
          r.selectors.push_back(lower(x.get<std::string>()));
        }
      }
      p.contracts.push_back(r);
    }
  }
  if (const json* v = opt(j, "book")) {
    if (!v->is_array()) bad("policy.book");
    for (const auto& b : *v) {
      if (!b.is_object()) bad("policy.book[]");
      BookEntry e;
      e.address = addr_of(b.value("address", json()), "book.address");
      e.label = b.value("label", std::string());
      e.prov = b.value("prov", std::string("ADDRESS_BOOK"));
      p.book.push_back(e);
    }
  }
  if (const json* v = opt(j, "budgets")) {
    if (!v->is_array()) bad("policy.budgets");
    for (const auto& b : *v) {
      if (!b.is_object()) bad("policy.budgets[]");
      Budget x;
      if (const json* i = opt(b, "id")) { if (!i->is_string()) bad("budget.id"); x.id = i->get<std::string>(); } else bad("budget.id required");
      // V-042: `addresses` (a category of payees); the legacy single `address` is still accepted. Exactly one of them.
      const json* as = opt(b, "addresses");
      const json* a1 = opt(b, "address");
      if ((as != nullptr) == (a1 != nullptr)) bad("budget: give addresses or address");
      if (as) {
        if (!as->is_array() || as->empty() || as->size() > 50) bad("budget.addresses");
        for (const auto& a : *as) x.addresses.push_back(addr_of(a, "budget.addresses[]"));
      } else x.addresses.push_back(addr_of(*a1, "budget.address"));
      x.token = addr_of(b.value("token", json()), "budget.token");
      x.amount = parse_dec(b.value("amount", json()), "budget.amount");
      // The window is the orchestrator's (it sends active budgets and their usage); periodDays is informational.
      if (const json* d = opt(b, "periodDays")) { if (!d->is_number_unsigned() || d->get<uint64_t>() == 0 || d->get<uint64_t>() > 366) bad("budget.periodDays"); x.periodDays = d->get<uint64_t>(); }
      if (const json* h = opt(b, "hard")) { if (!h->is_boolean()) bad("budget.hard"); x.hard = h->get<bool>(); }
      p.budgets.push_back(x);
    }
  }
  if (const json* v = opt(j, "lookalike")) {
    if (!v->is_object()) bad("policy.lookalike");
    if (const json* x = opt(*v, "prefix")) { if (!x->is_number_unsigned() || x->get<uint64_t>() > 40) bad("lookalike.prefix"); p.prefix = x->get<unsigned>(); }
    if (const json* x = opt(*v, "suffix")) { if (!x->is_number_unsigned() || x->get<uint64_t>() > 40) bad("lookalike.suffix"); p.suffix = x->get<unsigned>(); }
  }
  if (const json* v = opt(j, "approvalTtlSeconds")) { if (!v->is_number_unsigned()) bad("approvalTtlSeconds"); p.approvalTtl = v->get<uint64_t>(); }
  if (const json* v = opt(j, "grant")) {
    if (!v->is_object()) bad("policy.grant");
    if (const json* x = opt(*v, "maxPeriodSeconds")) p.grantMaxPeriod = parse_dec(*x, "grant.maxPeriodSeconds");
    if (const json* x = opt(*v, "maxExpirySeconds")) p.grantMaxExpiry = parse_dec(*x, "grant.maxExpirySeconds");
  }
  if (const json* v = opt(j, "siwe")) {
    if (!v->is_object()) bad("policy.siwe");
    if (const json* x = opt(*v, "maxValiditySeconds")) { if (!x->is_number_unsigned()) bad("siwe.maxValiditySeconds"); p.siweMaxValidity = x->get<uint64_t>(); }
  }
  return p;
}

bool Budget::covers(const std::string& to, const std::string& tok) const {
  if (tok != token) return false;
  for (const auto& a : addresses) if (a == to) return true;
  return false;
}

// budgetUsed: { budgetId: base units spent in that budget's rolling window }. Keys are budget ids, not addresses.
std::map<std::string, U256> parse_budget_used(const json& j) {
  std::map<std::string, U256> m;
  if (!j.is_object()) bad("budgetUsed must be an object");
  for (auto it = j.begin(); it != j.end(); ++it) m[it.key()] = parse_dec(it.value(), "budgetUsed");
  return m;
}

std::map<std::string, U256> parse_spent(const json& j) {
  if (j.is_null()) return {};
  return parse_map(j, "spentToday");
}

Intent parse_intent(const json& j) {
  if (!j.is_object()) bad("intent must be an object");
  Intent i;
  if (!j.contains("action") || !j["action"].is_string()) bad("intent.action required");
  i.action = j["action"].get<std::string>();
  if (const json* c = opt(j, "chainId")) { if (!c->is_number_unsigned()) bad("intent.chainId must be a number"); i.chainId = c->get<uint64_t>(); }
  else if (i.action != "clarify" && i.action != "log_expense" && i.action.rfind("explain_", 0) != 0) bad("intent.chainId required");
  if (const json* f = opt(j, "from")) i.from = addr_of(*f, "intent.from");
  else if (i.action != "clarify" && i.action != "log_expense" && i.action.rfind("explain_", 0) != 0) bad("intent.from required");
  if (const json* t = opt(j, "token")) { i.hasToken = true; i.token = parse_token(*t); }
  if (const json* t = opt(j, "to")) {
    if (!t->is_object()) bad("intent.to must be a Party object");
    i.hasTo = true;
    const json* pv = opt(*t, "prov");
    if (!pv || !pv->is_string()) bad("intent.to.prov required");
    i.to.prov = pv->get<std::string>();
    static const char* ok[] = {"USER_TYPED", "ADDRESS_BOOK", "ENS_VERIFIED", "UNTRUSTED", "NO_MATCH"};
    bool found = false;
    for (auto o : ok) if (i.to.prov == o) found = true;
    if (!found) bad("unknown provenance");
    if (const json* a = opt(*t, "address")) i.to.address = addr_of(*a, "intent.to.address");
    else if (i.to.prov != "NO_MATCH") bad("intent.to.address required");
    if (const json* l = opt(*t, "label")) { if (!l->is_string()) bad("label"); i.to.label = l->get<std::string>(); }
  }
  if (const json* a = opt(j, "amount")) { i.amount = parse_dec(*a, "intent.amount"); i.hasAmount = true; }
  if (const json* a = opt(j, "periodSeconds")) i.period = parse_dec(*a, "intent.periodSeconds");
  if (const json* a = opt(j, "expiry")) i.expiry = parse_dec(*a, "intent.expiry");
  if (const json* a = opt(j, "permissionId")) { if (!a->is_string()) bad("permissionId"); i.permissionId = a->get<std::string>(); }
  if (const json* s = opt(j, "siwe")) {
    if (!s->is_object()) bad("intent.siwe");
    i.hasSiwe = true;
    i.siweMessage = s->value("message", std::string());
    i.siweOrigin = s->value("origin", std::string());
  }
  return i;
}

}  // namespace kernel
