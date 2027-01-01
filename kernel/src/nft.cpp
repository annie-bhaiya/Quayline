// V-046: NFT transfers (ERC-721). One fixed template, safeTransferFrom(address from,address to,uint256 tokenId) (0x42842e0e),
// value 0, sent to the collection contract, from the user's own account. The kernel cannot value an NFT, so there is no cap to
// compare with: an NFT transfer is NEVER ALLOWed. The best it gets is CONFIRM, and the approval window makes the user type the
// token id (plus address characters for a new, untrusted or look-alike recipient). Recipient rules are the transfer rules
// (provenance, homoglyph label, look-alike of a saved contact, new / untrusted / ENS-unsaved), without the amount cap.
#include "internal.hpp"

namespace kernel {

namespace {

const std::string kZeroAddr = "0x0000000000000000000000000000000000000000";

Verdict NV(const char* kind, const std::string& reason, const char* rule) {
  Verdict v;
  v.kind = kind; v.reason = reason; v.rule = rule;
  return v;
}

struct Nft { std::string collection; U256 tokenId; std::string tokenIdDec; };

// intent.nft = { collection, tokenId, standard: "erc721", label? }. Malformed = BAD_REQUEST (as for any other intent field).
Nft parse_nft(const json& intent) {
  if (!intent.contains("nft") || !intent["nft"].is_object()) bad("intent.nft required for nft_transfer");
  const json& n = intent["nft"];
  if (!n.contains("collection") || !n["collection"].is_string() || !is_address(n["collection"].get_ref<const std::string&>()))
    bad("intent.nft.collection must be a lowercase 0x address");
  if (!n.contains("standard") || n["standard"] != "erc721") bad("intent.nft.standard must be \"erc721\"");
  if (!n.contains("tokenId")) bad("intent.nft.tokenId required");
  Nft r;
  r.collection = n["collection"].get<std::string>();
  r.tokenId = parse_dec(n["tokenId"], "intent.nft.tokenId");
  if (!n["tokenId"].is_string()) bad("intent.nft.tokenId must be a decimal string");
  r.tokenIdDec = r.tokenId.to_dec();
  return r;
}

void put_word_addr(Bytes& d, const std::string& a) {
  d.insert(d.end(), 12, 0);
  Bytes b = from_hex(a);
  d.insert(d.end(), b.begin(), b.end());
}

const std::string& safe_sel() { static const std::string s = selector_hex("safeTransferFrom(address,address,uint256)"); return s; }

uint64_t nft_expiry(uint64_t now, const Policy& pol) {
  if (pol.approvalTtl > UINT64_MAX - now) bad("approval expiry overflows");
  return now + pol.approvalTtl;
}

const json& arr_or_bad(const json& d, const char* k) {
  if (!d.contains(k) || !d[k].is_array()) bad(std::string("simDiff.") + k + " must be an array");
  return d[k];
}
std::string s_addr(const json& o, const char* k) {
  if (!o.is_object() || !o.contains(k) || !o[k].is_string() || !is_address(o[k].get_ref<const std::string&>()))
    bad(std::string("simDiff entry ") + k + " must be a lowercase address");
  return o[k].get<std::string>();
}

}  // namespace

Bytes nft_safe_transfer_calldata(const std::string& from, const std::string& to, const U256& tokenId) {
  Bytes d = from_hex(safe_sel());
  put_word_addr(d, from);
  put_word_addr(d, to);
  auto be = tokenId.to_be();
  d.insert(d.end(), be.begin(), be.end());
  return d;
}

json build_nft_transfer(const json& p, const Intent& in) {
  if (!in.hasTo || in.to.prov == "NO_MATCH") throw KernelError("ADDRESS_NOT_PROVENANCED", "model introduced an address");
  if (in.hasToken || in.hasAmount) bad("an NFT transfer carries no token and no amount");
  Nft n = parse_nft(p["intent"]);
  Tx t;
  t.chainId = in.chainId;
  t.nonce = parse_dec(p.value("nonce", json()), "nonce");
  if (t.nonce > U256::from_u64((1ULL << 53) - 1)) bad("nonce exceeds 2^53-1");
  t.maxFeePerGas = parse_dec(p.value("maxFeePerGas", json()), "maxFeePerGas");
  t.maxPriorityFeePerGas = parse_dec(p.value("maxPriorityFeePerGas", json()), "maxPriorityFeePerGas");
  t.gas = parse_dec(p.value("gas", json()), "gas");
  t.to = n.collection;
  t.data = nft_safe_transfer_calldata(in.from, in.to.address, n.tokenId);
  return json{{"tx", tx_to_json(t)}};
}

int simdiff_nft_count(const json& d) {
  if (!d.contains("nftTransfers")) return 0;
  if (!d["nftTransfers"].is_array()) bad("simDiff.nftTransfers must be an array");
  return static_cast<int>(d["nftTransfers"].size());
}

Verdict check_nft(const json& p, const Intent& in, const Policy& pol, uint64_t now) {
  if (in.action == "nft_import") return NV("ALLOW", "adds an NFT to the wallet's display; nothing is signed", "NOTHING_SIGNED");
  if (!pol.chain_allowed(in.chainId)) return NV("DENY", "chain not allowed by policy", "CHAIN_NOT_ALLOWED");
  Nft n = parse_nft(p["intent"]);
  if (!in.hasTo || in.to.prov == "NO_MATCH") return NV("DENY", "model introduced an address", "ADDRESS_NOT_PROVENANCED");
  if (in.hasToken || in.hasAmount) return NV("DENY", "an NFT transfer carries no token and no amount", "TEMPLATE_MISMATCH");
  if (in.to.address == kZeroAddr || in.to.address == n.collection || in.to.address == in.from)
    return NV("DENY", "the recipient is the zero address, the collection contract itself or your own account", "NFT_RECIPIENT_INVALID");

  // template: safeTransferFrom(from, to, tokenId) on the collection, no value
  if (!p.contains("tx") || p["tx"].is_null()) return NV("DENY", "no transaction supplied to compare with the template", "TEMPLATE_MISMATCH");
  Tx tx = parse_tx(p["tx"]);
  if (tx.to != n.collection || !tx.value.is_zero() || tx.data != nft_safe_transfer_calldata(in.from, in.to.address, n.tokenId)) {
    CallDecode cd = decode_calldata(tx.to, tx.value, tx.data, &pol);
    if (cd.blocked && cd.known && (cd.name == "approve" || cd.name == "increaseAllowance" || cd.name == "setApprovalForAll" || cd.name == "permit"))
      return NV("DENY", cd.reason, "BLOCKED_SIGNATURE_TYPE");
    return NV("DENY", "transaction differs from the fixed NFT transfer template (safeTransferFrom on the collection, no value)", "TEMPLATE_MISMATCH");
  }
  if (mul_sat(tx.gas, tx.maxFeePerGas) > pol.maxFeeWei || tx.gas > pol.maxGas || tx.maxPriorityFeePerGas > tx.maxFeePerGas)
    return NV("DENY", "gas or fee outside policy limits", "FEE_SANITY");
  if (tx.chainId != in.chainId) return NV("DENY", "transaction chain differs from intent chain", "CHAIN_MISMATCH");

  // simulation: exactly this NFT moves from you to the recipient, and it is theirs afterwards; nothing else moves
  if (!p.contains("simDiff") || p["simDiff"].is_null()) return NV("DENY", "no simulation supplied", "NOT_SIMULATED");
  const json& d = p["simDiff"];
  if (!d.is_object()) bad("simDiff must be an object");
  if (!d.contains("reverted") || !d["reverted"].is_boolean()) bad("simDiff.reverted must be boolean");
  if (d["reverted"].get<bool>()) return NV("DENY", "simulation reverted", "SIM_REVERTED");
  const json& eth = arr_or_bad(d, "ethTransfers");
  const json& erc = arr_or_bad(d, "erc20Transfers");
  const json& apr = arr_or_bad(d, "approvals");
  const json& code = arr_or_bad(d, "codeChanges");
  const json& unk = arr_or_bad(d, "unknownEvents");
  if (simdiff_nft_count(d) != 1 || !eth.empty() || !erc.empty())
    return NV("DENY", "simulated effects differ from the stated NFT transfer (expected exactly one ERC-721 transfer and no token or ETH movement)", "SIM_DIFF_MISMATCH");
  const json& m = d["nftTransfers"][0];
  if (!m.is_object() || !m.contains("tokenId")) bad("simDiff.nftTransfers entry needs tokenId");
  if (s_addr(m, "token") != n.collection || s_addr(m, "from") != in.from || s_addr(m, "to") != in.to.address ||
      parse_dec(m["tokenId"], "simDiff tokenId") != n.tokenId)
    return NV("DENY", "simulated NFT transfer differs from the stated one (collection, token id, sender or recipient)", "SIM_DIFF_MISMATCH");
  if (!m.contains("ownerAfter") || s_addr(m, "ownerAfter") != in.to.address)
    return NV("DENY", "after the simulated transfer the recipient does not own the NFT (ownerOf)", "SIM_DIFF_MISMATCH");
  if (!code.empty() || !unk.empty()) return NV("DENY", "simulation shows code changes or unknown events", "FORBIDDEN_SIDE_EFFECT");
  // OpenZeppelin ERC-721 before v5 clears the token's approval on every transfer: Approval(owner, 0x0, tokenId). That one is allowed;
  // any other approval (ERC-20, ERC-721 to someone, ApprovalForAll) is a forbidden side effect.
  for (const auto& a : apr) {
    bool clear = a.is_object() && a.value("kind", "") == "erc721" && s_addr(a, "token") == n.collection && s_addr(a, "owner") == in.from &&
                 s_addr(a, "spender") == kZeroAddr && a.contains("amount") && parse_dec(a["amount"], "simDiff approval amount") == n.tokenId;
    if (!clear) return NV("DENY", "simulation shows an approval besides clearing this token's own approval", "FORBIDDEN_SIDE_EFFECT");
  }

  // recipient review (transfer steps 12-15 without the amount cap) and the never-ALLOW rule
  uint64_t expiry = nft_expiry(now, pol);
  auto approve = [&](const char* kind, const std::string& reason, const char* rule) {
    Verdict v = NV(kind, reason, rule);
    ApprovalParts a = compute_approval(p["intent"], serialize_tx(tx), &d, expiry);
    v.approvalId = a.approvalId;
    v.expiry = std::to_string(expiry);
    return v;
  };
  if (in.to.label) {
    if (auto why = homoglyph_reason(*in.to.label)) return approve("CONFIRM", *why, "HOMOGLYPH");
  }
  for (const auto& b : pol.book) {
    if (is_lookalike(in.to.address, b.address, pol.prefix, pol.suffix))
      return approve("CONFIRM", "recipient address resembles saved contact " + (b.label.empty() ? b.address : b.label) + " but differs", "LOOKALIKE");
  }
  bool fresh = in.to.prov == "UNTRUSTED" || !pol.in_book(in.to.address);
  if (fresh) {
    if (in.to.prov == "ENS_VERIFIED") return approve("CONFIRM", "ENS name resolved but the address is not saved in your contacts", "ENS_UNSAVED");
    return approve("CONFIRM", "new or untrusted recipient", "NEW_OR_UNTRUSTED_RECIPIENT");
  }
  return approve("CONFIRM", "an NFT has no value the kernel can cap, so every NFT transfer is confirmed by typing its token id", "NFT_TRANSFER_CONFIRM");
}

}  // namespace kernel
