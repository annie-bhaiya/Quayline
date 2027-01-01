// libkernel public API. Every function declared here is PURE: no clock, no I/O, no global mutable state.
#pragma once
#include <array>
#include <cstdint>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#include "nlohmann/json.hpp"

namespace kernel {

using json = nlohmann::json;
using Bytes = std::vector<uint8_t>;

// Thrown for malformed requests. The dispatcher turns it into {"error":{"code","message"}}.
struct KernelError : std::runtime_error {
  std::string code;
  KernelError(std::string c, const std::string& msg) : std::runtime_error(msg), code(std::move(c)) {}
};
[[noreturn]] void bad(const std::string& msg);  // KernelError("BAD_REQUEST", msg)

// ---------------------------------------------------------------- u256
struct U256 {
  std::array<uint64_t, 4> w{};  // little-endian limbs
  static U256 from_u64(uint64_t v);
  static std::optional<U256> from_dec(std::string_view s);  // strict: digits only, no leading zeros, < 2^256
  static U256 from_be(const uint8_t* p, size_t n);          // n <= 32
  static U256 pow2(unsigned bit);                           // 2^bit, bit < 256
  std::string to_dec() const;
  std::array<uint8_t, 32> to_be() const;
  Bytes to_be_min() const;  // minimal big-endian (zero -> empty)
  bool is_zero() const;
  bool bit(unsigned i) const;
  std::optional<uint64_t> to_u64() const;
  U256 negate() const;  // two's complement
  int cmp(const U256& o) const;
  bool operator==(const U256& o) const { return w == o.w; }
  bool operator!=(const U256& o) const { return w != o.w; }
  bool operator<(const U256& o) const { return cmp(o) < 0; }
  bool operator>(const U256& o) const { return cmp(o) > 0; }
  bool operator<=(const U256& o) const { return cmp(o) <= 0; }
  bool operator>=(const U256& o) const { return cmp(o) >= 0; }
};
U256 add_sat(const U256& a, const U256& b);  // saturates at 2^256-1
U256 mul_sat(const U256& a, const U256& b);  // saturates at 2^256-1

// ---------------------------------------------------------------- hashing / hex / addresses
Bytes keccak256(const Bytes& b);
Bytes keccak256(std::string_view s);
Bytes sha256(const Bytes& b);
std::string to_hex(const uint8_t* p, size_t n);  // lowercase 0x...
inline std::string to_hex(const Bytes& b) { return to_hex(b.data(), b.size()); }
Bytes from_hex(std::string_view s);  // requires 0x prefix + even length; any case
bool is_hex_string(std::string_view s);
bool is_address(std::string_view s);  // lowercase 0x + 40 hex
std::string eip55(const std::string& lowerAddr);
bool is_valid_eip55_or_uniform(const std::string& addr);  // all-lower / all-upper / correct checksum
std::string lower(std::string s);
std::string selector_hex(std::string_view signature);  // 0x + 4 bytes of keccak(signature)

// ---------------------------------------------------------------- RLP / tx
struct RlpItem {
  bool list = false;
  Bytes bytes;
  std::vector<RlpItem> items;
};
Bytes rlp_encode(const RlpItem& it);
RlpItem rlp_decode(const Bytes& b);  // strict; throws KernelError

struct Tx {
  uint64_t chainId = 0;
  U256 nonce, maxPriorityFeePerGas, maxFeePerGas, gas, value;
  std::string to;  // lowercase address
  Bytes data;
};
Tx parse_tx(const json& j);  // decimal-string integers, nonce <= 2^53-1
json tx_to_json(const Tx& t);
Bytes serialize_tx(const Tx& t);                  // 0x02 || rlp([...,[]])
Tx deserialize_tx(const Bytes& b);                // inverse of serialize_tx

// ---------------------------------------------------------------- JCS (RFC 8785, float-free subset)
std::string jcs(const json& v);                   // throws KernelError on floats / ints beyond 2^53
json strip_labels(const json& v);

// ---------------------------------------------------------------- approval_id
struct ApprovalParts {
  std::string canonicalIntent;
  std::optional<std::string> canonicalDiff;
  std::string payloadHex, diffHashHex, expiryHex, approvalId;
};
ApprovalParts compute_approval(const json& intent, const Bytes& payload, const json* simDiff, uint64_t expiry);
// Resolves payload from {tx | payloadDigest}, simDiff (null/absent = none), expiry from a request-shaped object.
ApprovalParts approval_from_params(const json& p);
uint64_t parse_u64_dec(const json& v, const char* what);  // decimal string (or small int) -> u64

// ---------------------------------------------------------------- Unicode / homoglyph / lookalike
std::vector<uint32_t> utf8_to_cps(std::string_view s, bool* valid = nullptr);
std::optional<std::string> homoglyph_reason(std::string_view label);  // nullopt = clean
bool is_lookalike(const std::string& a, const std::string& b, unsigned prefix, unsigned suffix);

// ---------------------------------------------------------------- EIP-712 / EIP-191 / SIWE
struct TypedHash { Bytes digest, domainSeparator, structHash; std::string primaryType; };
TypedHash eip712_hash(const json& typedData);  // throws KernelError if not encodable
Bytes eip191_hash(std::string_view message);
struct Siwe {
  std::string domain, address, uri, version, nonce, issuedAt, expirationTime, statement;
  std::optional<uint64_t> chainId;
  std::optional<int64_t> issuedAtUnix, expirationUnix;
};
Siwe parse_siwe(const std::string& message);  // throws KernelError("SIWE_MALFORMED")
int64_t parse_iso8601(const std::string& s);  // throws KernelError

// ---------------------------------------------------------------- Verdict + methods
struct Verdict {
  std::string kind, reason, rule;
  std::optional<std::string> approvalId, expiry;
  json to_json() const;
};
json method_ping(const json&);
json method_build(const json& params);
json method_check(const json& params);
json method_approval_id(const json& params);
json method_verify(const json& params);
json method_decode(const json& params);
json method_check_redemption(const json& params);

// Full request dispatcher: one line of text in, one line of JSON out (no trailing newline). Never throws.
std::string handle_request_line(const std::string& line);

}  // namespace kernel
