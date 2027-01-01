#include <algorithm>

#include "kernel/kernel.hpp"

namespace kernel {

namespace {
std::u16string to_u16(std::string_view s) {
  bool valid = true;
  auto cps = utf8_to_cps(s, &valid);
  std::u16string o;
  for (uint32_t c : cps) {
    if (c >= 0x10000) {
      c -= 0x10000;
      o.push_back(static_cast<char16_t>(0xD800 + (c >> 10)));
      o.push_back(static_cast<char16_t>(0xDC00 + (c & 0x3ff)));
    } else {
      o.push_back(static_cast<char16_t>(c));
    }
  }
  return o;
}

void esc(const std::string& s, std::string& out) {
  static const char* hx = "0123456789abcdef";
  out.push_back('"');
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\t': out += "\\t"; break;
      case '\n': out += "\\n"; break;
      case '\f': out += "\\f"; break;
      case '\r': out += "\\r"; break;
      default:
        if (c < 0x20) { out += "\\u00"; out.push_back(hx[c >> 4]); out.push_back(hx[c & 15]); }
        else out.push_back(static_cast<char>(c));
    }
  }
  out.push_back('"');
}

void ser(const json& v, std::string& out, int depth) {
  if (depth > 64) throw KernelError("NON_CANONICAL", "nesting too deep");
  switch (v.type()) {
    case json::value_t::null: out += "null"; break;
    case json::value_t::boolean: out += v.get<bool>() ? "true" : "false"; break;
    case json::value_t::number_unsigned: {
      uint64_t n = v.get<uint64_t>();
      if (n > (1ULL << 53)) throw KernelError("NON_CANONICAL", "integer beyond 2^53 must be a decimal string");
      out += std::to_string(n);
      break;
    }
    case json::value_t::number_integer: {
      int64_t n = v.get<int64_t>();
      if (n > (1LL << 53) || n < -(1LL << 53)) throw KernelError("NON_CANONICAL", "integer beyond 2^53 must be a decimal string");
      out += std::to_string(n);
      break;
    }
    case json::value_t::number_float: throw KernelError("NON_CANONICAL", "floats are not allowed in hashed objects");
    case json::value_t::string: esc(v.get_ref<const std::string&>(), out); break;
    case json::value_t::array: {
      out.push_back('[');
      bool first = true;
      for (const auto& e : v) { if (!first) out.push_back(','); first = false; ser(e, out, depth + 1); }
      out.push_back(']');
      break;
    }
    case json::value_t::object: {
      std::vector<std::pair<std::u16string, const std::string*>> keys;
      for (auto it = v.begin(); it != v.end(); ++it) keys.emplace_back(to_u16(it.key()), &it.key());
      std::sort(keys.begin(), keys.end(), [](const auto& a, const auto& b) { return a.first < b.first; });
      out.push_back('{');
      bool first = true;
      for (const auto& k : keys) {
        if (!first) out.push_back(',');
        first = false;
        esc(*k.second, out);
        out.push_back(':');
        ser(v.at(*k.second), out, depth + 1);
      }
      out.push_back('}');
      break;
    }
    default: throw KernelError("NON_CANONICAL", "unsupported json value");
  }
}
}  // namespace

std::string jcs(const json& v) { std::string o; ser(v, o, 0); return o; }

json strip_labels(const json& v) {
  if (v.is_array()) { json a = json::array(); for (const auto& e : v) a.push_back(strip_labels(e)); return a; }
  if (v.is_object()) {
    json o = json::object();
    for (auto it = v.begin(); it != v.end(); ++it) if (it.key() != "label") o[it.key()] = strip_labels(it.value());
    return o;
  }
  return v;
}

uint64_t parse_u64_dec(const json& v, const char* what) {
  if (v.is_number_unsigned()) return v.get<uint64_t>();
  if (v.is_string()) {
    auto u = U256::from_dec(v.get_ref<const std::string&>());
    if (u) if (auto x = u->to_u64()) return *x;
  }
  bad(std::string(what) + " must be a decimal string fitting in 64 bits");
}

ApprovalParts compute_approval(const json& intent, const Bytes& payload, const json* simDiff, uint64_t expiry) {
  ApprovalParts r;
  r.canonicalIntent = jcs(strip_labels(intent));
  Bytes diffHash(32, 0);
  if (simDiff && !simDiff->is_null()) {
    if (!simDiff->is_object()) bad("simDiff must be an object");
    json d = *simDiff;
    d.erase("blockNumber");
    r.canonicalDiff = jcs(d);
    diffHash = sha256(Bytes(r.canonicalDiff->begin(), r.canonicalDiff->end()));
  }
  Bytes be(8);
  for (int i = 0; i < 8; ++i) be[7 - i] = static_cast<uint8_t>(expiry >> (8 * i));
  Bytes all(r.canonicalIntent.begin(), r.canonicalIntent.end());
  all.insert(all.end(), payload.begin(), payload.end());
  all.insert(all.end(), diffHash.begin(), diffHash.end());
  all.insert(all.end(), be.begin(), be.end());
  r.payloadHex = to_hex(payload);
  r.diffHashHex = to_hex(diffHash);
  r.expiryHex = to_hex(be);
  r.approvalId = to_hex(sha256(all));
  return r;
}

ApprovalParts approval_from_params(const json& p) {
  if (!p.is_object()) bad("params must be an object");
  if (!p.contains("intent") || !p["intent"].is_object()) bad("intent required");
  Bytes payload;
  if (p.contains("tx") && !p["tx"].is_null()) {
    payload = serialize_tx(parse_tx(p["tx"]));
  } else if (p.contains("payloadDigest") && p["payloadDigest"].is_string()) {
    payload = from_hex(p["payloadDigest"].get_ref<const std::string&>());
    if (payload.size() != 32) bad("payloadDigest must be 32 bytes");
  } else {
    bad("tx or payloadDigest required");
  }
  if (!p.contains("expiry")) bad("expiry required");
  const json* sd = p.contains("simDiff") ? &p["simDiff"] : nullptr;
  return compute_approval(p["intent"], payload, sd, parse_u64_dec(p["expiry"], "expiry"));
}

}  // namespace kernel
