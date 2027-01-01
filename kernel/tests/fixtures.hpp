#pragma once
#include <fstream>

#include "tiny.hpp"

namespace fx {
using kernel::json;
inline const std::string ME = "0x8ba1f109551bd432803012645ac136ddd64dba72";
inline const std::string ALICE = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
inline const std::string BOB = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
inline const std::string MALLORY = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
inline const std::string USDC = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
inline const std::string FAKE_USDC = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7239";
inline const std::string ZERO = "0x0000000000000000000000000000000000000000";
inline const std::string DM = "0xdb9b1e94b5b69df7e401ddbede43491141047db3";
inline const std::string NOW = "1795000000";

inline json call(const std::string& method, const json& params) {
  return json::parse(kernel::handle_request_line(json{{"id", 1}, {"method", method}, {"params", params}}.dump()));
}
inline json result(const std::string& method, const json& params) {
  json r = call(method, params);
  if (!r.contains("result")) { printf("  unexpected error response: %s\n", r.dump().c_str()); return json::object(); }
  return r["result"];
}
inline json verdict(const json& params) { return result("check", params); }

inline json usdc_token() { return {{"symbol", "USDC"}, {"address", USDC}, {"decimals", 6}}; }
inline json eth_token() { return {{"symbol", "ETH"}, {"address", ZERO}, {"decimals", 18}}; }

inline json policy() {
  return json::parse(R"({
    "chainIds":[11155111],
    "tokens":[{"symbol":"ETH","address":"0x0000000000000000000000000000000000000000","decimals":18},
              {"symbol":"USDC","address":"0x1c7d4b196cb0c7b01d743fbc6116a902379c7238","decimals":6}],
    "perTxCap":{"0x0000000000000000000000000000000000000000":"100000000000000000","0x1c7d4b196cb0c7b01d743fbc6116a902379c7238":"50000000"},
    "dailyCap":{"0x0000000000000000000000000000000000000000":"500000000000000000","0x1c7d4b196cb0c7b01d743fbc6116a902379c7238":"100000000"},
    "newRecipientCap":{"0x0000000000000000000000000000000000000000":"10000000000000000","0x1c7d4b196cb0c7b01d743fbc6116a902379c7238":"10000000"},
    "maxFeeWei":"2000000000000000","maxGas":"500000",
    "contracts":[{"address":"0x1c7d4b196cb0c7b01d743fbc6116a902379c7238","selectors":["0xa9059cbb"]},
                 {"address":"0xdb9b1e94b5b69df7e401ddbede43491141047db3","selectors":["0x49934047","0xcef6d209"]}],
    "book":[{"address":"0x70997970c51812dc3a010c7d01b50e0d17dc79c8","label":"Alice","prov":"ADDRESS_BOOK"},
            {"address":"0x90f79bf6eb2c4f870365e785982e1f101e93b906","label":"Bob","prov":"ADDRESS_BOOK"}],
    "lookalike":{"prefix":3,"suffix":4},
    "approvalTtlSeconds":120,
    "grant":{"maxPeriodSeconds":"2592000","maxExpirySeconds":"7776000"},
    "siwe":{"maxValiditySeconds":600}})");
}

inline json party(const std::string& addr, const std::string& prov = "ADDRESS_BOOK") { return {{"address", addr}, {"prov", prov}}; }
inline json transfer_intent(const std::string& to = ALICE, const std::string& prov = "ADDRESS_BOOK", const std::string& amount = "5000000") {
  return {{"action", "transfer"}, {"chainId", 11155111}, {"from", ME}, {"token", usdc_token()}, {"to", party(to, prov)}, {"amount", amount}};
}
inline json eth_intent(const std::string& to = ALICE, const std::string& prov = "ADDRESS_BOOK", const std::string& amount = "50000000000000000") {
  json i = transfer_intent(to, prov, amount);
  i["token"] = eth_token();
  return i;
}
inline json build_tx(const json& intent, const std::string& gas = "65000") {
  return result("build", {{"intent", intent}, {"nonce", "7"}, {"maxFeePerGas", "3000000000"}, {"maxPriorityFeePerGas", "1000000000"}, {"gas", gas}})["tx"];
}
inline json clean_diff(const json& intent) {
  json d = {{"blockNumber", "12089000"}, {"reverted", false}, {"ethTransfers", json::array()}, {"erc20Transfers", json::array()},
            {"approvals", json::array()}, {"codeChanges", json::array()}, {"unknownEvents", json::array()}};
  json to = intent["to"].contains("address") ? intent["to"]["address"] : json(ALICE);
  if (intent["token"]["address"] == ZERO) d["ethTransfers"].push_back({{"from", intent["from"]}, {"to", to}, {"amount", intent["amount"]}});
  else d["erc20Transfers"].push_back({{"token", intent["token"]["address"]}, {"from", intent["from"]}, {"to", to}, {"amount", intent["amount"]}});
  return d;
}
// A complete, ALLOW-able transfer request.
inline json transfer_req(const json& intent = transfer_intent()) {
  return {{"intent", intent}, {"policy", policy()}, {"spentToday", json::object()}, {"tx", build_tx(intent)}, {"simDiff", clean_diff(intent)}, {"now", NOW}};
}
inline std::string kind(const json& v) { return v.value("kind", "?"); }
inline std::string rule(const json& v) { return v.value("rule", "?"); }
}  // namespace fx

#define EXPECT(verdictExpr, wantKind, wantRule)                                    \
  do {                                                                             \
    fx::json _v = (verdictExpr);                                                   \
    CHECK_EQ(fx::kind(_v) + "/" + fx::rule(_v), std::string(wantKind "/" wantRule)); \
  } while (0)
