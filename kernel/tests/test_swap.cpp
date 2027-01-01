// V-047: swap templates (byte-equal to viem's encoding), the pinned Uniswap constants, and one test per swap rule.
#include <fstream>

#include "fixtures.hpp"
#include "../src/swap.hpp"

using namespace fx;
using kernel::json;

static const std::string ROUTER = "0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e";
static const std::string WETH = "0xfff9976782d46cc05630d1f6ebab18b2324d6b14";
static const std::string POOL500 = "0x3289680dd4d6c10bb19b899729cda5eef58aeff1";   // WETH/USDC 0.05% (Factory.getPool)
static const std::string POOL3000 = "0x6ce0896eae6d4bd668fde41bb784548fb8f59b50";  // WETH/USDC 0.3%
static const std::string SWAP_T = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
static const std::string DEPOSIT_T = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
static const std::string WITHDRAW_T = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
static const std::string DEADLINE = "1795000600";  // NOW + 600

static json weth_token() { return {{"symbol", "WETH"}, {"address", WETH}, {"decimals", 18}}; }
static json swap_policy() {
  json p = policy();
  p["tokens"].push_back(weth_token());
  p["perTxCap"][WETH] = "100000000000000000";
  p["dailyCap"][WETH] = "500000000000000000";
  p["perTxCap"][USDC] = "200000000";   // 200 USDC
  p["dailyCap"][USDC] = "400000000";
  return p;
}
// ETH -> USDC, 0.01 ETH, quoted 318 USDC, minOut 1% below -> needs maxSlippageBps >= 100; default policy is 50, so 0.5%
static json swap_intent(json tin = eth_token(), json tout = usdc_token(), const std::string& amount = "10000000000000000", const std::string& quoted = "318000000",
                        const std::string& minOut = "316410000", int fee = 500, const std::string& step = "swap") {
  return {{"action", "swap"}, {"chainId", 11155111}, {"from", ME}, {"token", tin}, {"amount", amount},
          {"swap", {{"step", step}, {"tokenOut", tout}, {"fee", fee}, {"quotedOut", quoted}, {"minOut", minOut}, {"slippageBps", 50}, {"deadline", DEADLINE}}}};
}
static json build(const json& intent) {
  return result("build", {{"intent", intent}, {"nonce", "7"}, {"maxFeePerGas", "3000000000"}, {"maxPriorityFeePerGas", "1000000000"}, {"gas", "300000"}})["tx"];
}
static json empty_diff() {
  return {{"blockNumber", "12089000"}, {"reverted", false}, {"ethTransfers", json::array()}, {"erc20Transfers", json::array()},
          {"approvals", json::array()}, {"codeChanges", json::array()}, {"unknownEvents", json::array()}};
}
// what eth_simulateV1 showed on the fork (scripts spike, 2026-11-24): ETH in via msg.value -> WETH Deposit -> pool Swap
static json eth_in_diff(const std::string& out = "318000000") {
  json d = empty_diff();
  d["ethTransfers"] = json::array({{{"from", ME}, {"to", ROUTER}, {"amount", "10000000000000000"}}, {{"from", ROUTER}, {"to", WETH}, {"amount", "10000000000000000"}}});
  d["erc20Transfers"] = json::array({{{"token", USDC}, {"from", POOL500}, {"to", ME}, {"amount", out}}, {{"token", WETH}, {"from", ROUTER}, {"to", POOL500}, {"amount", "10000000000000000"}}});
  d["unknownEvents"] = json::array({{{"address", WETH}, {"topic0", DEPOSIT_T}}, {{"address", POOL500}, {"topic0", SWAP_T}}});
  return d;
}
// USDC -> ETH, 100 USDC, pool 0.3%: transferFrom user -> pool, WETH pool -> router, Withdrawal, ETH router -> user; allowance read after
static json usdc_in_diff(const std::string& out = "3140000000000000", const std::string& allowanceLeft = "0") {
  json d = empty_diff();
  d["erc20Transfers"] = json::array({{{"token", WETH}, {"from", POOL3000}, {"to", ROUTER}, {"amount", out}}, {{"token", USDC}, {"from", ME}, {"to", POOL3000}, {"amount", "100000000"}}});
  d["ethTransfers"] = json::array({{{"from", WETH}, {"to", ROUTER}, {"amount", out}}, {{"from", ROUTER}, {"to", ME}, {"amount", out}}});
  d["unknownEvents"] = json::array({{{"address", POOL3000}, {"topic0", SWAP_T}}, {{"address", WETH}, {"topic0", WITHDRAW_T}}});
  d["allowancesAfter"] = json::array({{{"token", USDC}, {"owner", ME}, {"spender", ROUTER}, {"amount", allowanceLeft}}});
  return d;
}
static json usdc_eth_intent(const std::string& step = "swap") { return swap_intent(usdc_token(), eth_token(), "100000000", "3150000000000000", "3134250000000000", 3000, step); }
static json req(const json& intent, const json& diff) {
  return {{"intent", intent}, {"policy", swap_policy()}, {"spentToday", json::object()}, {"tx", build(intent)}, {"simDiff", diff}, {"now", NOW}};
}

