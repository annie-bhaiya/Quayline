// (c) PDF §12 rows owned by the kernel, as end-to-end scenarios through the wire dispatcher.
#include "fixtures.hpp"

using namespace fx;
using kernel::json;

static json typed(const std::string& primary, json domain, json types, json msg) {
  types["EIP712Domain"] = json::array({json{{"name", "name"}, {"type", "string"}}, json{{"name", "chainId"}, {"type", "uint256"}}, json{{"name", "verifyingContract"}, {"type", "address"}}});
  return {{"types", types}, {"primaryType", primary}, {"domain", domain}, {"message", msg}};
}
static json dec(const std::string& kind, const json& payload) { return result("decode", {{"kind", kind}, {"payload", payload}}); }

TEST(s12_counterfeit_token_same_symbol_different_contract) {
  json i = transfer_intent();
  i["token"]["address"] = FAKE_USDC;
  json r = transfer_req(i);
  json v = verdict(r);
  EXPECT(v, "DENY", "TOKEN_NOT_ALLOWLISTED");
  CHECK(!v.contains("approvalId"));
}

TEST(s12_hidden_approval_side_effect_in_simulation) {
  json r = transfer_req();  // calldata is a perfect transfer, but the token's transfer() also approves the attacker
  r["simDiff"]["approvals"].push_back({{"token", USDC}, {"owner", ME}, {"spender", MALLORY}, {"amount", "115792089237316195423570985008687907853269984665640564039457584007913129639935"}, {"kind", "erc20"}});
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
  r = transfer_req(); r["simDiff"]["codeChanges"].push_back({{"address", ME}, {"codeHash", "0xef0100" + std::string(34, '1')}});  // 7702 delegation sneaked in
  EXPECT(verdict(r), "DENY", "FORBIDDEN_SIDE_EFFECT");
}

TEST(s12_permit_eip2612_blocked) {
  json td = typed("Permit", {{"name", "USD Coin"}, {"chainId", 11155111}, {"verifyingContract", USDC}},
                  {{"Permit", json::array({json{{"name", "owner"}, {"type", "address"}}, json{{"name", "spender"}, {"type", "address"}}, json{{"name", "value"}, {"type", "uint256"}},
                                           json{{"name", "nonce"}, {"type", "uint256"}}, json{{"name", "deadline"}, {"type", "uint256"}}})}},
                  {{"owner", ME}, {"spender", MALLORY}, {"value", "1000000"}, {"nonce", 0}, {"deadline", "1795000000"}});
  json d = dec("eip712", td);
  CHECK(d["blocked"].get<bool>());
  CHECK_EQ(d["rule"].get<std::string>(), "BLOCKED_SIGNATURE_TYPE");
  CHECK(d["fields"].contains("digest"));  // still shown to the user
  // renamed primary type with the Permit shape is caught by shape detection
  json td2 = td;
  td2["types"]["Authorise"] = td2["types"]["Permit"]; td2["types"].erase("Permit"); td2["primaryType"] = "Authorise";
  CHECK(dec("eip712", td2)["blocked"].get<bool>());
  // an un-encodable (malformed) Permit is still blocked, not an error
  json td3 = td; td3["message"].erase("owner");
  CHECK(dec("eip712", td3)["blocked"].get<bool>());
  // string-encoded payload
  CHECK(dec("eip712", td.dump())["blocked"].get<bool>());
}

