#include <openssl/evp.h>

#include <algorithm>
#include <cstring>

#include "../third_party/keccak256.hpp"
#include "kernel/kernel.hpp"

namespace kernel {

void bad(const std::string& msg) { throw KernelError("BAD_REQUEST", msg); }

// ---------------------------------------------------------------- U256
U256 U256::from_u64(uint64_t v) { U256 r; r.w[0] = v; return r; }
U256 U256::from_be(const uint8_t* p, size_t n) {
  U256 r;
  for (size_t i = 0; i < n && i < 32; ++i) {
    size_t bytePos = n - 1 - i;  // significance i
    r.w[i / 8] |= static_cast<uint64_t>(p[bytePos]) << (8 * (i % 8));
  }
  return r;
}
U256 U256::pow2(unsigned bit) { U256 r; r.w[bit / 64] = 1ULL << (bit % 64); return r; }
bool U256::is_zero() const { return (w[0] | w[1] | w[2] | w[3]) == 0; }
bool U256::bit(unsigned i) const { return (w[i / 64] >> (i % 64)) & 1; }
std::optional<uint64_t> U256::to_u64() const {
  if (w[1] | w[2] | w[3]) return std::nullopt;
  return w[0];
}
int U256::cmp(const U256& o) const {
  for (int i = 3; i >= 0; --i) {
    if (w[i] < o.w[i]) return -1;
    if (w[i] > o.w[i]) return 1;
  }
  return 0;
}
std::array<uint8_t, 32> U256::to_be() const {
  std::array<uint8_t, 32> o{};
  for (size_t i = 0; i < 32; ++i) o[31 - i] = static_cast<uint8_t>(w[i / 8] >> (8 * (i % 8)));
  return o;
}
Bytes U256::to_be_min() const {
  auto be = to_be();
  size_t i = 0;
  while (i < 32 && be[i] == 0) ++i;
  return Bytes(be.begin() + i, be.end());
}
U256 U256::negate() const {
  U256 r;
  unsigned __int128 carry = 1;
  for (int i = 0; i < 4; ++i) {
    unsigned __int128 s = static_cast<unsigned __int128>(~w[i]) + carry;
    r.w[i] = static_cast<uint64_t>(s);
    carry = s >> 64;
  }
  return r;
}
std::optional<U256> U256::from_dec(std::string_view s) {
  if (s.empty() || s.size() > 78) return std::nullopt;
  if (s.size() > 1 && s[0] == '0') return std::nullopt;
  U256 r;
  for (char c : s) {
    if (c < '0' || c > '9') return std::nullopt;
    unsigned __int128 carry = static_cast<unsigned>(c - '0');
    for (int i = 0; i < 4; ++i) {
      unsigned __int128 t = static_cast<unsigned __int128>(r.w[i]) * 10 + carry;
      r.w[i] = static_cast<uint64_t>(t);
      carry = t >> 64;
    }
    if (carry) return std::nullopt;
  }
  return r;
}
std::string U256::to_dec() const {
  if (is_zero()) return "0";
  std::array<uint64_t, 4> t = w;
  std::string out;
  while (t[0] | t[1] | t[2] | t[3]) {
    unsigned __int128 rem = 0;
    for (int i = 3; i >= 0; --i) {
      unsigned __int128 cur = (rem << 64) | t[i];
      t[i] = static_cast<uint64_t>(cur / 10);
      rem = cur % 10;
    }
    out.push_back(static_cast<char>('0' + static_cast<int>(rem)));
  }
  std::reverse(out.begin(), out.end());
  return out;
}
U256 add_sat(const U256& a, const U256& b) {
  U256 r;
  unsigned __int128 carry = 0;
  for (int i = 0; i < 4; ++i) {
    unsigned __int128 s = static_cast<unsigned __int128>(a.w[i]) + b.w[i] + carry;
    r.w[i] = static_cast<uint64_t>(s);
    carry = s >> 64;
  }
  if (carry) { for (auto& x : r.w) x = ~0ULL; }
  return r;
}
U256 mul_sat(const U256& a, const U256& b) {
  uint64_t res[8] = {0};
  for (int i = 0; i < 4; ++i) {
    unsigned __int128 carry = 0;
    for (int j = 0; j < 4; ++j) {
      unsigned __int128 t = static_cast<unsigned __int128>(a.w[i]) * b.w[j] + res[i + j] + carry;
      res[i + j] = static_cast<uint64_t>(t);
      carry = t >> 64;
    }
    res[i + 4] += static_cast<uint64_t>(carry);
  }
  U256 r;
  if (res[4] | res[5] | res[6] | res[7]) { for (auto& x : r.w) x = ~0ULL; return r; }
  for (int i = 0; i < 4; ++i) r.w[i] = res[i];
  return r;
}

// ---------------------------------------------------------------- hashing / hex
Bytes keccak256(const Bytes& b) {
  auto h = keccak_pd::keccak256(b.data(), b.size());
  return Bytes(h.begin(), h.end());
}
Bytes keccak256(std::string_view s) {
  auto h = keccak_pd::keccak256(reinterpret_cast<const uint8_t*>(s.data()), s.size());
  return Bytes(h.begin(), h.end());
}
Bytes sha256(const Bytes& b) {
  Bytes out(32);
  unsigned len = 0;
  EVP_MD_CTX* ctx = EVP_MD_CTX_new();
  if (!ctx) throw KernelError("INTERNAL", "sha256 init");
  bool ok = EVP_DigestInit_ex(ctx, EVP_sha256(), nullptr) == 1 &&
            EVP_DigestUpdate(ctx, b.data(), b.size()) == 1 && EVP_DigestFinal_ex(ctx, out.data(), &len) == 1;
  EVP_MD_CTX_free(ctx);
  if (!ok || len != 32) throw KernelError("INTERNAL", "sha256 failed");
  return out;
}
std::string to_hex(const uint8_t* p, size_t n) {
  static const char* d = "0123456789abcdef";
  std::string s = "0x";
  s.reserve(2 + 2 * n);
  for (size_t i = 0; i < n; ++i) { s.push_back(d[p[i] >> 4]); s.push_back(d[p[i] & 15]); }
  return s;
}
static int hexv(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}
bool is_hex_string(std::string_view s) {
  if (s.size() < 2 || s[0] != '0' || (s[1] != 'x')) return false;
  if ((s.size() - 2) % 2) return false;
  for (size_t i = 2; i < s.size(); ++i) if (hexv(s[i]) < 0) return false;
  return true;
}
Bytes from_hex(std::string_view s) {
  if (!is_hex_string(s)) bad("invalid hex bytes");
  Bytes b((s.size() - 2) / 2);
  for (size_t i = 0; i < b.size(); ++i) b[i] = static_cast<uint8_t>(hexv(s[2 + 2 * i]) * 16 + hexv(s[3 + 2 * i]));
  return b;
}
bool is_address(std::string_view s) {
  if (s.size() != 42 || s[0] != '0' || s[1] != 'x') return false;
  for (size_t i = 2; i < 42; ++i) {
    char c = s[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  }
  return true;
}
std::string lower(std::string s) {
  for (auto& c : s) if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  return s;
}
std::string eip55(const std::string& a) {
  std::string l = lower(a.substr(2));
  Bytes h = keccak256(std::string_view(l));
  std::string out = "0x";
  for (size_t i = 0; i < l.size(); ++i) {
    unsigned nib = (i % 2 == 0) ? (h[i / 2] >> 4) : (h[i / 2] & 15);
    char c = l[i];
    if (c >= 'a' && c <= 'f' && nib >= 8) c = static_cast<char>(c - 32);
    out.push_back(c);
  }
  return out;
}
bool is_valid_eip55_or_uniform(const std::string& a) {
  if (a.size() != 42 || a[0] != '0' || a[1] != 'x') return false;
  bool hasU = false, hasL = false;
  for (size_t i = 2; i < 42; ++i) {
    char c = a[i];
    if (hexv(c) < 0) return false;
    if (c >= 'A' && c <= 'F') hasU = true;
    if (c >= 'a' && c <= 'f') hasL = true;
  }
  if (!(hasU && hasL)) return true;
  return eip55("0x" + lower(a.substr(2))) == a;
}
std::string selector_hex(std::string_view sig) {
  Bytes h = keccak256(sig);
  return to_hex(h.data(), 4);
}

}  // namespace kernel