TEST(swap_constants_equal_chain_json) {
  std::ifstream f(CHAIN_PATH);
  json c = json::parse(f)["uniswapV3"];
  const kernel::SwapChain* s = kernel::swap_chain(11155111);
  CHECK(s != nullptr);
  CHECK_EQ(s->router, kernel::lower(c["SwapRouter02"].get<std::string>()));
  CHECK_EQ(s->factory, kernel::lower(c["Factory"].get<std::string>()));
  CHECK_EQ(s->weth, kernel::lower(c["WETH"].get<std::string>()));
  CHECK_EQ(s->initCodeHash, kernel::lower(c["poolInitCodeHash"].get<std::string>()));
  CHECK(kernel::swap_chain(1) == nullptr);
}

TEST(swap_templates_match_viem_and_pools_match_getPool) {
  std::ifstream f(SWAP_FIXTURE);
  json fx = json::parse(f);
  auto tok = [](const std::string& a) { return a == ZERO ? eth_token() : a == USDC ? usdc_token() : weth_token(); };
  for (const auto& c : fx["cases"]) {
    printf("  calldata %s\n", c["name"].get<std::string>().c_str());
    const bool approve = c.contains("step");
    json i = approve ? swap_intent(usdc_token(), eth_token(), c["amountIn"], "1", "1", 500, "approve")
                     : swap_intent(tok(c["tokenIn"]), tok(c["tokenOut"]), c["amountIn"], c["minOut"], c["minOut"], c["fee"].get<int>());
    json tx = build(i);
    CHECK_EQ(tx["to"].get<std::string>(), c["to"].get<std::string>());
    CHECK_EQ(tx["value"].get<std::string>(), c["value"].get<std::string>());
    CHECK_EQ(tx["data"].get<std::string>(), c["data"].get<std::string>());
  }
  const kernel::SwapChain* s = kernel::swap_chain(11155111);
  for (const auto& p : fx["pools"]) CHECK_EQ(kernel::uniswap_pool(*s, p["a"], p["b"], p["fee"].get<uint64_t>()), p["getPool"].get<std::string>());
  // ETH has no approval template
  json r = call("build", {{"intent", swap_intent(eth_token(), usdc_token(), "1", "1", "1", 500, "approve")}, {"nonce", "1"}, {"maxFeePerGas", "1"}, {"maxPriorityFeePerGas", "1"}, {"gas", "1"}});
  CHECK_EQ(r["error"]["code"].get<std::string>(), std::string("NO_TEMPLATE"));
}

TEST(swap_ALLOW_eth_to_usdc_usdc_to_eth_and_approve_step) {
  json v = verdict(req(swap_intent(), eth_in_diff()));
  EXPECT(v, "ALLOW", "SWAP_OK");
  CHECK(v.contains("approvalId") && v["approvalId"].get<std::string>().size() == 66);
  EXPECT(verdict(req(usdc_eth_intent(), usdc_in_diff())), "ALLOW", "SWAP_OK");
  json ad = empty_diff();
  ad["approvals"] = json::array({{{"token", USDC}, {"owner", ME}, {"spender", ROUTER}, {"amount", "100000000"}, {"kind", "erc20"}}});
  EXPECT(verdict(req(usdc_eth_intent("approve"), ad)), "ALLOW", "SWAP_APPROVE_OK");
  // the approval id binds minOut (and every other term)
  json i2 = swap_intent(); i2["swap"]["minOut"] = "316410001";
  CHECK(verdict(req(i2, eth_in_diff()))["approvalId"] != v["approvalId"]);
}

TEST(swap_rule_wrong_router) {
  json r = req(swap_intent(), eth_in_diff());
  r["tx"]["to"] = MALLORY;
  EXPECT(verdict(r), "DENY", "SWAP_ROUTER");
}

TEST(swap_rule_recipient_not_user) {
  json i = swap_intent();
  json r = req(i, eth_in_diff());
  json evil = i; evil["from"] = MALLORY;          // the same template built for another recipient
  r["tx"]["data"] = build(evil)["data"];
  EXPECT(verdict(r), "DENY", "SWAP_RECIPIENT");
  // ETH out: the inner swap must pay the router (which unwraps to the user); paying anyone else is refused too
  json u = usdc_eth_intent();
  json r2 = req(u, usdc_in_diff());
  json e2 = swap_intent(usdc_token(), usdc_token(), "100000000", "3150000000000000", "3134250000000000", 3000);  // ERC-20 out shape: recipient = from
  e2["swap"]["tokenOut"] = weth_token();
  r2["tx"]["data"] = build(e2)["data"];
  EXPECT(verdict(r2), "DENY", "SWAP_RECIPIENT");
}

