#include <cctype>
#include <algorithm>
#include <map>
#include <set>

#include "kernel/kernel.hpp"

namespace kernel {

Bytes eip191_hash(std::string_view m) {
  std::string pre = "\x19" "Ethereum Signed Message:\n" + std::to_string(m.size());
  Bytes b(pre.begin(), pre.end());
  b.insert(b.end(), m.begin(), m.end());
  return keccak256(b);
}

// ---------------------------------------------------------------- EIP-712
namespace {
struct Member { std::string name, type; };
using Types = std::map<std::string, std::vector<Member>>;

[[noreturn]] void enc_err(const std::string& m) { throw KernelError("EIP712", m); }

bool ident_ok(const std::string& s) {
  if (s.empty() || s.size() > 64) return false;
  for (size_t i = 0; i < s.size(); ++i) {
    char c = s[i];
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '$' || (i > 0 && c >= '0' && c <= '9');
    if (!ok) return false;
  }
  return true;
}

Types parse_types(const json& t) {
  if (!t.is_object()) enc_err("types must be an object");
  Types out;
  for (auto it = t.begin(); it != t.end(); ++it) {
    if (!ident_ok(it.key()) || !it.value().is_array()) enc_err("bad type name");
    std::vector<Member> ms;
    for (const auto& m : it.value()) {
      if (!m.is_object() || !m.contains("name") || !m.contains("type") || !m["name"].is_string() || !m["type"].is_string())
        enc_err("bad member");
      ms.push_back({m["name"].get<std::string>(), m["type"].get<std::string>()});
      if (!ident_ok(ms.back().name)) enc_err("bad member name");
    }
    out[it.key()] = ms;
  }
  return out;
}

std::string base_type(const std::string& t) {
  size_t p = t.find('[');
  return p == std::string::npos ? t : t.substr(0, p);
}

void deps(const Types& ty, const std::string& name, std::set<std::string>& seen) {
  if (seen.count(name) || !ty.count(name)) return;
  seen.insert(name);
  for (const auto& m : ty.at(name)) deps(ty, base_type(m.type), seen);
}

std::string encode_type(const Types& ty, const std::string& primary) {
  if (!ty.count(primary)) enc_err("unknown primary type");
  std::set<std::string> d;
  deps(ty, primary, d);
  d.erase(primary);
  std::string out;
  auto one = [&](const std::string& n) {
    out += n + "(";
    bool first = true;
    for (const auto& m : ty.at(n)) { if (!first) out += ","; first = false; out += m.type + " " + m.name; }
    out += ")";
  };
  one(primary);
  for (const auto& n : d) one(n);
  return out;
}

U256 parse_int_value(const json& v, bool isSigned, unsigned bits) {
  U256 r;
  bool neg = false;
  if (v.is_number_unsigned()) r = U256::from_u64(v.get<uint64_t>());
  else if (v.is_number_integer()) {
    int64_t x = v.get<int64_t>();
    if (x < 0) { neg = true; r = U256::from_u64(static_cast<uint64_t>(-(x + 1)) + 1); } else r = U256::from_u64(x);
  } else if (v.is_boolean()) r = U256::from_u64(v.get<bool>());
  else if (v.is_string()) {
    std::string s = v.get<std::string>();
    if (s.rfind("0x", 0) == 0) {
      if (s.size() < 3 || s.size() > 66) enc_err("bad hex int");
      std::string h = s.size() % 2 ? "0x0" + s.substr(2) : s;
      Bytes b = from_hex(h);
      r = U256::from_be(b.data(), b.size());
    } else {
      if (!s.empty() && s[0] == '-') { neg = true; s = s.substr(1); }
      // typed-data libraries tolerate leading zeros in decimal strings; strip them
      size_t z = 0;
      while (z + 1 < s.size() && s[z] == '0') ++z;
      auto u = U256::from_dec(s.substr(z));
      if (!u) enc_err("bad integer");
      r = *u;
    }
  } else enc_err("bad integer value");
  if (!isSigned) {
    if (neg) enc_err("negative uint");
    if (bits < 256 && r >= U256::pow2(bits)) enc_err("uint out of range");
    return r;
  }
  if (neg) {
    if (r > U256::pow2(bits - 1)) enc_err("int out of range");
    return r.negate();
  }
  if (r >= U256::pow2(bits - 1)) enc_err("int out of range");
  return r;
}

Bytes hash_struct(const Types& ty, const std::string& name, const json& val, int depth);

Bytes enc_value(const Types& ty, const std::string& type, const json& v, int depth) {
  if (depth > 12) enc_err("too deep");
  if (!type.empty() && type.back() == ']') {
    size_t p = type.rfind('[');
    if (p == std::string::npos) enc_err("bad array type");
    std::string inner = type.substr(0, p);
    std::string dim = type.substr(p + 1, type.size() - p - 2);
    if (!v.is_array()) enc_err("array expected");
    if (!dim.empty()) {
      auto n = U256::from_dec(dim);
      if (!n || n->to_u64().value_or(UINT64_MAX) != v.size()) enc_err("fixed array length mismatch");
    }
    Bytes cat;
    for (const auto& e : v) { Bytes h = enc_value(ty, inner, e, depth + 1); cat.insert(cat.end(), h.begin(), h.end()); }
    return keccak256(cat);
  }
  if (ty.count(type)) return hash_struct(ty, type, v, depth + 1);
  if (type == "string") {
    if (!v.is_string()) enc_err("string expected");
    return keccak256(std::string_view(v.get_ref<const std::string&>()));
  }
  if (type == "bytes") {
    if (!v.is_string()) enc_err("bytes expected");
    return keccak256(from_hex(v.get_ref<const std::string&>()));
  }
  if (type == "bool") {
    bool b;
    if (v.is_boolean()) b = v.get<bool>();
    else if (v.is_number_unsigned() && v.get<uint64_t>() <= 1) b = v.get<uint64_t>() == 1;
    else if (v.is_string() && (v.get<std::string>() == "true" || v.get<std::string>() == "false")) b = v.get<std::string>() == "true";
    else enc_err("bool expected");
    Bytes o(32, 0); o[31] = b; return o;
  }
  if (type == "address") {
    if (!v.is_string()) enc_err("address expected");
    std::string a = lower(v.get<std::string>());
    if (!is_address(a)) enc_err("bad address");
    Bytes o(12, 0), raw = from_hex(a);
    o.insert(o.end(), raw.begin(), raw.end());
    return o;
  }
  if (type.rfind("bytes", 0) == 0 && type.size() > 5) {
    auto n = U256::from_dec(type.substr(5));
    if (!n || n->is_zero() || *n > U256::from_u64(32)) enc_err("bad bytesN");
    size_t len = *n->to_u64();
    if (!v.is_string()) enc_err("bytesN expected");
    Bytes raw = from_hex(v.get_ref<const std::string&>());
    if (raw.size() != len) enc_err("bytesN length mismatch");
    raw.resize(32, 0);
    return raw;
  }
  bool isU = type.rfind("uint", 0) == 0, isI = type.rfind("int", 0) == 0;
  if (isU || isI) {
    std::string bs = type.substr(isU ? 4 : 3);
    unsigned bits = 256;
    if (!bs.empty()) {
      auto n = U256::from_dec(bs);
      if (!n || *n > U256::from_u64(256) || n->is_zero() || *n->to_u64() % 8) enc_err("bad int width");
      bits = static_cast<unsigned>(*n->to_u64());
    }
    auto be = parse_int_value(v, isI, bits).to_be();
    return Bytes(be.begin(), be.end());
  }
  enc_err("unknown type " + type);
}

Bytes hash_struct(const Types& ty, const std::string& name, const json& val, int depth) {
  if (depth > 12) enc_err("too deep");
  if (!ty.count(name)) enc_err("unknown struct");
  if (!val.is_object()) enc_err("struct value must be an object");
  std::string et = encode_type(ty, name);
  Bytes buf = keccak256(std::string_view(et));
  for (const auto& m : ty.at(name)) {
    if (!val.contains(m.name)) enc_err("missing field " + m.name);
    Bytes e = enc_value(ty, m.type, val[m.name], depth + 1);
    buf.insert(buf.end(), e.begin(), e.end());
  }
  return keccak256(buf);
}
}  // namespace

TypedHash eip712_hash(const json& td) {
  if (!td.is_object()) enc_err("typed data must be an object");
  for (const char* k : {"types", "primaryType", "domain", "message"})
    if (!td.contains(k)) enc_err(std::string("missing ") + k);
  if (!td["primaryType"].is_string()) enc_err("primaryType must be a string");
  Types ty = parse_types(td["types"]);
  const json& dom = td["domain"];
  if (!dom.is_object()) enc_err("domain must be an object");
  if (!ty.count("EIP712Domain")) {
    std::vector<Member> ms;
    static const std::pair<const char*, const char*> order[] = {
        {"name", "string"}, {"version", "string"}, {"chainId", "uint256"}, {"verifyingContract", "address"}, {"salt", "bytes32"}};
    for (auto& o : order) if (dom.contains(o.first)) ms.push_back({o.first, o.second});
    ty["EIP712Domain"] = ms;
  }
  TypedHash r;
  r.primaryType = td["primaryType"].get<std::string>();
  r.domainSeparator = hash_struct(ty, "EIP712Domain", dom, 0);
  if (r.primaryType == "EIP712Domain") r.structHash = r.domainSeparator;
  else r.structHash = hash_struct(ty, r.primaryType, td["message"], 0);
  Bytes pre = {0x19, 0x01};
  pre.insert(pre.end(), r.domainSeparator.begin(), r.domainSeparator.end());
  if (r.primaryType != "EIP712Domain") pre.insert(pre.end(), r.structHash.begin(), r.structHash.end());
  r.digest = keccak256(pre);
  return r;
}

// ---------------------------------------------------------------- time
int64_t parse_iso8601(const std::string& s) {
  auto d2 = [&](size_t p) -> int {
    if (p + 2 > s.size() || !isdigit((unsigned char)s[p]) || !isdigit((unsigned char)s[p + 1])) throw KernelError("TIME", "bad time");
    return (s[p] - '0') * 10 + (s[p + 1] - '0');
  };
  if (s.size() < 20 || s[4] != '-' || s[7] != '-' || (s[10] != 'T' && s[10] != 't') || s[13] != ':' || s[16] != ':')
    throw KernelError("TIME", "bad time");
  for (int i : {0, 1, 2, 3}) if (!isdigit((unsigned char)s[i])) throw KernelError("TIME", "bad time");
  int64_t y = std::stoi(s.substr(0, 4));
  int mo = d2(5), d = d2(8), h = d2(11), mi = d2(14), se = d2(17);
  size_t p = 19;
  if (p < s.size() && s[p] == '.') { ++p; size_t st = p; while (p < s.size() && isdigit((unsigned char)s[p])) ++p; if (p == st) throw KernelError("TIME", "bad time"); }
  int64_t off = 0;
  if (p < s.size() && (s[p] == 'Z' || s[p] == 'z')) { ++p; }
  else if (p + 6 == s.size() && (s[p] == '+' || s[p] == '-') && s[p + 3] == ':') {
    off = (d2(p + 1) * 3600 + d2(p + 4) * 60) * (s[p] == '-' ? -1 : 1);
    p += 6;
  } else throw KernelError("TIME", "bad timezone");
  if (p != s.size() || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 60) throw KernelError("TIME", "bad time");
  // days from civil (Howard Hinnant)
  y -= mo <= 2;
  int64_t era = (y >= 0 ? y : y - 399) / 400;
  int64_t yoe = y - era * 400;
  int64_t doy = (153 * (mo + (mo > 2 ? -3 : 9)) + 2) / 5 + d - 1;
  int64_t doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  int64_t days = era * 146097 + doe - 719468;
  return days * 86400 + h * 3600 + mi * 60 + se - off;
}

// ---------------------------------------------------------------- SIWE (EIP-4361)
Siwe parse_siwe(const std::string& msg) {
  auto fail = [](const std::string& m) { throw KernelError("SIWE_MALFORMED", m); };
  std::vector<std::string> lines;
  size_t st = 0;
  for (;;) {
    size_t p = msg.find('\n', st);
    if (p == std::string::npos) { lines.push_back(msg.substr(st)); break; }
    lines.push_back(msg.substr(st, p - st));
    st = p + 1;
  }
  if (lines.size() < 8 || lines.size() > 64) fail("wrong number of lines");
  static const std::string tail = " wants you to sign in with your Ethereum account:";
  const std::string& l0 = lines[0];
  if (l0.size() <= tail.size() || l0.compare(l0.size() - tail.size(), tail.size(), tail) != 0) fail("bad header line");
  Siwe s;
  s.domain = l0.substr(0, l0.size() - tail.size());
  if (s.domain.find_first_of(" \t/@?#") != std::string::npos) fail("bad domain");
  size_t i = 1;
  s.address = lines[i++];
  if (s.address.size() != 42 || s.address[0] != '0' || s.address[1] != 'x' || !is_address(lower(s.address))) fail("bad address");
  if (!lines[i++].empty()) fail("expected blank line after address");
  // optional statement: either (statement, blank) or (blank)
  if (lines[i].empty()) { ++i; }
  else { s.statement = lines[i++]; if (i >= lines.size() || !lines[i++].empty()) fail("expected blank line after statement"); }
  std::map<std::string, std::string> f;
  std::vector<std::string> order;
  for (; i < lines.size(); ++i) {
    const std::string& l = lines[i];
    if (l == "Resources:") { for (++i; i < lines.size(); ++i) if (lines[i].rfind("- ", 0) != 0) fail("bad resources"); break; }
    size_t c = l.find(": ");
    if (c == std::string::npos) fail("bad field line");
    std::string k = l.substr(0, c);
    if (f.count(k)) fail("duplicate field");
    f[k] = l.substr(c + 2);
    order.push_back(k);
  }
  static const std::vector<std::string> allowed = {"URI", "Version", "Chain ID", "Nonce", "Issued At", "Expiration Time", "Not Before", "Request ID"};
  size_t last = 0;
  for (const auto& k : order) {  // fixed order per EIP-4361
    auto it = std::find(allowed.begin(), allowed.end(), k);
    if (it == allowed.end()) fail("unknown field " + k);
    size_t idx = it - allowed.begin();
    if (idx < last) fail("fields out of order");
    last = idx;
  }
  for (const char* req : {"URI", "Version", "Chain ID", "Nonce", "Issued At"}) if (!f.count(req)) fail(std::string("missing ") + req);
  s.uri = f["URI"]; s.version = f["Version"]; s.nonce = f["Nonce"]; s.issuedAt = f["Issued At"];
  if (s.version != "1") fail("unsupported version");
  auto cid = U256::from_dec(f["Chain ID"]);
  if (!cid || !cid->to_u64()) fail("bad chain id");
  s.chainId = cid->to_u64();
  try {
    s.issuedAtUnix = parse_iso8601(s.issuedAt);
    if (f.count("Expiration Time")) { s.expirationTime = f["Expiration Time"]; s.expirationUnix = parse_iso8601(s.expirationTime); }
  } catch (const KernelError&) { fail("bad timestamp"); }
  s.address = lower(s.address);
  return s;
}

}  // namespace kernel
