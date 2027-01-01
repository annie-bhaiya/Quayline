#include <algorithm>
#include <set>

#include "internal.hpp"

namespace kernel {

namespace {
[[noreturn]] void abi_err(const char* m) { throw KernelError("ABI", m); }

U256 word(const Bytes& d, uint64_t off) {
  if (off > d.size() || d.size() - off < 32) abi_err("truncated word");
  return U256::from_be(d.data() + off, 32);
}
uint64_t word_u64(const Bytes& d, uint64_t off, uint64_t max) {
  auto v = word(d, off).to_u64();
  if (!v || *v > max) abi_err("offset/length out of range");
  return *v;
}
std::string word_addr(const Bytes& d, uint64_t off) {
  if (off > d.size() || d.size() - off < 32) abi_err("truncated word");
  for (int i = 0; i < 12; ++i) if (d[off + i]) abi_err("dirty address word");
  return to_hex(d.data() + off + 12, 20);
}
Bytes abi_bytes(const Bytes& d, uint64_t off) {
  uint64_t len = word_u64(d, off, d.size());
  if (off + 32 > d.size() || d.size() - off - 32 < len) abi_err("bytes out of range");
  return Bytes(d.begin() + off + 32, d.begin() + off + 32 + len);
}
std::vector<Bytes> abi_bytes_array(const Bytes& d, uint64_t off) {
  uint64_t n = word_u64(d, off, 4096);
  uint64_t base = off + 32;
  std::vector<Bytes> out;
  for (uint64_t i = 0; i < n; ++i) {
    uint64_t rel = word_u64(d, base + 32 * i, d.size());
    out.push_back(abi_bytes(d, base + rel));
  }
  return out;
}

struct Sels {
  std::string transfer = selector_hex("transfer(address,uint256)");
  std::string approve = selector_hex("approve(address,uint256)");
  std::string incAllow = selector_hex("increaseAllowance(address,uint256)");
  std::string setAll = selector_hex("setApprovalForAll(address,bool)");
  std::string redeem = selector_hex("redeemDelegations(bytes[],bytes32[],bytes[])");
  std::string disable = selector_hex("disableDelegation((address,address,bytes32,(address,bytes,bytes)[],uint256,bytes))");
  // V-046: NFT moves. Only 0x42842e0e is the kernel's template; transferFrom (0x23b872dd) is shared with ERC-20 and is only named.
  std::string nftSafe = selector_hex("safeTransferFrom(address,address,uint256)");
  std::string nftSafeData = selector_hex("safeTransferFrom(address,address,uint256,bytes)");
  std::string transferFrom = selector_hex("transferFrom(address,address,uint256)");
  std::set<std::string> permits;
  Sels() {
    for (const char* s : {"permit(address,address,uint256,uint256,uint8,bytes32,bytes32)",
                          "permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32)",
                          "permit(address,address,uint256,uint256,bytes)",
                          "permit(address,((address,uint160,uint48,uint48),address,uint256),bytes)",
                          "permit(address,((address,uint160,uint48,uint48)[],address,uint256),bytes)",
                          "permitTransferFrom(((address,uint256),uint256,uint256),(address,uint256),address,bytes)",
                          "permitWitnessTransferFrom(((address,uint256),uint256,uint256),(address,uint256),address,bytes32,string,bytes)",
                          "permitTransferFrom(((address,uint256)[],uint256,uint256),(address,uint256)[],address,bytes)",
                          "approve(address,address,uint160,uint48)"})
      permits.insert(selector_hex(s));
  }
};
const Sels& sels() { static const Sels s; return s; }

// An empty target means "the calldata was supplied without a destination" (decode of bare calldata).
std::string short_addr(const std::string& a) { return a.empty() ? std::string("(unknown contract)") : eip55(a); }
}  // namespace

Bytes transfer_calldata(const std::string& to, const U256& amount) {
  Bytes d = from_hex(sels().transfer);
  d.insert(d.end(), 12, 0);
  Bytes a = from_hex(to);
  d.insert(d.end(), a.begin(), a.end());
  auto be = amount.to_be();
  d.insert(d.end(), be.begin(), be.end());
  return d;
}

Execution decode_execution(const Bytes& p) {
  if (p.size() < 52) abi_err("execution shorter than 52 bytes");
  Execution e;
  e.target = to_hex(p.data(), 20);
  e.value = U256::from_be(p.data() + 20, 32);
  e.callData.assign(p.begin() + 52, p.end());
  return e;
}

Redeem decode_redeem(const Bytes& cd) {
  if (cd.size() < 4 || to_hex(cd.data(), 4) != sels().redeem) abi_err("not redeemDelegations");
  Bytes a(cd.begin() + 4, cd.end());
  Redeem r;
  r.contexts = abi_bytes_array(a, word_u64(a, 0, a.size()));
  uint64_t moff = word_u64(a, 32, a.size());
  uint64_t n = word_u64(a, moff, 4096);
  for (uint64_t i = 0; i < n; ++i) {
    if (moff + 32 + 32 * (i + 1) > a.size()) abi_err("modes truncated");
    r.modes.emplace_back(a.begin() + moff + 32 + 32 * i, a.begin() + moff + 64 + 32 * i);
  }
  r.execs = abi_bytes_array(a, word_u64(a, 64, a.size()));
  return r;
}

CallDecode decode_calldata(const std::string& to, const U256& value, const Bytes& data, const Policy* pol) {
  CallDecode c;
  const Sels& S = sels();
  const bool noTarget = to.empty();
  if (noTarget) { c.fields["to"] = nullptr; c.fields["targetKnown"] = false; } else c.fields["to"] = to;
  c.fields["value"] = value.to_dec();
  auto block = [&](const std::string& rule, const std::string& why) { c.blocked = true; c.rule = rule; c.reason = why; };
  if (data.empty()) {
    c.name = "eth_transfer";
    c.fields["function"] = "none";
    c.summary = "Send " + value.to_dec() + " wei of ETH to " + short_addr(to);
    return c;
  }
  if (data.size() < 4) {
    c.known = false; c.name = "unknown";
    block("BLOCKED_SIGNATURE_TYPE", "calldata shorter than a selector");
    c.summary = "Malformed calldata";
    return c;
  }
  std::string sel = to_hex(data.data(), 4);
  c.fields["selector"] = sel;
  Bytes a(data.begin() + 4, data.end());
  try {
    if (sel == S.transfer) {
      if (a.size() != 64) abi_err("transfer calldata must be 68 bytes");
      std::string rcpt = word_addr(a, 0);
      U256 amt = word(a, 32);
      c.name = "transfer";
      c.fields["function"] = "transfer(address,uint256)";
      c.fields["token"] = to; c.fields["recipient"] = rcpt; c.fields["amount"] = amt.to_dec();
      c.fields["recipientChecksummed"] = eip55(rcpt);
      c.summary = "ERC-20 transfer of " + amt.to_dec() + " base units of token " + short_addr(to) + " to " + short_addr(rcpt);
    } else if (sel == S.approve || sel == S.incAllow) {
      if (a.size() != 64) abi_err("approve calldata must be 68 bytes");
      std::string sp = word_addr(a, 0);
      U256 amt = word(a, 32);
      c.name = sel == S.approve ? "approve" : "increaseAllowance";
      c.fields["function"] = c.name;
      c.fields["token"] = to; c.fields["spender"] = sp; c.fields["amount"] = amt.to_dec();
      bool unlimited = amt >= U256::pow2(255);
      bool unknownSpender = !(pol && pol->is_known_contract(sp));
      c.summary = "ERC-20 " + c.name + " of " + (unlimited ? std::string("an UNLIMITED amount") : amt.to_dec() + " base units") +
                  " on token " + short_addr(to) + " to spender " + short_addr(sp);
      if (unlimited) block("BLOCKED_SIGNATURE_TYPE", "unlimited token approval");
      else if (unknownSpender) block("BLOCKED_SIGNATURE_TYPE", "approval to an unknown spender");
      // V-046: approve(address,uint256) has the same selector on an ERC-721 collection, where it hands that NFT to the spender.
      // Only an allowlisted ERC-20 token can be the target of an allowed approve.
      else if (noTarget || !pol->find_token(to)) block("BLOCKED_SIGNATURE_TYPE", "approve on a contract that is not an allowlisted ERC-20 token (on an NFT collection it hands the NFT to the spender)");
    } else if (sel == S.setAll) {
      if (a.size() != 64) abi_err("setApprovalForAll calldata must be 68 bytes");
      std::string op = word_addr(a, 0);
      U256 ok = word(a, 32);
      c.name = "setApprovalForAll";
      c.fields["function"] = "setApprovalForAll(address,bool)";
      c.fields["token"] = to; c.fields["operator"] = op; c.fields["approved"] = !ok.is_zero();
      c.summary = std::string("Grant full control of ALL tokens in collection ") + short_addr(to) + " to operator " + short_addr(op);
      block("BLOCKED_SIGNATURE_TYPE", "setApprovalForAll is never allowed");
    } else if (sel == S.nftSafe || sel == S.nftSafeData || sel == S.transferFrom) {  // V-046
      if (sel == S.nftSafeData ? a.size() < 128 : a.size() != 96) abi_err("transferFrom-style calldata has the wrong length");
      std::string from = word_addr(a, 0), rcpt = word_addr(a, 32);
      U256 id = word(a, 64);
      c.fields["token"] = to; c.fields["from"] = from; c.fields["recipient"] = rcpt;
      if (sel == S.transferFrom) {
        c.name = "transferFrom";
        c.fields["function"] = "transferFrom(address,address,uint256)";
        c.fields["amountOrTokenId"] = id.to_dec();
        c.summary = "transferFrom on " + short_addr(to) + ": moves " + id.to_dec() + " (an ERC-20 amount or an ERC-721 token id; the selector is the same) from " +
                    short_addr(from) + " to " + short_addr(rcpt);
      } else {
        c.name = sel == S.nftSafe ? "nft_safeTransferFrom" : "nft_safeTransferFrom_data";
        c.fields["function"] = sel == S.nftSafe ? "safeTransferFrom(address,address,uint256)" : "safeTransferFrom(address,address,uint256,bytes)";
        c.fields["tokenId"] = id.to_dec();
        c.summary = "NFT transfer of token #" + id.to_dec() + " of collection " + short_addr(to) + " from " + short_addr(from) + " to " + short_addr(rcpt) +
                    (sel == S.nftSafe ? "" : " (with extra data passed to the recipient)");
      }
    } else if (S.permits.count(sel)) {
      c.name = "permit";
      c.fields["function"] = "permit";
      c.summary = "Gasless token permit (off-chain approval) on " + short_addr(to);
      block("BLOCKED_SIGNATURE_TYPE", "Permit/Permit2 calls are never allowed");
    } else if (sel == S.redeem) {
      Redeem r = decode_redeem(data);
      c.name = "redeemDelegations";
      c.fields["function"] = "redeemDelegations(bytes[],bytes32[],bytes[])";
      c.fields["delegationCount"] = r.contexts.size();
      json execs = json::array();
      std::string inner;
      for (size_t i = 0; i < r.execs.size(); ++i) {
        json e;
        e["mode"] = i < r.modes.size() ? to_hex(r.modes[i]) : "";
        try {
          Execution ex = decode_execution(r.execs[i]);
          e["target"] = ex.target; e["value"] = ex.value.to_dec(); e["callData"] = to_hex(ex.callData);
          if (!ex.callData.empty()) {
            CallDecode in = decode_calldata(ex.target, ex.value, ex.callData, pol);
            e["decoded"] = in.fields; e["decodedName"] = in.name;
            if (in.blocked) block(in.rule, "inner execution: " + in.reason);
            inner += (inner.empty() ? "" : "; ") + in.summary;
          } else {
            inner += (inner.empty() ? "" : "; ") + std::string("send ") + ex.value.to_dec() + " wei to " + short_addr(ex.target);
          }
        } catch (const KernelError&) {  // batch-mode (ABI-encoded) executions are not decoded by the single-mode parser
          e["undecodable"] = true;
          block("BLOCKED_SIGNATURE_TYPE", "undecodable execution in redeemDelegations");
        }
        execs.push_back(e);
      }
      c.fields["executions"] = execs;
      c.summary = "Redeem " + std::to_string(r.contexts.size()) + " delegation(s) on the DelegationManager: " + inner;
    } else if (sel == S.disable) {
      c.name = "disableDelegation";
      c.fields["function"] = "disableDelegation(Delegation)";
      if (a.size() >= 64) {
        uint64_t so = word_u64(a, 0, a.size());
        c.fields["delegate"] = word_addr(a, so);
        c.fields["delegator"] = word_addr(a, so + 32);
      }
      c.summary = "Revoke (disable) a previously granted delegation";
    } else {
      c.known = false;
      c.name = "unknown";
      c.summary = "Unrecognised contract call " + sel + " on " + short_addr(to) + " (" + std::to_string(data.size()) + " bytes)";
    }
  } catch (const KernelError& e) {
    c.name = "malformed";
    c.summary = "Malformed calldata for selector " + sel;
    block("BLOCKED_SIGNATURE_TYPE", std::string("malformed calldata: ") + e.what());
  }
  if (!c.blocked && pol && !noTarget && !pol->contract_allows(to, sel)) block("BLOCKED_SIGNATURE_TYPE", "selector not allowed for this contract by policy");
  if (noTarget && c.fields.contains("token")) c.fields["token"] = nullptr;
  if (noTarget) c.summary += " [Target contract unknown: the calldata was given without a destination address, so which contract it would run on, and whether that contract is allowed, cannot be checked.]";
  return c;
}

// ------------------------------------------------------------------ decode method
namespace {
json out_of(const CallDecode& c) {
  json r;
  r["summary"] = c.summary;
  r["fields"] = c.fields;
  r["fields"]["function"] = c.name;
  r["blocked"] = c.blocked;
  if (c.blocked) { r["rule"] = c.rule; r["reason"] = c.reason; }
  return r;
}
json blocked_out(const std::string& summary, json fields, const std::string& rule, const std::string& reason) {
  return json{{"summary", summary}, {"fields", fields}, {"blocked", true}, {"rule", rule}, {"reason", reason}};
}
bool looks_permit(const json& td) {
  auto lc = [](std::string s) { return lower(s); };
  std::string pt = td.contains("primaryType") && td["primaryType"].is_string() ? lc(td["primaryType"].get<std::string>()) : "";
  if (pt.find("permit") != std::string::npos) return true;
  if (td.contains("types") && td["types"].is_object())
    for (auto it = td["types"].begin(); it != td["types"].end(); ++it) if (lc(it.key()).find("permit") != std::string::npos) return true;
  if (td.contains("domain") && td["domain"].is_object()) {
    const json& d = td["domain"];
    if (d.contains("name") && d["name"].is_string() && lc(d["name"].get<std::string>()).find("permit2") != std::string::npos) return true;
    if (d.contains("verifyingContract") && d["verifyingContract"].is_string() &&
        lc(d["verifyingContract"].get<std::string>()) == "0x000000000022d473030f116ddee9f6b43ac78ba3") return true;
  }
  return false;
}
// 2612 / DAI shape detection when primaryType was renamed (owner|holder, spender, nonce, deadline|expiry)
bool permit_shape(const json& td) {
  if (!td.contains("types") || !td["types"].is_object() || !td.contains("primaryType") || !td["primaryType"].is_string()) return false;
  const json& ty = td["types"];
  std::string pt = td["primaryType"].get<std::string>();
  if (!ty.contains(pt) || !ty[pt].is_array()) return false;
  std::set<std::string> names;
  for (const auto& m : ty[pt]) if (m.is_object() && m.contains("name") && m["name"].is_string()) names.insert(m["name"].get<std::string>());
  bool owner = names.count("owner") || names.count("holder");
  return owner && names.count("spender") && names.count("nonce") && (names.count("deadline") || names.count("expiry"));
}

json decode_eip712(const json& payload) {
  json td = payload;
  if (td.is_string()) {
    td = json::parse(td.get<std::string>(), nullptr, false);
    if (td.is_discarded()) bad("eip712 payload is not valid JSON");
  }
  if (!td.is_object()) bad("eip712 payload must be an object");
  json fields = json::object();
  std::string pt = td.contains("primaryType") && td["primaryType"].is_string() ? td["primaryType"].get<std::string>() : "";
  fields["primaryType"] = pt;
  if (td.contains("domain") && td["domain"].is_object()) fields["domain"] = td["domain"];
  if (td.contains("message")) fields["message"] = td["message"];
  bool permit = looks_permit(td) || permit_shape(td);
  std::string summary = "Typed-data signature (EIP-712) of type " + (pt.empty() ? std::string("?") : pt);
  try {
    TypedHash h = eip712_hash(td);
    fields["digest"] = to_hex(h.digest);
    fields["domainSeparator"] = to_hex(h.domainSeparator);
    fields["structHash"] = to_hex(h.structHash);
  } catch (const KernelError& e) {
    if (permit) return blocked_out("Token permit signature (gasless approval)", fields, "BLOCKED_SIGNATURE_TYPE", "Permit/Permit2 signatures are never allowed");
    return blocked_out(summary, fields, "MALFORMED_TYPED_DATA", std::string("typed data cannot be encoded: ") + e.what());
  }
  if (permit) {
    std::string who;
    if (td.contains("message") && td["message"].is_object() && td["message"].contains("spender") && td["message"]["spender"].is_string())
      who = " to spender " + td["message"]["spender"].get<std::string>();
    return blocked_out("Token permit signature (gasless approval)" + who, fields, "BLOCKED_SIGNATURE_TYPE",
                       "Permit/Permit2 signatures are never allowed");
  }
  if (pt == "Delegation") summary = "MetaMask delegation (ERC-7710/7715) signature";
  return json{{"summary", summary}, {"fields", fields}, {"blocked", false}};
}

json decode_siwe_payload(const json& payload) {
  std::string msg;
  if (payload.is_string()) msg = payload.get<std::string>();
  else if (payload.is_object() && payload.contains("message") && payload["message"].is_string()) msg = payload["message"].get<std::string>();
  else bad("siwe payload must be a string or {message}");
  try {
    Siwe s = parse_siwe(msg);
    json f = {{"domain", s.domain}, {"address", s.address}, {"uri", s.uri}, {"nonce", s.nonce}, {"chainId", *s.chainId},
              {"issuedAt", s.issuedAt}, {"digest", to_hex(eip191_hash(msg))}};
    if (!s.statement.empty()) f["statement"] = s.statement;
    if (!s.expirationTime.empty()) f["expirationTime"] = s.expirationTime;
    return json{{"summary", "Sign in to " + s.domain + " as " + eip55(s.address) + " (chain " + std::to_string(*s.chainId) + ")"},
                {"fields", f}, {"blocked", false}};
  } catch (const KernelError& e) {
    return blocked_out("Malformed sign-in message", json::object(), "SIWE_MALFORMED", e.what());
  }
}

Bytes message_bytes(const json& payload) {
  if (!payload.is_string()) bad("payload must be a string");
  const std::string& s = payload.get_ref<const std::string&>();
  if (is_hex_string(s)) return from_hex(s);
  return Bytes(s.begin(), s.end());
}

json decode_tx_payload(const json& payload, const json& params) {
  Policy pol;
  const Policy* pp = nullptr;
  if (params.contains("policy") && params["policy"].is_object()) { pol = parse_policy(params["policy"]); pp = &pol; }
  std::string to;
  U256 value;
  Bytes data;
  if (payload.is_string()) {
    Tx t = deserialize_tx(from_hex(payload.get_ref<const std::string&>()));
    to = t.to; value = t.value; data = t.data;
  } else if (payload.is_object()) {
    const bool hasTo = payload.contains("to") && !payload["to"].is_null();
    if (hasTo) {
      if (!payload["to"].is_string() || !is_address(payload["to"].get_ref<const std::string&>())) bad("tx.to");
      to = payload["to"].get<std::string>();
    } else if (!payload.contains("data") || !payload["data"].is_string() || payload["data"].get_ref<const std::string&>().size() <= 2) {
      bad("tx.to");  // a missing destination is only acceptable when there is calldata to explain
    }  // else: bare calldata, `to` stays empty = unknown target
    value = payload.contains("value") ? parse_dec(payload["value"], "tx.value") : U256();
    data = payload.contains("data") ? from_hex(payload["data"].get_ref<const std::string&>()) : Bytes();
  } else bad("tx payload must be an object or serialized hex");
  CallDecode c = decode_calldata(to, value, data, pp);
  json r = out_of(c);
  if (payload.is_object()) {
    if (payload.contains("chainId")) r["fields"]["chainId"] = payload["chainId"];
    if (payload.contains("gas")) r["fields"]["gas"] = payload["gas"];
    if (payload.contains("maxFeePerGas")) r["fields"]["maxFeePerGas"] = payload["maxFeePerGas"];
  }
  return r;
}
}  // namespace

json method_decode(const json& p) {
  if (!p.is_object()) bad("params must be an object");
  if (!p.contains("kind") || !p["kind"].is_string()) bad("kind required");
  if (!p.contains("payload")) bad("payload required");
  const std::string kind = p["kind"].get<std::string>();
  const json& pl = p["payload"];
  if (kind == "tx") return decode_tx_payload(pl, p);
  if (kind == "eip712") return decode_eip712(pl);
  if (kind == "siwe") return decode_siwe_payload(pl);
  if (kind == "eth_sign") {
    json f = json::object();
    if (pl.is_string()) f["data"] = pl;
    return blocked_out("Raw eth_sign request: signs an opaque 32-byte hash that could be any transaction", f, "BLOCKED_SIGNATURE_TYPE",
                       "eth_sign is never allowed");
  }
  if (kind == "personal_sign") {
    Bytes m = message_bytes(pl);
    json f = {{"digest", to_hex(eip191_hash(std::string_view(reinterpret_cast<const char*>(m.data()), m.size())))}, {"length", m.size()}};
    bool printable = !m.empty();
    bool valid = true;
    std::string text(m.begin(), m.end());
    auto cps = utf8_to_cps(text, &valid);
    for (uint32_t c : cps) if ((c < 0x20 && c != '\n' && c != '\t' && c != '\r') || c == 0x7f) printable = false;
    if (!valid || !printable) {
      f["messageHex"] = to_hex(m);
      return blocked_out("personal_sign of opaque binary data (cannot be shown to you in readable form)", f, "BLOCKED_SIGNATURE_TYPE",
                         "personal_sign of non-text data is blind signing");
    }
    f["message"] = text;
    return json{{"summary", "Sign the text message: " + text.substr(0, 200)}, {"fields", f}, {"blocked", false}};
  }
  if (kind == "eip7702") {
    json f = pl.is_object() ? pl : json::object();
    return blocked_out("EIP-7702 authorisation: would turn your account into a smart contract controlled by another address", f,
                       "BLOCKED_SIGNATURE_TYPE", "EIP-7702 authorisations are never allowed");
  }
  bad("unknown decode kind");
}

}  // namespace kernel