TEST(swap_rule_unlimited_or_foreign_approve) {
  json ad = empty_diff();
  json r = req(usdc_eth_intent("approve"), ad);
  r["tx"]["data"] = "0x095ea7b3000000000000000000000000" + ROUTER.substr(2) + std::string(64, 'f');
  EXPECT(verdict(r), "DENY", "BLOCKED_SIGNATURE_TYPE");
  r["tx"]["data"] = "0x095ea7b3000000000000000000000000" + MALLORY.substr(2) + "0000000000000000000000000000000000000000000000000000000005f5e100";
  EXPECT(verdict(r), "DENY", "SWAP_SPENDER");
  r["tx"]["data"] = "0x095ea7b3000000000000000000000000" + ROUTER.substr(2) + "0000000000000000000000000000000000000000000000000000000005f5e101";
  EXPECT(verdict(r), "DENY", "SWAP_APPROVE_AMOUNT");
  // approve step: the simulation must show exactly that one approval
  json r2 = req(usdc_eth_intent("approve"), ad);
  EXPECT(verdict(r2), "DENY", "SIM_DIFF_MISMATCH");
}

TEST(swap_rule_min_out_floor_and_slippage) {
  // floor at the default 50 bps: 318000000 x 0.995 = 316410000
  EXPECT(verdict(req(swap_intent(eth_token(), usdc_token(), "10000000000000000", "318000000", "316409999"), eth_in_diff())), "DENY", "SWAP_MIN_OUT");
  EXPECT(verdict(req(swap_intent(eth_token(), usdc_token(), "10000000000000000", "318000000", "0"), eth_in_diff())), "DENY", "SWAP_MIN_OUT");
  EXPECT(verdict(req(swap_intent(eth_token(), usdc_token(), "10000000000000000", "0", "1"), eth_in_diff())), "DENY", "SWAP_MIN_OUT");
  // the policy may allow more slippage (raising it is an owner-signed widening in the vault)
  json r = req(swap_intent(eth_token(), usdc_token(), "10000000000000000", "318000000", "314820000"), eth_in_diff());
  EXPECT(verdict(r), "DENY", "SWAP_MIN_OUT");
  r["policy"]["maxSlippageBps"] = 100;
  EXPECT(verdict(r), "ALLOW", "SWAP_OK");
  json i = swap_intent(); i["swap"]["slippageBps"] = 51;
  EXPECT(verdict(req(i, eth_in_diff())), "DENY", "SWAP_SLIPPAGE");
}

TEST(swap_rule_token_not_in_policy) {
  json i = swap_intent(eth_token(), {{"symbol", "USDC"}, {"address", FAKE_USDC}, {"decimals", 6}});   // a USDC look-alike contract
  EXPECT(verdict(req(i, eth_in_diff())), "DENY", "TOKEN_NOT_ALLOWLISTED");
  json r = req(usdc_eth_intent(), usdc_in_diff());
  r["policy"]["tokens"] = json::array({eth_token()});   // USDC removed from the list
  EXPECT(verdict(r), "DENY", "TOKEN_NOT_ALLOWLISTED");
  json m = swap_intent(); m["swap"]["tokenOut"]["decimals"] = 18;   // metadata differs from the listed token
  EXPECT(verdict(req(m, eth_in_diff())), "DENY", "TOKEN_NOT_ALLOWLISTED");
  EXPECT(verdict(req(swap_intent(eth_token(), weth_token()), eth_in_diff())), "DENY", "SWAP_SAME_TOKEN");
}

TEST(swap_rule_caps_fee_deadline) {
  EXPECT(verdict(req(swap_intent(eth_token(), usdc_token(), "100000000000000001"), eth_in_diff())), "DENY", "PER_TX_CAP");
  json r = req(swap_intent(), eth_in_diff());
  r["spentToday"][ZERO] = "490000000000000001";
  EXPECT(verdict(r), "DENY", "DAILY_CAP");
  json i = swap_intent(); i["swap"]["fee"] = 2500;
  EXPECT(verdict(req(i, eth_in_diff())), "DENY", "SWAP_FEE_TIER");
  i = swap_intent(); i["swap"]["deadline"] = NOW;
  EXPECT(verdict(req(i, eth_in_diff())), "DENY", "SWAP_DEADLINE");
  i = swap_intent(); i["swap"]["deadline"] = "1795001801";
  EXPECT(verdict(req(i, eth_in_diff())), "DENY", "SWAP_DEADLINE");
  i = swap_intent(); i.erase("swap");
  json bad = req(swap_intent(), eth_in_diff()); bad["intent"] = i;
  EXPECT(verdict(bad), "DENY", "SWAP_MALFORMED");
}

