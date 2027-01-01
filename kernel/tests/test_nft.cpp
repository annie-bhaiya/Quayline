// V-046: NFT transfers (kernel/src/nft.cpp) and the NFT-related blocks in decode / the other actions. One test per rule.
#include "fixtures.hpp"
#include "../src/internal.hpp"

using namespace fx;
using kernel::json;

static const std::string COLL = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
static const std::string ID = "42";
static const std::string ADDR_WORD_PAD = "000000000000000000000000";

static json nft_intent(const std::string& to = ALICE, const std::string& prov = "ADDRESS_BOOK", const std::string& id = ID) {
  return {{"action", "nft_transfer"}, {"chainId", 11155111}, {"from", ME}, {"to", party(to, prov)},
          {"nft", {{"collection", COLL}, {"tokenId", id}, {"standard", "erc721"}}}};
}
static json nft_tx(const json& intent) {
  return result("build", {{"intent", intent}, {"nonce", "7"}, {"maxFeePerGas", "3000000000"}, {"maxPriorityFeePerGas", "1000000000"}, {"gas", "90000"}})["tx"];
}
static json nft_diff(const json& intent) {
  json to = intent["to"]["address"];
  return {{"blockNumber", "12089000"}, {"reverted", false}, {"ethTransfers", json::array()}, {"erc20Transfers", json::array()},
          {"approvals", json::array()}, {"codeChanges", json::array()}, {"unknownEvents", json::array()},
          {"nftTransfers", json::array({{{"token", COLL}, {"from", ME}, {"to", to}, {"tokenId", intent["nft"]["tokenId"]}, {"ownerAfter", to}}})}};
}
static json nft_req(const json& intent = nft_intent()) {
  return {{"intent", intent}, {"policy", policy()}, {"spentToday", json::object()}, {"tx", nft_tx(intent)}, {"simDiff", nft_diff(intent)}, {"now", NOW}};
}

TEST(nft_build_is_the_safeTransferFrom_template) {
  json t = nft_tx(nft_intent());
  CHECK_EQ(t["to"].get<std::string>(), COLL);
  CHECK_EQ(t["value"].get<std::string>(), "0");
  CHECK_EQ(t["data"].get<std::string>(), "0x42842e0e" + ADDR_WORD_PAD + ME.substr(2) + ADDR_WORD_PAD + ALICE.substr(2) + std::string(62, '0') + "2a");
  // a 78-digit token id (2^256-1) is encoded, not truncated
  std::string max = "115792089237316195423570985008687907853269984665640564039457584007913129639935";
  CHECK_EQ(nft_tx(nft_intent(ALICE, "ADDRESS_BOOK", max))["data"].get<std::string>().substr(138), std::string(64, 'f'));
  // a NO_MATCH recipient, a token or amount on the intent, a malformed nft block: no template
  json bad = nft_intent(); bad["to"] = {{"prov", "NO_MATCH"}};
  CHECK_EQ(call("build", {{"intent", bad}, {"nonce", "1"}, {"maxFeePerGas", "1"}, {"maxPriorityFeePerGas", "1"}, {"gas", "1"}})["error"]["code"].get<std::string>(), "ADDRESS_NOT_PROVENANCED");
  json withAmt = nft_intent(); withAmt["amount"] = "1";
  CHECK(call("build", {{"intent", withAmt}, {"nonce", "1"}, {"maxFeePerGas", "1"}, {"maxPriorityFeePerGas", "1"}, {"gas", "1"}}).contains("error"));
  for (const char* k : {"collection", "tokenId", "standard"}) {
    json m = nft_intent(); m["nft"].erase(k);
    CHECK(call("build", {{"intent", m}, {"nonce", "1"}, {"maxFeePerGas", "1"}, {"maxPriorityFeePerGas", "1"}, {"gas", "1"}}).contains("error"));
  }
  json lead = nft_intent(); lead["nft"]["tokenId"] = "042";
  CHECK(call("build", {{"intent", lead}, {"nonce", "1"}, {"maxFeePerGas", "1"}, {"maxPriorityFeePerGas", "1"}, {"gas", "1"}}).contains("error"));
  json num = nft_intent(); num["nft"]["tokenId"] = 42;
  CHECK(call("build", {{"intent", num}, {"nonce", "1"}, {"maxFeePerGas", "1"}, {"maxPriorityFeePerGas", "1"}, {"gas", "1"}}).contains("error"));
  json std1155 = nft_intent(); std1155["nft"]["standard"] = "erc1155";
  CHECK(call("build", {{"intent", std1155}, {"nonce", "1"}, {"maxFeePerGas", "1"}, {"maxPriorityFeePerGas", "1"}, {"gas", "1"}}).contains("error"));
}

