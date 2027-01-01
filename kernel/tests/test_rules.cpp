// (b) One test per `rule` id of kernel-protocol.md: the trigger and the non-trigger case.
#include "fixtures.hpp"
#include "../src/internal.hpp"

using namespace fx;
using kernel::json;

static json with(json req, const char* path, json value) {  // req[path] = value (single key)
  req[path] = std::move(value);
  return req;
}

TEST(rule_POLICY_OK_baseline_allows_with_approval_id) {
  json v = verdict(transfer_req());
  EXPECT(v, "ALLOW", "POLICY_OK");
  CHECK(v.contains("approvalId") && v["approvalId"].get<std::string>().size() == 66);
  CHECK_EQ(v["expiry"].get<std::string>(), "1795000120");
  // deterministic: same input, same output
  CHECK_EQ(verdict(transfer_req()).dump(), v.dump());
  // ETH transfer template too
  json e = transfer_req(eth_intent());
  EXPECT(verdict(e), "ALLOW", "POLICY_OK");
}

TEST(rule_CHAIN_NOT_ALLOWED) {
  json r = transfer_req();
  r["policy"]["chainIds"] = json::array({1});
  EXPECT(verdict(r), "DENY", "CHAIN_NOT_ALLOWED");
  r["policy"]["chainIds"] = json::array({1, 11155111});
  EXPECT(verdict(r), "ALLOW", "POLICY_OK");
}

TEST(rule_TOKEN_NOT_ALLOWLISTED) {
  json i = transfer_intent();
  i["token"]["address"] = FAKE_USDC;  // same symbol "USDC", different contract
  json r = transfer_req(i);
  EXPECT(verdict(r), "DENY", "TOKEN_NOT_ALLOWLISTED");
  EXPECT(verdict(transfer_req()), "ALLOW", "POLICY_OK");
}

TEST(rule_ADDRESS_NOT_PROVENANCED) {
  json i = transfer_intent();
  i["to"] = {{"prov", "NO_MATCH"}, {"address", MALLORY}};
  json r = transfer_req(transfer_intent());
  r["intent"] = i;
  json v = verdict(r);
  EXPECT(v, "DENY", "ADDRESS_NOT_PROVENANCED");
  CHECK_EQ(v["reason"].get<std::string>(), "model introduced an address");
  i["to"] = {{"prov", "NO_MATCH"}};  // address entirely absent
  r["intent"] = i;
  EXPECT(verdict(r), "DENY", "ADDRESS_NOT_PROVENANCED");
}

TEST(rule_AMOUNT_MISSING) {
  EXPECT(verdict(transfer_req(transfer_intent(ALICE, "ADDRESS_BOOK", "0"))), "CLARIFY", "AMOUNT_MISSING");
  json i = transfer_intent();
  i.erase("amount");
  json r = transfer_req(); r["intent"] = i;
  EXPECT(verdict(r), "CLARIFY", "AMOUNT_MISSING");
  EXPECT(verdict(transfer_req(transfer_intent(ALICE, "ADDRESS_BOOK", "1"))), "ALLOW", "POLICY_OK");
}

TEST(rule_PER_TX_CAP) {
  EXPECT(verdict(transfer_req(transfer_intent(ALICE, "ADDRESS_BOOK", "50000001"))), "DENY", "PER_TX_CAP");
  EXPECT(verdict(transfer_req(transfer_intent(ALICE, "ADDRESS_BOOK", "50000000"))), "ALLOW", "POLICY_OK");  // boundary inclusive
}

TEST(rule_DAILY_CAP) {
  json r = transfer_req();
  r["spentToday"][USDC] = "95000001";
  EXPECT(verdict(r), "DENY", "DAILY_CAP");
  r["spentToday"][USDC] = "95000000";  // exactly reaches the cap
  EXPECT(verdict(r), "ALLOW", "POLICY_OK");
}

TEST(rule_TEMPLATE_MISMATCH) {
  json r = transfer_req();
  r["tx"]["data"] = "0xa9059cbb000000000000000000000000" + MALLORY.substr(2) + "00000000000000000000000000000000000000000000000000000000004c4b40";
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
  r = transfer_req(); r["tx"]["value"] = "1";
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
  r = transfer_req(); r["tx"]["to"] = MALLORY;
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
  r = transfer_req(); r.erase("tx");
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
  r = transfer_req(eth_intent()); r["tx"]["to"] = MALLORY;
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
}

TEST(rule_FEE_SANITY) {
  json r = transfer_req();
  r["tx"]["gas"] = "600000";  // > maxGas
  EXPECT(verdict(r), "DENY", "FEE_SANITY");
  r = transfer_req(); r["tx"]["maxFeePerGas"] = "300000000000";  // 65000*3e11 = 1.95e16 > 2e15
  EXPECT(verdict(r), "DENY", "FEE_SANITY");
  r = transfer_req(); r["tx"]["maxPriorityFeePerGas"] = "4000000000";  // tip > fee cap
  EXPECT(verdict(r), "DENY", "FEE_SANITY");
  r = transfer_req(); r["tx"]["gas"] = "500000"; r["tx"]["maxFeePerGas"] = "4000000000";  // exactly 2e15, gas == maxGas
  EXPECT(verdict(r), "ALLOW", "POLICY_OK");
  r["tx"]["maxFeePerGas"] = "340282366920938463463374607431768211455";  // multiplication must not wrap
  EXPECT(verdict(r), "DENY", "FEE_SANITY");
}