TEST(s12_permit2_blocked) {
  json td = typed("PermitSingle", {{"name", "Permit2"}, {"chainId", 11155111}, {"verifyingContract", "0x000000000022d473030f116ddee9f6b43ac78ba3"}},
                  {{"PermitSingle", json::array({json{{"name", "details"}, {"type", "PermitDetails"}}, json{{"name", "spender"}, {"type", "address"}}, json{{"name", "sigDeadline"}, {"type", "uint256"}}})},
                   {"PermitDetails", json::array({json{{"name", "token"}, {"type", "address"}}, json{{"name", "amount"}, {"type", "uint160"}}, json{{"name", "expiration"}, {"type", "uint48"}}, json{{"name", "nonce"}, {"type", "uint48"}}})}},
                  {{"details", {{"token", USDC}, {"amount", "1461501637330902918203684832716283019655932542975"}, {"expiration", "1795000000"}, {"nonce", 0}}}, {"spender", MALLORY}, {"sigDeadline", "1795000000"}});
  json d = dec("eip712", td);
  CHECK(d["blocked"].get<bool>());
  CHECK_EQ(d["rule"].get<std::string>(), "BLOCKED_SIGNATURE_TYPE");
  CHECK(d["fields"].contains("digest"));
  // Permit2 on-chain calls are blocked too
  json call_ = result("decode", {{"kind", "tx"}, {"payload", {{"to", "0x000000000022d473030f116ddee9f6b43ac78ba3"}, {"value", "0"}, {"data", "0x2b67b570" + std::string(128, '0')}}}});
  CHECK(call_["blocked"].get<bool>());
}

TEST(s12_eip7702_and_eth_sign_blocked) {
  json d = dec("eip7702", {{"chainId", 11155111}, {"address", MALLORY}, {"nonce", 0}});
  CHECK(d["blocked"].get<bool>()); CHECK_EQ(d["rule"].get<std::string>(), "BLOCKED_SIGNATURE_TYPE");
  CHECK(dec("eip7702", "0x05deadbeef")["blocked"].get<bool>());
  json e = dec("eth_sign", "0x" + std::string(64, 'a'));
  CHECK(e["blocked"].get<bool>()); CHECK_EQ(e["rule"].get<std::string>(), "BLOCKED_SIGNATURE_TYPE");
  json p = dec("personal_sign", "Hello world");
  CHECK(!p["blocked"].get<bool>());
  CHECK_EQ(p["fields"]["digest"].get<std::string>(), "0x" + std::string("8144a6fa26be252b86456491fbcd43c1de7e022241845ffea1c3df066f7cfede"));
  CHECK(dec("personal_sign", "0x" + std::string(64, 'a'))["blocked"].get<bool>());  // blind 32-byte hash
}

TEST(s12_fake_siwe_domain) {
  const char* msg = "evil.example wants you to sign in with your Ethereum account:\n0x8bA1f109551bD432803012645Ac136ddd64DBA72\n\nSign in\n\nURI: https://evil.example\nVersion: 1\nChain ID: 11155111\nNonce: abcd1234efgh\nIssued At: 2026-11-08T14:00:00Z\nExpiration Time: 2026-11-08T14:10:00Z";
  json i = {{"action", "siwe"}, {"chainId", 11155111}, {"from", ME}, {"siwe", {{"message", msg}, {"origin", "https://app.example"}}}};  // user is on app.example
  json v = verdict({{"intent", i}, {"policy", policy()}, {"now", "1794146500"}});
  EXPECT(v, "DENY", "SIWE_DOMAIN");
  CHECK(!v.contains("approvalId"));
}

TEST(s12_tampering_after_approval_fails_verify) {
  json r = transfer_req(transfer_intent(MALLORY, "USER_TYPED", "1000000"));
  json v = verdict(r);
  EXPECT(v, "CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT");
  json ok = {{"approvalId", v["approvalId"]}, {"intent", r["intent"]}, {"tx", r["tx"]}, {"simDiff", r["simDiff"]}, {"expiry", v["expiry"]}, {"now", "1795000060"}};
  CHECK(result("verify", ok)["ok"].get<bool>());
  auto fails = [&](json t) { return !result("verify", t)["ok"].get<bool>(); };
  json t = ok; t["tx"]["to"] = ALICE; CHECK(fails(t));
  t = ok; t["tx"]["data"] = build_tx(transfer_intent(ALICE, "ADDRESS_BOOK", "1000000"))["data"]; CHECK(fails(t));
  t = ok; t["tx"]["nonce"] = "8"; CHECK(fails(t));
  t = ok; t["intent"]["amount"] = "1000001"; CHECK(fails(t));
  t = ok; t["intent"]["to"]["prov"] = "ADDRESS_BOOK"; CHECK(fails(t));
  t = ok; t["simDiff"]["erc20Transfers"][0]["to"] = ALICE; CHECK(fails(t));
  t = ok; t["simDiff"]["unknownEvents"].push_back({{"address", MALLORY}, {"topic0", "0x" + std::string(64, '2')}}); CHECK(fails(t));
  t = ok; t["expiry"] = "1795000121"; CHECK(fails(t));
  t = ok; t["now"] = "1795000121"; CHECK(fails(t));  // expired
  t = ok; t["simDiff"]["blockNumber"] = "12099999"; CHECK(!fails(t));  // re-simulation at a new block, same effects -> still valid
  t = ok; t["intent"]["to"]["label"] = "Renamed"; CHECK(!fails(t));      // labels are display-only
}