TEST(nft_never_ALLOW_saved_contact_is_CONFIRM_NFT_TRANSFER_CONFIRM) {
  json v = verdict(nft_req());
  EXPECT(v, "CONFIRM", "NFT_TRANSFER_CONFIRM");
  CHECK(v.contains("approvalId") && v["approvalId"].get<std::string>().size() == 66);
  CHECK_EQ(verdict(nft_req()).dump(), v.dump());   // deterministic
  // the approval id is the standard one over intent ‖ tx ‖ diff ‖ expiry
  json r = nft_req();
  json id = result("approvalId", {{"intent", r["intent"]}, {"tx", r["tx"]}, {"simDiff", r["simDiff"]}, {"expiry", "1795000120"}});
  CHECK_EQ(id["approvalId"].get<std::string>(), v["approvalId"].get<std::string>());
}

TEST(nft_recipient_rules_are_the_transfer_rules_without_a_cap) {
  EXPECT(verdict(nft_req(nft_intent(MALLORY, "USER_TYPED"))), "CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT");
  EXPECT(verdict(nft_req(nft_intent(ALICE, "UNTRUSTED"))), "CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT");
  EXPECT(verdict(nft_req(nft_intent(MALLORY, "ENS_VERIFIED"))), "CONFIRM", "ENS_UNSAVED");
  // look-alike of Alice (same first 3 and last 4 hex)
  std::string look = ALICE.substr(0, 5) + std::string(33, '1') + ALICE.substr(38);
  EXPECT(verdict(nft_req(nft_intent(look, "USER_TYPED"))), "CONFIRM", "LOOKALIKE");
  json h = nft_intent(); h["to"]["label"] = "Аlice";   // Cyrillic А
  EXPECT(verdict(nft_req(h)), "CONFIRM", "HOMOGLYPH");
  json nm = nft_intent(); nm["to"] = {{"prov", "NO_MATCH"}, {"address", MALLORY}};
  json r = nft_req(); r["intent"] = nm;
  EXPECT(verdict(r), "DENY", "ADDRESS_NOT_PROVENANCED");
}

TEST(rule_NFT_RECIPIENT_INVALID) {
  for (const std::string& bad : {ZERO, COLL, ME}) {
    json r = nft_req(); r["intent"]["to"] = party(bad, "USER_TYPED");
    EXPECT(verdict(r), "DENY", "NFT_RECIPIENT_INVALID");
  }
}

TEST(nft_chain_and_fee_rules) {
  json r = nft_req(); r["policy"]["chainIds"] = json::array({1});
  EXPECT(verdict(r), "DENY", "CHAIN_NOT_ALLOWED");
  r = nft_req(); r["tx"]["gas"] = "900000";
  EXPECT(verdict(r), "DENY", "FEE_SANITY");
  r = nft_req(); r["tx"]["chainId"] = 1;
  EXPECT(verdict(r), "DENY", "CHAIN_MISMATCH");
}

TEST(nft_TEMPLATE_MISMATCH_and_blocked_calldata) {
  std::string w = ADDR_WORD_PAD + MALLORY.substr(2);
  auto with_data = [](const std::string& data) { json r = nft_req(); r["tx"]["data"] = data; return r; };
  // setApprovalForAll and NFT approve on the collection: blocked, named as such
  EXPECT(verdict(with_data("0xa22cb465" + w + std::string(63, '0') + "1")), "DENY", "BLOCKED_SIGNATURE_TYPE");
  EXPECT(verdict(with_data("0x095ea7b3" + w + std::string(62, '0') + "2a")), "DENY", "BLOCKED_SIGNATURE_TYPE");
  // transferFrom (no receiver check) and safeTransferFrom with data are not the template
  std::string args = ADDR_WORD_PAD + ME.substr(2) + ADDR_WORD_PAD + ALICE.substr(2) + std::string(62, '0') + "2a";
  EXPECT(verdict(with_data("0x23b872dd" + args)), "DENY", "TEMPLATE_MISMATCH");
  EXPECT(verdict(with_data("0xb88d4fde" + args + std::string(62, '0') + "80" + std::string(64, '0'))), "DENY", "TEMPLATE_MISMATCH");
  // other recipient, other token id, other sender in calldata
  EXPECT(verdict(with_data("0x42842e0e" + ADDR_WORD_PAD + ME.substr(2) + w + std::string(62, '0') + "2a")), "DENY", "TEMPLATE_MISMATCH");
  EXPECT(verdict(with_data("0x42842e0e" + ADDR_WORD_PAD + ME.substr(2) + ADDR_WORD_PAD + ALICE.substr(2) + std::string(62, '0') + "2b")), "DENY", "TEMPLATE_MISMATCH");
  EXPECT(verdict(with_data("0x42842e0e" + w + ADDR_WORD_PAD + ALICE.substr(2) + std::string(62, '0') + "2a")), "DENY", "TEMPLATE_MISMATCH");
  json r = nft_req(); r["tx"]["to"] = MALLORY;
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
  r = nft_req(); r["tx"]["value"] = "1";
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
  r = nft_req(); r.erase("tx");
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
  json withTok = nft_intent(); withTok["token"] = usdc_token();
  r = nft_req(); r["intent"] = withTok;
  EXPECT(verdict(r), "DENY", "TEMPLATE_MISMATCH");
}