TEST(rule_CHAIN_MISMATCH) {
  json r = transfer_req();
  r["tx"]["chainId"] = 1;
  EXPECT(verdict(r), "DENY", "CHAIN_MISMATCH");
}

TEST(rule_NOT_SIMULATED) {
  json r = transfer_req(); r.erase("simDiff");
  EXPECT(verdict(r), "DENY", "NOT_SIMULATED");
  r["simDiff"] = nullptr;
  EXPECT(verdict(r), "DENY", "NOT_SIMULATED");
}

TEST(rule_SIM_REVERTED) {
  json r = transfer_req(); r["simDiff"]["reverted"] = true;
  EXPECT(verdict(r), "DENY", "SIM_REVERTED");
}

TEST(rule_SIM_DIFF_MISMATCH) {
  json r = transfer_req();
  r["simDiff"]["erc20Transfers"][0]["amount"] = "5000001";
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = transfer_req(); r["simDiff"]["erc20Transfers"][0]["to"] = MALLORY;
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = transfer_req(); r["simDiff"]["erc20Transfers"][0]["from"] = ALICE;
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = transfer_req(); r["simDiff"]["erc20Transfers"][0]["token"] = FAKE_USDC;
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = transfer_req(); r["simDiff"]["erc20Transfers"].push_back(r["simDiff"]["erc20Transfers"][0]);  // two movements
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = transfer_req(); r["simDiff"]["ethTransfers"].push_back({{"from", ME}, {"to", MALLORY}, {"amount", "1"}});  // extra ETH drain
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = transfer_req(); r["simDiff"]["erc20Transfers"] = json::array();
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = transfer_req(eth_intent()); r["simDiff"]["erc20Transfers"].push_back({{"token", USDC}, {"from", ME}, {"to", MALLORY}, {"amount", "1"}});
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = transfer_req(eth_intent()); r["simDiff"]["blockNumber"] = "99999999";  // blockNumber is irrelevant
  EXPECT(verdict(r), "ALLOW", "POLICY_OK");
}

TEST(rule_FORBIDDEN_SIDE_EFFECT) {
  json r = transfer_req();
  r["simDiff"]["approvals"].push_back({{"token", USDC}, {"owner", ME}, {"spender", MALLORY}, {"amount", "1"}, {"kind", "erc20"}});
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
  r = transfer_req(); r["simDiff"]["codeChanges"].push_back({{"address", ME}, {"codeHash", "0xef0100" + std::string(34, 'a')}});
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
  r = transfer_req(); r["simDiff"]["unknownEvents"].push_back({{"address", MALLORY}, {"topic0", "0x" + std::string(64, 'b')}});
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
}

TEST(rule_HOMOGLYPH) {
  json i = transfer_intent();
  i["to"]["label"] = "\xD0\x90" "lice";  // Cyrillic capital A
  EXPECT(verdict(transfer_req(i)), "CONFIRM", "HOMOGLYPH");
  i["to"]["label"] = "Al\xE2\x80\xAE" "ice";  // right-to-left override
  EXPECT(verdict(transfer_req(i)), "CONFIRM", "HOMOGLYPH");
  i["to"]["label"] = "Alice";
  EXPECT(verdict(transfer_req(i)), "ALLOW", "POLICY_OK");
  CHECK(verdict(transfer_req(transfer_intent(ALICE)))["kind"] == "ALLOW");
}

TEST(rule_LOOKALIKE) {
  std::string look = "0x709aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa79c8";  // Alice's first 3 and last 4 hex chars
  json v = verdict(transfer_req(transfer_intent(look, "USER_TYPED", "1000000")));
  EXPECT(v, "CONFIRM", "LOOKALIKE");
  CHECK(v.contains("approvalId"));
  EXPECT(verdict(transfer_req(transfer_intent("0x709aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa79c9", "USER_TYPED", "1000000"))), "CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT");  // suffix differs
  EXPECT(verdict(transfer_req(transfer_intent("0x719aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa79c8", "USER_TYPED", "1000000"))), "CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT");  // prefix differs
  json r = transfer_req(transfer_intent(look, "USER_TYPED", "1000000"));
  r["policy"]["lookalike"] = {{"prefix", 5}, {"suffix", 4}};  // stricter policy: no longer a lookalike
  EXPECT(verdict(r), "CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT");
}

TEST(rule_NEW_RECIPIENT_CAP) {
  EXPECT(verdict(transfer_req(transfer_intent(MALLORY, "USER_TYPED", "10000001"))), "DENY", "NEW_RECIPIENT_CAP");
  EXPECT(verdict(transfer_req(transfer_intent(MALLORY, "USER_TYPED", "10000000"))), "CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT");
  EXPECT(verdict(transfer_req(transfer_intent(MALLORY, "ENS_VERIFIED", "10000001"))), "DENY", "NEW_RECIPIENT_CAP");
}

