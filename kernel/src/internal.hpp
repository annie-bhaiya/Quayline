#pragma once
#include <map>

#include "kernel/kernel.hpp"

namespace kernel {

struct Token { std::string symbol, address; unsigned decimals = 0; };
struct Party { std::string address, prov; std::optional<std::string> label; };
struct ContractRule { std::string address; std::vector<std::string> selectors; };
struct BookEntry { std::string address, label, prov; };
// Allowance over a set of payees (policy.budgets; V-029 one payee, V-042 a category of payees). The orchestrator sends only
// budgets whose window is active and supplies their usage. Soft: an otherwise-ALLOW transfer becomes CONFIRM. Hard: DENY.
struct Budget {
  std::string id, token; std::vector<std::string> addresses; U256 amount; uint64_t periodDays = 0; bool hard = false;
  bool covers(const std::string& to, const std::string& tok) const;
};

struct Policy {
  std::vector<uint64_t> chainIds;
  std::vector<Token> tokens;
  std::map<std::string, U256> perTxCap, dailyCap, newRecipientCap;
  U256 maxFeeWei, maxGas;
  std::vector<ContractRule> contracts;
  std::vector<BookEntry> book;
  std::vector<Budget> budgets;
  unsigned prefix = 3, suffix = 4;
  uint64_t approvalTtl = 120;
  U256 grantMaxPeriod, grantMaxExpiry;
  uint64_t siweMaxValidity = 600;
  const Token* find_token(const std::string& addr) const;
  bool chain_allowed(uint64_t c) const;
  bool contract_allows(const std::string& addr, const std::string& selector) const;
  bool is_known_contract(const std::string& addr) const;
  bool in_book(const std::string& addr) const;
};
Policy parse_policy(const json& j);

struct Intent {
  std::string action;
  uint64_t chainId = 0;
  std::string from;
  bool hasToken = false;
  Token token;
  bool hasTo = false;
  Party to;
  U256 amount;
  bool hasAmount = false;
  std::optional<U256> period, expiry;
  std::string permissionId;
  bool hasSiwe = false;
  std::string siweMessage, siweOrigin;
};
Intent parse_intent(const json& j);
std::map<std::string, U256> parse_spent(const json& j);
std::map<std::string, U256> parse_budget_used(const json& j);
U256 parse_dec(const json& v, const char* what);  // decimal string (or non-negative small int)

// calldata decoding
struct CallDecode {
  std::string name;
  json fields = json::object();
  bool blocked = false;
  bool known = true;
  std::string rule, reason, summary;
};
CallDecode decode_calldata(const std::string& to, const U256& value, const Bytes& data, const Policy* pol);

struct Execution { std::string target; U256 value; Bytes callData; };
struct Redeem { std::vector<Bytes> contexts, modes, execs; };
Redeem decode_redeem(const Bytes& calldata);          // throws KernelError("ABI")
Execution decode_execution(const Bytes& packed);      // ERC-7579 single: address(20) || value(32) || callData
Bytes transfer_calldata(const std::string& to, const U256& amount);

// V-046 NFT transfers (nft.cpp): the safeTransferFrom template, its check, and the count of simDiff.nftTransfers (0 if absent).
Bytes nft_safe_transfer_calldata(const std::string& from, const std::string& to, const U256& tokenId);
json build_nft_transfer(const json& params, const Intent& in);
Verdict check_nft(const json& params, const Intent& in, const Policy& pol, uint64_t now);
int simdiff_nft_count(const json& simDiff);

}  // namespace kernel