TEST(nft_simulation_rules) {
  json r = nft_req(); r.erase("simDiff");
  EXPECT(verdict(r), "DENY", "NOT_SIMULATED");
  r = nft_req(); r["simDiff"]["reverted"] = true;
  EXPECT(verdict(r), "DENY", "SIM_REVERTED");
  r = nft_req(); r["simDiff"].erase("nftTransfers");
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = nft_req(); r["simDiff"]["nftTransfers"].push_back(r["simDiff"]["nftTransfers"][0]);   // two NFTs move
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  for (const char* k : {"to", "from", "token"}) {
    r = nft_req(); r["simDiff"]["nftTransfers"][0][k] = MALLORY;
    EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  }
  r = nft_req(); r["simDiff"]["nftTransfers"][0]["tokenId"] = "43";
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = nft_req(); r["simDiff"]["nftTransfers"][0]["ownerAfter"] = MALLORY;   // the log says Alice, ownerOf says someone else
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = nft_req(); r["simDiff"]["nftTransfers"][0].erase("ownerAfter");      // ownerOf could not be read after the transfer
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = nft_req(); r["simDiff"]["erc20Transfers"].push_back({{"token", USDC}, {"from", ME}, {"to", MALLORY}, {"amount", "1"}});
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = nft_req(); r["simDiff"]["ethTransfers"].push_back({{"from", ME}, {"to", MALLORY}, {"amount", "1"}});
  EXPECT(verdict(r), "DENY", "SIM_DIFF_MISMATCH");
  r = nft_req(); r["simDiff"]["unknownEvents"].push_back({{"address", COLL}, {"topic0", "0x" + std::string(64, '1')}});
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
  r = nft_req(); r["simDiff"]["codeChanges"].push_back({{"address", ME}, {"codeHash", "0x" + std::string(64, '2')}});
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
}

TEST(nft_approvals_in_the_diff) {
  // OpenZeppelin < v5 clears the token's approval on transfer: Approval(owner, 0x0, tokenId). Allowed, and only that.
  json clear = {{"token", COLL}, {"owner", ME}, {"spender", ZERO}, {"amount", ID}, {"kind", "erc721"}};
  json r = nft_req(); r["simDiff"]["approvals"].push_back(clear);
  EXPECT(verdict(r), "CONFIRM", "NFT_TRANSFER_CONFIRM");
  json toSomeone = clear; toSomeone["spender"] = MALLORY;
  r = nft_req(); r["simDiff"]["approvals"].push_back(toSomeone);
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
  json otherId = clear; otherId["amount"] = "43";
  r = nft_req(); r["simDiff"]["approvals"].push_back(otherId);
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
  json all = {{"token", COLL}, {"owner", ME}, {"spender", MALLORY}, {"amount", "1"}, {"kind", "all"}};
  r = nft_req(); r["simDiff"]["approvals"].push_back(all);
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
  json erc20 = {{"token", USDC}, {"owner", ME}, {"spender", MALLORY}, {"amount", "1"}, {"kind", "erc20"}};
  r = nft_req(); r["simDiff"]["approvals"].push_back(erc20);
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
}

TEST(an_NFT_moving_is_a_side_effect_for_every_other_action) {
  json nftMove = {{"token", COLL}, {"from", ME}, {"to", MALLORY}, {"tokenId", ID}, {"ownerAfter", MALLORY}};
  json r = transfer_req(); r["simDiff"]["nftTransfers"] = json::array({nftMove});
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
  r = transfer_req(); r["simDiff"]["nftTransfers"] = json::array();       // an empty array is no effect
  EXPECT(verdict(r), "ALLOW", "POLICY_OK");
  r = transfer_req(); r["simDiff"]["nftTransfers"] = "x";
  CHECK(call("check", r).contains("error"));
}