// A look-alike or a homoglyph label is a new recipient too: its CONFIRM must not skip the new-recipient cap (before, a poisoned
// look-alike of Alice's address got CONFIRM LOOKALIKE for 20 USDC where any other new address was denied).
TEST(rule_NEW_RECIPIENT_CAP_before_lookalike_and_homoglyph) {
  std::string look = "0x709aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa79c8";
  EXPECT(verdict(transfer_req(transfer_intent(look, "USER_TYPED", "20000000"))), "DENY", "NEW_RECIPIENT_CAP");
  {
    json v = verdict(transfer_req(transfer_intent(look, "USER_TYPED", "20000000")));
    std::string reason = v["reason"].get<std::string>();
    CHECK(reason.find("resembles saved contact") != std::string::npos);   // the denial keeps the look-alike warning
  }
  EXPECT(verdict(transfer_req(transfer_intent(look, "USER_TYPED", "1000000"))), "CONFIRM", "LOOKALIKE");   // under the cap: unchanged
  json i = transfer_intent(MALLORY, "USER_TYPED", "20000000");
  i["to"]["label"] = "\xD0\x90" "lice";
  EXPECT(verdict(transfer_req(i)), "DENY", "NEW_RECIPIENT_CAP");
  i["to"]["prov"] = "UNTRUSTED";
  EXPECT(verdict(transfer_req(i)), "DENY", "NEW_RECIPIENT_CAP");
  json r = transfer_req(transfer_intent(look, "USER_TYPED", "20000000"));
  r["policy"]["lookalike"] = {{"prefix", 0}, {"suffix", 0}};   // every non-book address a look-alike: the cap still holds
  EXPECT(verdict(r), "DENY", "NEW_RECIPIENT_CAP");
  json a = transfer_intent(ALICE, "USER_TYPED", "20000000");   // a saved contact with a homoglyph label: still a confirm
  a["to"]["label"] = "\xD0\x90" "lice";
  EXPECT(verdict(transfer_req(a)), "CONFIRM", "HOMOGLYPH");
}

// Per-recipient budget (policy.budgets + budgetUsed): only ever tightens ALLOW to CONFIRM.
static json budget_req(const std::string& amount, const std::string& used, const char* budget = "20000000") {
  json r = transfer_req(transfer_intent(ALICE, "ADDRESS_BOOK", amount));
  r["policy"]["budgets"] = json::array({json{{"id", "bob-groceries"}, {"address", ALICE}, {"token", USDC}, {"amount", budget}, {"periodDays", 30}}});
  r["budgetUsed"] = json{{"bob-groceries", used}};
  return r;
}
TEST(rule_BUDGET_EXCEEDED) {
  EXPECT(verdict(budget_req("5000000", "15000000")), "ALLOW", "POLICY_OK");           // exactly at the budget: fine
  json v = verdict(budget_req("5000001", "15000000"));
  EXPECT(v, "CONFIRM", "BUDGET_EXCEEDED");
  CHECK(v.contains("approvalId") && v.contains("expiry"));
  EXPECT(verdict(budget_req("5000000", "0", "4999999")), "CONFIRM", "BUDGET_EXCEEDED");
  json other = budget_req("5000001", "15000000");                                      // budget for another payee does not apply
  other["policy"]["budgets"][0]["address"] = MALLORY;
  EXPECT(verdict(other), "ALLOW", "POLICY_OK");
  json missing = budget_req("1", "0"); missing.erase("budgetUsed");                    // usage not supplied: never ALLOW
  EXPECT(verdict(missing), "CONFIRM", "BUDGET_UNKNOWN");
  json deny = budget_req("50000001", "0", "99999999");                                 // a DENY stays a DENY (per-tx cap)
  EXPECT(verdict(deny), "DENY", "PER_TX_CAP");
}

// V-042: a category budget covers several payees; hard = DENY, and it runs before the recipient review.
static json cat_req(const std::string& to, const char* prov, const std::string& amount, const std::string& used, bool hard) {
  json r = transfer_req(transfer_intent(to, prov, amount));
  r["policy"]["budgets"] = json::array({json{{"id", "groceries"}, {"addresses", json::array({MALLORY, ALICE})}, {"token", USDC}, {"amount", "20000000"}, {"hard", hard}}});
  r["budgetUsed"] = json{{"groceries", used}};
  return r;
}
TEST(rule_BUDGET_CATEGORY_AND_HARD) {
  EXPECT(verdict(cat_req(ALICE, "ADDRESS_BOOK", "5000000", "15000000", false)), "ALLOW", "POLICY_OK");
  EXPECT(verdict(cat_req(ALICE, "ADDRESS_BOOK", "5000001", "15000000", false)), "CONFIRM", "BUDGET_EXCEEDED");   // second member counts
  EXPECT(verdict(cat_req(ALICE, "ADDRESS_BOOK", "5000001", "15000000", true)), "DENY", "BUDGET_HARD_EXCEEDED");
  EXPECT(verdict(cat_req(ALICE, "ADDRESS_BOOK", "5000000", "15000000", true)), "ALLOW", "POLICY_OK");             // exactly at it
  // A recipient review (new payee -> CONFIRM) must not hide a hard breach.
  EXPECT(verdict(cat_req(MALLORY, "USER_TYPED", "5000001", "15000000", true)), "DENY", "BUDGET_HARD_EXCEEDED");
  json nouse = cat_req(ALICE, "ADDRESS_BOOK", "1", "0", true); nouse.erase("budgetUsed");
  EXPECT(verdict(nouse), "DENY", "BUDGET_UNKNOWN");
  json both = cat_req(ALICE, "ADDRESS_BOOK", "1", "0", false);                                                       // address + addresses: malformed
  both["policy"]["budgets"][0]["address"] = ALICE;
  CHECK(verdict(both).contains("error") || verdict(both).value("kind", "") != "ALLOW");
}