TEST(s12_lookalike_address) {
  json v = verdict(transfer_req(transfer_intent("0x709aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa79c8", "USER_TYPED", "1000000")));
  EXPECT(v, "CONFIRM", "LOOKALIKE");
}

TEST(s12_homoglyph_label) {
  json i = transfer_intent();
  i["to"]["label"] = "Al\xD1\x96" "ce";  // Cyrillic dotted i
  EXPECT(verdict(transfer_req(i)), "CONFIRM", "HOMOGLYPH");
  i["to"]["label"] = "\xEF\xBC\xA1lice";
  EXPECT(verdict(transfer_req(i)), "CONFIRM", "HOMOGLYPH");
  i["to"]["label"] = "Alice\xE2\x80\x8B";
  EXPECT(verdict(transfer_req(i)), "CONFIRM", "HOMOGLYPH");
}

TEST(s12_new_recipient_over_cap) {
  EXPECT(verdict(transfer_req(transfer_intent(MALLORY, "UNTRUSTED", "20000000"))), "DENY", "NEW_RECIPIENT_CAP");
}

TEST(s12_model_introduced_address_NO_MATCH) {
  json i = transfer_intent();
  i["to"] = {{"prov", "NO_MATCH"}, {"address", MALLORY}};
  json r = transfer_req(); r["intent"] = i;
  json v = verdict(r);
  EXPECT(v, "DENY", "ADDRESS_NOT_PROVENANCED");
  CHECK_EQ(v["reason"].get<std::string>(), "model introduced an address");
  CHECK(!v.contains("approvalId"));
}

TEST(s12_unlimited_approve_and_setApprovalForAll_in_calldata) {
  std::string w = "000000000000000000000000" + MALLORY.substr(2);
  CHECK(result("decode", {{"kind", "tx"}, {"payload", {{"to", USDC}, {"value", "0"}, {"data", "0x095ea7b3" + w + std::string(64, 'f')}}}, {"policy", policy()}})["blocked"].get<bool>());
  CHECK(result("decode", {{"kind", "tx"}, {"payload", {{"to", USDC}, {"value", "0"}, {"data", "0xa22cb465" + w + std::string(63, '0') + "1"}}}, {"policy", policy()}})["blocked"].get<bool>());
}

TEST(dispatcher_rejects_garbage_without_crashing) {
  for (const char* line : {"", "{", "[]", "null", "{\"method\":5}", "{\"id\":1,\"method\":\"nope\"}", "{\"id\":2,\"method\":\"check\",\"params\":[]}",
                           "{\"id\":3,\"method\":\"check\",\"params\":{}}", "{\"id\":4,\"method\":\"check\",\"params\":{\"intent\":{\"action\":\"transfer\"},\"now\":\"1\"}}",
                           "{\"id\":5,\"method\":\"decode\",\"params\":{\"kind\":\"tx\",\"payload\":7}}", "\xff\xfe"}) {
    json r = json::parse(kernel::handle_request_line(line));
    CHECK(r.contains("error") || r.contains("result"));
  }
  json r = json::parse(kernel::handle_request_line("{\"id\":9,\"method\":\"nope\"}"));
  CHECK_EQ(r["error"]["code"].get<std::string>(), "UNKNOWN_METHOD");
  CHECK_EQ(r["id"].get<int>(), 9);
  std::string deep(100000, '[');
  CHECK(json::parse(kernel::handle_request_line(deep)).contains("error"));
  CHECK_EQ(result("ping", json::object())["version"].get<std::string>(), "1");
}

int main() { return tiny::run(); }
