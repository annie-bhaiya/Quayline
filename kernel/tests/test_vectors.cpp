// (a) Every golden vector in contracts/vectors/approval_id.json, byte for byte.
#include <fstream>

#include "tiny.hpp"

using namespace kernel;

TEST(golden_vectors_all_intermediates) {
  std::ifstream f(VECTORS_PATH);
  CHECK(f.good());
  json doc = json::parse(f);
  CHECK(doc["cases"].size() >= 11);
  for (const auto& c : doc["cases"]) {
    std::string name = c["name"];
    const json& in = c["input"];
    const json& ex = c["expected"];
    printf("  vector %s\n", name.c_str());
    ApprovalParts a = approval_from_params(in);
    CHECK_EQ(a.canonicalIntent, ex["canonicalIntent"].get<std::string>());
    if (ex["canonicalDiff"].is_null()) CHECK(!a.canonicalDiff.has_value());
    else { CHECK(a.canonicalDiff.has_value()); CHECK_EQ(a.canonicalDiff.value_or(""), ex["canonicalDiff"].get<std::string>()); }
    CHECK_EQ(a.payloadHex, ex["payloadHex"].get<std::string>());
    CHECK_EQ(a.diffHashHex, ex["diffHashHex"].get<std::string>());
    CHECK_EQ(a.expiryHex, ex["expiryHex"].get<std::string>());
    CHECK_EQ(a.approvalId, ex["approvalId"].get<std::string>());
    // same result through the wire protocol
    json req = {{"id", 1}, {"method", "approvalId"}, {"params", in}};
    json resp = json::parse(handle_request_line(req.dump()));
    CHECK_EQ(resp["result"]["approvalId"].get<std::string>(), ex["approvalId"].get<std::string>());
  }
}

TEST(vectors_tx_round_trip_through_rlp_decoder) {
  std::ifstream f(VECTORS_PATH);
  json doc = json::parse(f);
  for (const auto& c : doc["cases"]) {
    if (!c["input"].contains("tx")) continue;
    Tx t = parse_tx(c["input"]["tx"]);
    Bytes ser = serialize_tx(t);
    CHECK_EQ(to_hex(ser), c["expected"]["payloadHex"].get<std::string>());
    Tx back = deserialize_tx(ser);
    CHECK_EQ(tx_to_json(back).dump(), tx_to_json(t).dump());
  }
}

TEST(verify_detects_tampering_and_expiry) {
  std::ifstream f(VECTORS_PATH);
  json doc = json::parse(f);
  const json& c = doc["cases"][0];
  json p = c["input"];
  p["approvalId"] = c["expected"]["approvalId"];
  p["now"] = "1795000000";
  auto call = [](json params) { return json::parse(handle_request_line(json{{"id", 1}, {"method", "verify"}, {"params", params}}.dump()))["result"]; };
  CHECK(call(p)["ok"].get<bool>());
  json late = p; late["now"] = "1795000121";
  CHECK(!call(late)["ok"].get<bool>());
  json tampered = p;  // swap recipient in calldata and in intent after approval
  tampered["tx"]["data"] = "0xa9059cbb0000000000000000000000003c44cdddb6a900fa2b585dd299e03d12fa4293bc00000000000000000000000000000000000000000000000000000000004c4b40";
  CHECK(!call(tampered)["ok"].get<bool>());
  json amt = p; amt["tx"]["gas"] = "65001";
  CHECK(!call(amt)["ok"].get<bool>());
  json eff = p; eff["simDiff"]["approvals"] = json::array({json{{"token", "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238"}}});
  CHECK(!call(eff)["ok"].get<bool>());
}

int main() { return tiny::run(); }