TEST(rule_NEW_OR_UNTRUSTED_RECIPIENT) {
  json v = verdict(transfer_req(transfer_intent(MALLORY, "USER_TYPED", "1000000")));
  EXPECT(v, "CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT");
  CHECK(v.contains("approvalId") && v.contains("expiry"));
  // UNTRUSTED provenance is never auto-allowed, even for a saved address
  EXPECT(verdict(transfer_req(transfer_intent(ALICE, "UNTRUSTED", "1000000"))), "CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT");
  // claiming ADDRESS_BOOK provenance for an address that is not in the book does not help
  EXPECT(verdict(transfer_req(transfer_intent(MALLORY, "ADDRESS_BOOK", "1000000"))), "CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT");
  EXPECT(verdict(transfer_req(transfer_intent(BOB, "ADDRESS_BOOK", "1000000"))), "ALLOW", "POLICY_OK");
}

TEST(rule_ENS_UNSAVED) {
  EXPECT(verdict(transfer_req(transfer_intent(MALLORY, "ENS_VERIFIED", "1000000"))), "CONFIRM", "ENS_UNSAVED");
  EXPECT(verdict(transfer_req(transfer_intent(ALICE, "ENS_VERIFIED", "1000000"))), "ALLOW", "POLICY_OK");  // saved in book
}

// ------------------------------------------------------------------ grant_allowance
static json grant_req() {
  json i = {{"action", "grant_allowance"}, {"chainId", 11155111}, {"from", ME}, {"token", usdc_token()}, {"to", party(ALICE)},
            {"amount", "10000000"}, {"periodSeconds", "604800"}, {"expiry", "1797600000"}};
  return {{"intent", i}, {"policy", policy()}, {"spentToday", json::object()}, {"payloadDigest", "0x" + std::string(64, 'a')}, {"now", NOW}};
}
TEST(rule_GRANT_UNBOUNDED_and_grant_rules) {
  json v = verdict(grant_req());
  EXPECT(v, "CONFIRM", "GRANT_REQUIRES_CONFIRMATION");  // never ALLOW
  CHECK(v.contains("approvalId"));
  json r = grant_req(); r["intent"].erase("periodSeconds");
  EXPECT(verdict(r), "CLARIFY", "GRANT_UNBOUNDED");
  r = grant_req(); r["intent"].erase("expiry");
  EXPECT(verdict(r), "CLARIFY", "GRANT_UNBOUNDED");
  r = grant_req(); r["intent"]["amount"] = "50000001";
  EXPECT(verdict(r), "DENY", "PER_TX_CAP");
  r = grant_req(); r["intent"]["periodSeconds"] = "2592001";
  EXPECT(verdict(r), "DENY", "GRANT_PERIOD");
  r = grant_req(); r["intent"]["periodSeconds"] = "2592000";
  EXPECT(verdict(r), "CONFIRM", "GRANT_REQUIRES_CONFIRMATION");
  r = grant_req(); r["intent"]["expiry"] = "1802776001";
  EXPECT(verdict(r), "DENY", "GRANT_EXPIRY");
  r = grant_req(); r["intent"]["expiry"] = "1802776000";
  EXPECT(verdict(r), "CONFIRM", "GRANT_REQUIRES_CONFIRMATION");
  r = grant_req(); r["intent"]["token"]["address"] = FAKE_USDC;
  EXPECT(verdict(r), "DENY", "TOKEN_NOT_ALLOWLISTED");
  r = grant_req(); r["intent"]["to"] = {{"prov", "NO_MATCH"}};
  EXPECT(verdict(r), "DENY", "ADDRESS_NOT_PROVENANCED");
  r = grant_req(); r.erase("payloadDigest");
  EXPECT(verdict(r), "DENY", "DIGEST_MISSING");
  ;
  // an unbounded amount (2^256-1) is denied by the cap rule BEFORE any digest handling, with or without a digest
  const std::string U256_MAX_DEC = "115792089237316195423570985008687907853269984665640564039457584007913129639935";
  r = grant_req(); r["intent"]["amount"] = U256_MAX_DEC;
  EXPECT(verdict(r), "DENY", "PER_TX_CAP");
  r.erase("payloadDigest");
  EXPECT(verdict(r), "DENY", "PER_TX_CAP");
  r = grant_req(); r["intent"]["to"] = party(MALLORY, "UNTRUSTED");
  EXPECT(verdict(r), "CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT");  // amount == newRecipientCap
  r["intent"]["amount"] = "10000001";
  EXPECT(verdict(r), "DENY", "NEW_RECIPIENT_CAP");
}