// The same for a revoke (disableDelegation) and a Mode B redemption: an NFT moving in the diff is refused.
TEST(an_NFT_moving_is_refused_in_revoke_and_redemption) {
  json nftMove = {{"token", COLL}, {"from", ME}, {"to", MALLORY}, {"tokenId", ID}, {"ownerAfter", MALLORY}};
  auto w = [](const std::string& a) { return std::string(24, '0') + a.substr(2); };
  auto n = [](int v) { char b[65]; snprintf(b, sizeof b, "%064x", v); return std::string(b); };
  std::string data = "0x49934047" + n(32) + w(ALICE) + w(ME) + std::string(64, '0') + n(0xc0) + n(1) + n(0xe0) + n(0) + n(0);
  json rv = {{"intent", {{"action", "revoke_allowance"}, {"chainId", 11155111}, {"from", ME}, {"permissionId", "perm:podcast"}}}, {"policy", policy()}, {"now", NOW},
             {"tx", {{"chainId", 11155111}, {"nonce", "3"}, {"maxPriorityFeePerGas", "1000000000"}, {"maxFeePerGas", "3000000000"}, {"gas", "80000"}, {"to", DM}, {"value", "0"}, {"data", data}}},
             {"simDiff", {{"blockNumber", "1"}, {"reverted", false}, {"ethTransfers", json::array()}, {"erc20Transfers", json::array()}, {"approvals", json::array()},
                          {"codeChanges", json::array()}, {"unknownEvents", json::array()}}}};
  EXPECT(verdict(rv), "ALLOW", "REVOKE_OK");
  rv["simDiff"]["nftTransfers"] = json::array({nftMove});
  EXPECT(verdict(rv), "DENY", "FORBIDDEN_SIDE_EFFECT");
  std::ifstream f(REDEEM_PATH);
  json vec = json::parse(f);
  json i = transfer_intent();
  json rr = {{"intent", i}, {"redeemCalldata", vec["good"]}, {"delegation", {{"delegator", ME}}}, {"policy", policy()}, {"spentToday", json::object()}, {"simDiff", clean_diff(i)}, {"now", NOW}};
  CHECK(result("checkRedemption", rr)["kind"] != "DENY");
  rr["simDiff"]["nftTransfers"] = json::array({nftMove});
  EXPECT(result("checkRedemption", rr), "DENY", "FORBIDDEN_SIDE_EFFECT");
}

TEST(nft_import_is_nothing_signed) {
  json i = {{"action", "nft_import"}, {"chainId", 11155111}, {"from", ME}};
  EXPECT(verdict({{"intent", i}, {"policy", policy()}, {"now", NOW}}), "ALLOW", "NOTHING_SIGNED");
}

TEST(decode_names_NFT_calls_and_blocks_NFT_approvals) {
  auto d = [](const json& tx) { return result("decode", {{"kind", "tx"}, {"payload", tx}, {"policy", policy()}}); };
  auto dn = [](const json& tx) { return result("decode", {{"kind", "tx"}, {"payload", tx}}); };
  std::string args = ADDR_WORD_PAD + ME.substr(2) + ADDR_WORD_PAD + ALICE.substr(2) + std::string(62, '0') + "2a";
  json s = dn({{"to", COLL}, {"value", "0"}, {"data", "0x42842e0e" + args}});
  CHECK(!s["blocked"].get<bool>());
  CHECK_EQ(s["fields"]["function"].get<std::string>(), "nft_safeTransferFrom");
  CHECK_EQ(s["fields"]["tokenId"].get<std::string>(), "42");
  CHECK_EQ(s["fields"]["recipient"].get<std::string>(), ALICE);
  // with the policy: a collection that is not in policy.contracts is refused like any other contract call (explain path)
  CHECK(d({{"to", COLL}, {"value", "0"}, {"data", "0x42842e0e" + args}})["blocked"].get<bool>());
  json tf = dn({{"to", COLL}, {"value", "0"}, {"data", "0x23b872dd" + args}});
  CHECK_EQ(tf["fields"]["function"].get<std::string>(), "transferFrom");
  CHECK(tf["summary"].get<std::string>().find("ERC-721") != std::string::npos);
  // NFT approve: approve(spender, tokenId) on a contract that is not an allowlisted ERC-20 is blocked even to a known spender
  std::string dmw = ADDR_WORD_PAD + DM.substr(2);
  json ap = d({{"to", COLL}, {"value", "0"}, {"data", "0x095ea7b3" + dmw + std::string(62, '0') + "2a"}});
  CHECK(ap["blocked"].get<bool>());
  CHECK(ap["reason"].get<std::string>().find("NFT") != std::string::npos);
  json bare = d({{"data", "0x095ea7b3" + dmw + std::string(62, '0') + "2a"}});
  CHECK(bare["blocked"].get<bool>());
  json sa = d({{"to", COLL}, {"value", "0"}, {"data", "0xa22cb465" + dmw + std::string(63, '0') + "1"}});
  CHECK(sa["blocked"].get<bool>()); CHECK_EQ(sa["rule"].get<std::string>(), "BLOCKED_SIGNATURE_TYPE");
  // truncated NFT calldata is malformed, i.e. blocked
  CHECK(dn({{"to", COLL}, {"value", "0"}, {"data", "0x42842e0e" + args.substr(0, 100)}})["blocked"].get<bool>());
}

int main() { return tiny::run(); }