TEST(swap_rule_simulation_must_equal_the_swap) {
  EXPECT(verdict(req(swap_intent(), eth_in_diff("316409999"))), "DENY", "SIM_DIFF_MISMATCH");   // below minOut
  json d = eth_in_diff(); d["erc20Transfers"].push_back({{"token", USDC}, {"from", ME}, {"to", MALLORY}, {"amount", "1"}});
  EXPECT(verdict(req(swap_intent(), d)), "DENY", "SIM_DIFF_MISMATCH");   // takes some of your USDC too
  d = eth_in_diff(); d["erc20Transfers"].push_back({{"token", FAKE_USDC}, {"from", ME}, {"to", MALLORY}, {"amount", "1"}});
  EXPECT(verdict(req(swap_intent(), d)), "DENY", "SIM_DIFF_MISMATCH");   // a token not in the swap
  d = eth_in_diff(); d["ethTransfers"][0]["amount"] = "10000000000000001";
  EXPECT(verdict(req(swap_intent(), d)), "DENY", "SIM_DIFF_MISMATCH");
  d = eth_in_diff(); d["unknownEvents"].push_back({{"address", MALLORY}, {"topic0", SWAP_T}});
  EXPECT(verdict(req(swap_intent(), d)), "DENY", "FORBIDDEN_SIDE_EFFECT");   // a Swap from a contract that is not the derived pool
  d = eth_in_diff(); d["unknownEvents"][1]["address"] = POOL3000;
  EXPECT(verdict(req(swap_intent(), d)), "DENY", "FORBIDDEN_SIDE_EFFECT");   // another fee tier's pool
  d = eth_in_diff(); d["approvals"].push_back({{"token", USDC}, {"owner", ME}, {"spender", MALLORY}, {"amount", "1"}, {"kind", "erc20"}});
  EXPECT(verdict(req(swap_intent(), d)), "DENY", "FORBIDDEN_SIDE_EFFECT");
  d = eth_in_diff(); d["codeChanges"].push_back({{"address", ME}, {"codeHash", "0x01"}});
  EXPECT(verdict(req(swap_intent(), d)), "DENY", "FORBIDDEN_SIDE_EFFECT");
  d = eth_in_diff(); d["nftTransfers"] = json::array({{{"token", MALLORY}, {"from", ME}, {"to", MALLORY}, {"tokenId", "1"}}});
  EXPECT(verdict(req(swap_intent(), d)), "DENY", "FORBIDDEN_SIDE_EFFECT");   // an NFT of yours moves (V-046 diff field)
  d = eth_in_diff(); d["reverted"] = true;
  EXPECT(verdict(req(swap_intent(), d)), "DENY", "SIM_REVERTED");
  json r = req(swap_intent(), eth_in_diff()); r.erase("simDiff");
  EXPECT(verdict(r), "DENY", "NOT_SIMULATED");
  // ERC-20 in: the allowance left after the swap must be reported and be 0
  EXPECT(verdict(req(usdc_eth_intent(), usdc_in_diff("3140000000000000", "1"))), "DENY", "SWAP_ALLOWANCE_LEFT");
  d = usdc_in_diff(); d.erase("allowancesAfter");
  EXPECT(verdict(req(usdc_eth_intent(), d)), "DENY", "SWAP_ALLOWANCE_LEFT");
}

TEST(swap_golden_vectors_are_kernel_templates_and_allowed) {
  std::ifstream f(VECTORS_PATH);
  json doc = json::parse(f);
  int n = 0;
  for (const auto& c : doc["cases"]) {
    const json& in = c["input"];
    if (in["intent"]["action"] != "swap") continue;
    ++n;
    json tx = result("build", {{"intent", in["intent"]}, {"nonce", in["tx"]["nonce"]}, {"maxFeePerGas", in["tx"]["maxFeePerGas"]}, {"maxPriorityFeePerGas", in["tx"]["maxPriorityFeePerGas"]}, {"gas", in["tx"]["gas"]}})["tx"];
    CHECK_EQ(tx.dump(), in["tx"].dump());
    json v = verdict({{"intent", in["intent"]}, {"policy", swap_policy()}, {"spentToday", json::object()}, {"tx", in["tx"]}, {"simDiff", in["simDiff"]}, {"now", NOW}});
    CHECK_EQ(v.value("kind", "?"), std::string("ALLOW"));
    CHECK_EQ(v.value("approvalId", "?"), c["expected"]["approvalId"].get<std::string>());   // check() binds the same id as approvalId()
  }
  CHECK_EQ(n, 2);
}

int main() { return tiny::run(); }