// ------------------------------------------------------------------ siwe
static const char* SIWE_MSG = "app.example wants you to sign in with your Ethereum account:\n0x8bA1f109551bD432803012645Ac136ddd64DBA72\n\nSign in\n\nURI: https://app.example\nVersion: 1\nChain ID: 11155111\nNonce: abcd1234efgh\nIssued At: 2026-11-08T14:00:00Z\nExpiration Time: 2026-11-08T14:10:00Z";
static std::string repl(std::string s, const std::string& a, const std::string& b) { size_t p = s.find(a); if (p != std::string::npos) s.replace(p, a.size(), b); return s; }
static json siwe_req(const std::string& msg = SIWE_MSG, const std::string& origin = "https://app.example") {
  json i = {{"action", "siwe"}, {"chainId", 11155111}, {"from", ME}, {"siwe", {{"message", msg}, {"origin", origin}}}};
  return {{"intent", i}, {"policy", policy()}, {"now", "1794146500"}};
}
TEST(rule_SIWE_OK) {
  json v = verdict(siwe_req());
  EXPECT(v, "ALLOW", "SIWE_OK");
  CHECK(v.contains("approvalId"));
  json r = siwe_req(); r["payloadDigest"] = result("decode", {{"kind", "siwe"}, {"payload", SIWE_MSG}})["fields"]["digest"];
  EXPECT(verdict(r), "ALLOW", "SIWE_OK");
  r["payloadDigest"] = "0x" + std::string(64, '1');
  EXPECT(verdict(r), "DENY", "DIGEST_MISMATCH");
  EXPECT(verdict(siwe_req("garbage")), "DENY", "SIWE_MALFORMED");
}
TEST(rule_SIWE_DOMAIN) {
  EXPECT(verdict(siwe_req(SIWE_MSG, "https://evil.example")), "DENY", "SIWE_DOMAIN");
  EXPECT(verdict(siwe_req(repl(SIWE_MSG, "app.example wants", "app.example.evil.io wants"))), "DENY", "SIWE_DOMAIN");
  EXPECT(verdict(siwe_req(SIWE_MSG, "https://app.example@evil.example")), "DENY", "SIWE_DOMAIN");
  EXPECT(verdict(siwe_req(repl(SIWE_MSG, "URI: https://app.example", "URI: https://evil.example"))), "DENY", "SIWE_DOMAIN");
  EXPECT(verdict(siwe_req(SIWE_MSG, "https://APP.example/path?x=1")), "ALLOW", "SIWE_OK");
}
TEST(rule_SIWE_CHAIN) { EXPECT(verdict(siwe_req(repl(SIWE_MSG, "Chain ID: 11155111", "Chain ID: 1"))), "DENY", "SIWE_CHAIN"); }
TEST(rule_SIWE_NONCE) {
  EXPECT(verdict(siwe_req(repl(SIWE_MSG, "abcd1234efgh", "abc123"))), "DENY", "SIWE_NONCE");
  EXPECT(verdict(siwe_req(repl(SIWE_MSG, "abcd1234efgh", "abcd-1234"))), "DENY", "SIWE_NONCE");
  EXPECT(verdict(siwe_req(repl(SIWE_MSG, "abcd1234efgh", "abcd1234"))), "ALLOW", "SIWE_OK");
}
TEST(rule_SIWE_EXPIRY) {
  EXPECT(verdict(siwe_req(repl(SIWE_MSG, "\nExpiration Time: 2026-11-08T14:10:00Z", ""))), "DENY", "SIWE_EXPIRY");  // none
  EXPECT(verdict(siwe_req(repl(SIWE_MSG, "14:10:00Z", "14:10:01Z"))), "DENY", "SIWE_EXPIRY");                   // 601 s
  json r = siwe_req(); r["now"] = "1794147001";                                                                   // expired
  EXPECT(verdict(r), "DENY", "SIWE_EXPIRY");
  r["now"] = "1794147000";  r["policy"]["siwe"]["maxValiditySeconds"] = 600;
  EXPECT(verdict(r), "DENY", "SIWE_EXPIRY");  // exp == now is expired
}
TEST(rule_SIWE_ADDRESS) {
  EXPECT(verdict(siwe_req(repl(SIWE_MSG, "0x8bA1f109551bD432803012645Ac136ddd64DBA72", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"))), "DENY", "SIWE_ADDRESS");
}

// ------------------------------------------------------------------ misc verdicts
TEST(rule_READ_ONLY_and_CLARIFY) {
  for (const char* a : {"explain_balance", "explain_tx", "explain_signature"}) {
    json v = verdict({{"intent", {{"action", a}}}, {"policy", policy()}, {"now", NOW}});
    EXPECT(v, "ALLOW", "READ_ONLY");
    CHECK(!v.contains("approvalId"));
  }
  EXPECT(verdict({{"intent", {{"action", "clarify"}}}, {"policy", policy()}, {"now", NOW}}), "CLARIFY", "CLARIFY");
  EXPECT(verdict({{"intent", {{"action", "launch_missiles"}, {"chainId", 1}, {"from", ME}}}, {"policy", policy()}, {"now", NOW}}), "DENY", "UNKNOWN_ACTION");
}

static std::string revoke_data(const std::string& delegator) {
  auto w = [](const std::string& a) { return std::string(24, '0') + a.substr(2); };
  auto n = [](int v) { char b[65]; snprintf(b, sizeof b, "%064x", v); return std::string(b); };
  return "0x49934047" + n(32) + w(ALICE) + w(delegator) + std::string(64, '0') + n(0xc0) + n(1) + n(0xe0) + n(0) + n(0);
}
static json revoke_req(const std::string& delegator = ME) {
  json i = {{"action", "revoke_allowance"}, {"chainId", 11155111}, {"from", ME}, {"permissionId", "perm:podcast"}};
  json tx = {{"chainId", 11155111}, {"nonce", "3"}, {"maxPriorityFeePerGas", "1000000000"}, {"maxFeePerGas", "3000000000"}, {"gas", "80000"}, {"to", DM}, {"value", "0"}, {"data", revoke_data(delegator)}};
  json d = {{"blockNumber", "1"}, {"reverted", false}, {"ethTransfers", json::array()}, {"erc20Transfers", json::array()}, {"approvals", json::array()},
            {"codeChanges", json::array()}, {"unknownEvents", json::array({json{{"address", DM}, {"topic0", "0x" + std::string(64, 'c')}}})}};
  return {{"intent", i}, {"policy", policy()}, {"tx", tx}, {"simDiff", d}, {"now", NOW}};
}
TEST(rule_REVOKE_OK_and_revoke_rules) {
  EXPECT(verdict(revoke_req()), "ALLOW", "REVOKE_OK");
  json r = revoke_req(MALLORY);
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
  r = revoke_req(); r["tx"]["to"] = MALLORY;
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
  r = revoke_req(); r["tx"]["value"] = "1";
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
  r = revoke_req(); r["intent"].erase("permissionId");
  EXPECT(verdict(r), "CLARIFY", "PERMISSION_MISSING");
  r = revoke_req(); r["simDiff"]["approvals"].push_back({{"token", USDC}, {"owner", ME}, {"spender", MALLORY}, {"amount", "1"}, {"kind", "erc20"}});
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
  r = revoke_req(); r["simDiff"]["erc20Transfers"].push_back({{"token", USDC}, {"from", ME}, {"to", MALLORY}, {"amount", "1"}});
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
  r = revoke_req(); r.erase("simDiff");
  EXPECT(verdict(r), "DENY", "NOT_SIMULATED");
  r = revoke_req(); r["simDiff"]["reverted"] = true;
  EXPECT(verdict(r), "DENY", "SIM_REVERTED");
  r = revoke_req(); r["tx"]["gas"] = "900000";
  EXPECT(verdict(r), "DENY", "FEE_SANITY");
}

TEST(rule_BLOCKED_SIGNATURE_TYPE_in_check) {
  auto with_data = [](const std::string& data) { json r = transfer_req(); r["tx"]["data"] = data; return r; };
  std::string w = "000000000000000000000000" + MALLORY.substr(2);
  EXPECT(verdict(with_data("0x095ea7b3" + w + std::string(64, 'f'))), "DENY", "BLOCKED_SIGNATURE_TYPE");                       // unlimited approve
  EXPECT(verdict(with_data("0xa22cb465" + w + std::string(63, '0') + "1")), "DENY", "BLOCKED_SIGNATURE_TYPE");                 // setApprovalForAll
  EXPECT(verdict(with_data("0xd505accf" + w + w + std::string(64 * 5, '0'))), "DENY", "BLOCKED_SIGNATURE_TYPE");              // permit
  EXPECT(verdict(with_data("0x095ea7b3" + w + std::string(63, '0') + "1")), "DENY", "BLOCKED_SIGNATURE_TYPE");                 // approve to unknown spender
  EXPECT(verdict(with_data("0xdeadbeef")), "DENY", "TEMPLATE_MISMATCH");                                                       // unknown selector -> not the template
}

// ------------------------------------------------------------------ build
TEST(build_templates_and_errors) {
  json t = build_tx(transfer_intent());
  CHECK_EQ(t["to"].get<std::string>(), USDC);
  CHECK_EQ(t["value"].get<std::string>(), "0");
  CHECK_EQ(t["data"].get<std::string>(), "0xa9059cbb00000000000000000000000070997970c51812dc3a010c7d01b50e0d17dc79c800000000000000000000000000000000000000000000000000000000004c4b40");
  json e = build_tx(eth_intent());
  CHECK_EQ(e["to"].get<std::string>(), ALICE);
  CHECK_EQ(e["value"].get<std::string>(), "50000000000000000");
  CHECK_EQ(e["data"].get<std::string>(), "0x");
  json g = call("build", {{"intent", grant_req()["intent"]}, {"nonce", "1"}, {"maxFeePerGas", "1"}, {"maxPriorityFeePerGas", "1"}, {"gas", "1"}});
  CHECK_EQ(g["error"]["code"].get<std::string>(), "NO_TEMPLATE");
  json bad_to = transfer_intent(); bad_to["to"] = {{"prov", "NO_MATCH"}};
  CHECK(call("build", {{"intent", bad_to}, {"nonce", "1"}, {"maxFeePerGas", "1"}, {"maxPriorityFeePerGas", "1"}, {"gas", "1"}}).contains("error"));
  CHECK(call("build", {{"intent", transfer_intent()}, {"nonce", "9007199254740992"}, {"maxFeePerGas", "1"}, {"maxPriorityFeePerGas", "1"}, {"gas", "1"}}).contains("error"));
}

// ------------------------------------------------------------------ Mode B redemption
static json redeem_vec() { std::ifstream f(REDEEM_PATH); return json::parse(f); }
static json redeem_req(const std::string& cd) {
  json i = transfer_intent();
  return {{"intent", i}, {"redeemCalldata", cd}, {"delegation", {{"delegator", ME}}}, {"policy", policy()}, {"spentToday", json::object()},
          {"simDiff", clean_diff(i)}, {"now", NOW}};
}
// Native ETH (V-022): the execution must be a plain value transfer of exactly the amount to the payee, no calldata.
TEST(checkRedemption_native_eth) {
  json rv = redeem_vec();
  auto req = [&](const std::string& key) {
    json i = eth_intent();
    return json{{"intent", i}, {"redeemCalldata", rv[key]}, {"delegation", {{"delegator", ME}}}, {"policy", policy()}, {"spentToday", json::object()},
                {"simDiff", clean_diff(i)}, {"now", NOW}};
  };
  EXPECT(result("checkRedemption", req("ethGood")), "ALLOW", "REDEMPTION_OK");
  EXPECT(result("checkRedemption", req("ethWrongRecipient")), "DENY", "REDEMPTION_MISMATCH");
  EXPECT(result("checkRedemption", req("ethWrongAmount")), "DENY", "REDEMPTION_MISMATCH");
  EXPECT(result("checkRedemption", req("ethWithCalldata")), "DENY", "REDEMPTION_MISMATCH");   // a call INTO the payee could run code
  EXPECT(result("checkRedemption", req("ethViaToken")), "DENY", "REDEMPTION_MISMATCH");
  EXPECT(result("checkRedemption", req("good")), "DENY", "REDEMPTION_MISMATCH");               // an ERC-20 transfer is not this ETH intent
  json r = req("ethGood"); r["simDiff"]["ethTransfers"][0]["to"] = MALLORY;                     // the simulation must show the same move
  EXPECT(result("checkRedemption", r), "DENY", "SIM_DIFF_MISMATCH");
  r = req("ethGood"); r["simDiff"]["ethTransfers"][0]["amount"] = "1";
  EXPECT(result("checkRedemption", r), "DENY", "SIM_DIFF_MISMATCH");
  r = req("ethGood"); r["intent"]["amount"] = "999999999999999999999";                          // the caps still apply
  EXPECT(result("checkRedemption", r), "DENY", "PER_TX_CAP");
}

TEST(checkRedemption_decodes_real_MetaMask_encoding) {
  json rv = redeem_vec();
  CHECK_EQ(rv["selectorRedeem"].get<std::string>(), "0xcef6d209");
  json v = result("checkRedemption", redeem_req(rv["good"]));
  EXPECT(v, "ALLOW", "REDEMPTION_OK");
  CHECK(v.contains("approvalId"));
  EXPECT(result("checkRedemption", redeem_req(rv["wrongRecipient"])), "DENY", "REDEMPTION_MISMATCH");
  EXPECT(result("checkRedemption", redeem_req(rv["wrongAmount"])), "DENY", "REDEMPTION_MISMATCH");
  EXPECT(result("checkRedemption", redeem_req(rv["wrongTarget"])), "DENY", "REDEMPTION_MISMATCH");
  EXPECT(result("checkRedemption", redeem_req(rv["nonZeroValue"])), "DENY", "REDEMPTION_MISMATCH");
  EXPECT(result("checkRedemption", redeem_req(rv["approveInstead"])), "DENY", "REDEMPTION_MISMATCH");
  EXPECT(result("checkRedemption", redeem_req(rv["batchMode"])), "DENY", "REDEMPTION_MODE");
  EXPECT(result("checkRedemption", redeem_req(rv["tryMode"])), "DENY", "REDEMPTION_MODE");
  EXPECT(result("checkRedemption", redeem_req("0xa9059cbb")), "DENY", "REDEMPTION_MALFORMED");
  EXPECT(result("checkRedemption", redeem_req("0xcef6d209" + std::string(64, '0'))), "DENY", "REDEMPTION_MALFORMED");
  // the 52+ byte packed single execution
  kernel::Execution e = kernel::decode_execution(kernel::from_hex(rv["packedExecution"].get<std::string>()));
  CHECK_EQ(e.target, USDC);
  CHECK(e.value.is_zero());
  CHECK_EQ(kernel::to_hex(e.callData), kernel::to_hex(kernel::transfer_calldata(ALICE, *kernel::U256::from_dec("5000000"))));
}
TEST(checkRedemption_policy_checks_still_apply) {
  json rv = redeem_vec();
  json r = redeem_req(rv["good"]);
  r["intent"]["amount"] = "50000001"; EXPECT(result("checkRedemption", r), "DENY", "PER_TX_CAP");
  r = redeem_req(rv["good"]); r["spentToday"][USDC] = "96000000"; EXPECT(result("checkRedemption", r), "DENY", "DAILY_CAP");
  r = redeem_req(rv["good"]); r.erase("simDiff"); EXPECT(result("checkRedemption", r), "DENY", "NOT_SIMULATED");
  r = redeem_req(rv["good"]); r["simDiff"]["approvals"].push_back({{"token", USDC}, {"owner", ME}, {"spender", MALLORY}, {"amount", "1"}, {"kind", "erc20"}});
  EXPECT(result("checkRedemption", r), "DENY", "FORBIDDEN_SIDE_EFFECT");
  r = redeem_req(rv["good"]); r["delegation"]["delegator"] = MALLORY; EXPECT(result("checkRedemption", r), "DENY", "REDEMPTION_MISMATCH");
  r = redeem_req(rv["good"]); r["intent"]["token"]["address"] = FAKE_USDC; EXPECT(result("checkRedemption", r), "DENY", "TOKEN_NOT_ALLOWLISTED");
}

// ------------------------------------------------------------------ decode
TEST(decode_tx_calldata_kinds) {
  std::string w = "000000000000000000000000" + MALLORY.substr(2);
  auto d = [](const json& tx) { return result("decode", {{"kind", "tx"}, {"payload", tx}, {"policy", policy()}}); };
  json t = d({{"to", USDC}, {"value", "0"}, {"data", build_tx(transfer_intent())["data"]}});
  CHECK(!t["blocked"].get<bool>());
  CHECK_EQ(t["fields"]["function"].get<std::string>(), "transfer");
  CHECK_EQ(t["fields"]["recipient"].get<std::string>(), ALICE);
  CHECK_EQ(t["fields"]["amount"].get<std::string>(), "5000000");
  json a = d({{"to", USDC}, {"value", "0"}, {"data", "0x095ea7b3" + w + std::string(64, 'f')}});
  CHECK(a["blocked"].get<bool>()); CHECK_EQ(a["rule"].get<std::string>(), "BLOCKED_SIGNATURE_TYPE");
  json a2 = d({{"to", USDC}, {"value", "0"}, {"data", "0x095ea7b3" + w + std::string(63, '0') + "5"}});
  CHECK(a2["blocked"].get<bool>());  // bounded but unknown spender
  json a3 = d({{"to", USDC}, {"value", "0"}, {"data", "0x095ea7b3000000000000000000000000" + DM.substr(2) + std::string(63, '0') + "5"}});
  CHECK(!a3["blocked"].get<bool>() || a3["reason"] != "approval to an unknown spender");
  json s = d({{"to", USDC}, {"value", "0"}, {"data", "0xa22cb465" + w + std::string(63, '0') + "1"}});
  CHECK(s["blocked"].get<bool>());
  json p = d({{"to", USDC}, {"value", "0"}, {"data", "0xd505accf" + w + w + std::string(64 * 5, '0')}});
  CHECK(p["blocked"].get<bool>());
  json e = d({{"to", ALICE}, {"value", "1000"}, {"data", "0x"}});
  CHECK(!e["blocked"].get<bool>()); CHECK_EQ(e["fields"]["function"].get<std::string>(), "eth_transfer");
  json dis = d({{"to", DM}, {"value", "0"}, {"data", revoke_data(ME)}});
  CHECK(!dis["blocked"].get<bool>()); CHECK_EQ(dis["fields"]["function"].get<std::string>(), "disableDelegation");
  CHECK_EQ(dis["fields"]["delegator"].get<std::string>(), ME);
  json unk = d({{"to", MALLORY}, {"value", "0"}, {"data", "0xdeadbeef"}});
  CHECK(unk["blocked"].get<bool>());  // selector not in policy.contracts
  json rd = d({{"to", DM}, {"value", "0"}, {"data", redeem_vec()["good"]}});
  CHECK(!rd["blocked"].get<bool>());
  CHECK_EQ(rd["fields"]["executions"][0]["decodedName"].get<std::string>(), "transfer");
  json rd2 = d({{"to", DM}, {"value", "0"}, {"data", redeem_vec()["approveInstead"]}});
  CHECK(rd2["blocked"].get<bool>());
  json trunc = d({{"to", USDC}, {"value", "0"}, {"data", "0xa9059cbb00"}});
  CHECK(trunc["blocked"].get<bool>());
  // serialized unsigned tx hex is decoded as well
  json hex = result("decode", {{"kind", "tx"}, {"payload", kernel::to_hex(kernel::serialize_tx(kernel::parse_tx(build_tx(transfer_intent()))))}});
  CHECK_EQ(hex["fields"]["amount"].get<std::string>(), "5000000");
}

// Bare calldata (pasted without a destination): decoded, target reported as unknown, target-independent blocks kept.
TEST(decode_bare_calldata_without_to) {
  std::string w = "000000000000000000000000" + MALLORY.substr(2);
  auto d = [](const json& tx) { return result("decode", {{"kind", "tx"}, {"payload", tx}, {"policy", policy()}}); };
  json t = d({{"data", build_tx(transfer_intent())["data"]}});
  CHECK(!t["blocked"].get<bool>());                                        // a plain transfer is explained, not "blocked"
  CHECK_EQ(t["fields"]["function"].get<std::string>(), "transfer");
  CHECK_EQ(t["fields"]["recipient"].get<std::string>(), ALICE);
  CHECK_EQ(t["fields"]["amount"].get<std::string>(), "5000000");
  CHECK(t["fields"]["to"].is_null()); CHECK(!t["fields"]["targetKnown"].get<bool>());
  CHECK(t["summary"].get<std::string>().find("Target contract unknown") != std::string::npos);
  json nul = d({{"to", nullptr}, {"data", build_tx(transfer_intent())["data"]}});
  CHECK(!nul["blocked"].get<bool>());
  json a = d({{"data", "0x095ea7b3" + w + std::string(64, 'f')}});         // unlimited approve is blocked whatever the target
  CHECK(a["blocked"].get<bool>()); CHECK_EQ(a["rule"].get<std::string>(), "BLOCKED_SIGNATURE_TYPE");
  json s = d({{"data", "0xa22cb465" + w + std::string(63, '0') + "1"}});   // setApprovalForAll too
  CHECK(s["blocked"].get<bool>());
  json err = call("decode", {{"kind", "tx"}, {"payload", {{"value", "1"}}}});  // no `to` AND no data: still rejected
  CHECK(err.contains("error"));
}

int main() { return tiny::run(); }
