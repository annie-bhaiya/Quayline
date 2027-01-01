#include "kernel/kernel.hpp"

namespace kernel {

static void put_len(Bytes& out, size_t len, uint8_t shortBase, uint8_t longBase) {
  if (len <= 55) { out.push_back(static_cast<uint8_t>(shortBase + len)); return; }
  Bytes l;
  for (size_t x = len; x; x >>= 8) l.insert(l.begin(), static_cast<uint8_t>(x & 0xff));
  out.push_back(static_cast<uint8_t>(longBase + l.size()));
  out.insert(out.end(), l.begin(), l.end());
}
static void enc(const RlpItem& it, Bytes& out) {
  if (!it.list) {
    if (it.bytes.size() == 1 && it.bytes[0] < 0x80) { out.push_back(it.bytes[0]); return; }
    put_len(out, it.bytes.size(), 0x80, 0xb7);
    out.insert(out.end(), it.bytes.begin(), it.bytes.end());
    return;
  }
  Bytes body;
  for (const auto& c : it.items) enc(c, body);
  put_len(out, body.size(), 0xc0, 0xf7);
  out.insert(out.end(), body.begin(), body.end());
}
Bytes rlp_encode(const RlpItem& it) { Bytes o; enc(it, o); return o; }

static RlpItem dec(const Bytes& b, size_t& pos, size_t end, int depth) {
  if (depth > 8) throw KernelError("RLP", "nesting too deep");
  if (pos >= end) throw KernelError("RLP", "truncated");
  uint8_t p = b[pos++];
  auto readLen = [&](size_t n) {
    if (n > 4 || pos + n > end) throw KernelError("RLP", "bad length");
    size_t v = 0;
    for (size_t i = 0; i < n; ++i) v = (v << 8) | b[pos++];
    if (v <= 55) throw KernelError("RLP", "non-canonical length");
    return v;
  };
  RlpItem it;
  if (p < 0x80) { it.bytes = {p}; return it; }
  if (p <= 0xbf) {
    size_t len = p <= 0xb7 ? p - 0x80 : readLen(p - 0xb7);
    if (len > end - pos) throw KernelError("RLP", "truncated");
    it.bytes.assign(b.begin() + pos, b.begin() + pos + len);
    if (len == 1 && it.bytes[0] < 0x80) throw KernelError("RLP", "non-canonical single byte");
    pos += len;
    return it;
  }
  size_t len = p <= 0xf7 ? p - 0xc0 : readLen(p - 0xf7);
  if (len > end - pos) throw KernelError("RLP", "truncated");
  size_t stop = pos + len;
  it.list = true;
  while (pos < stop) it.items.push_back(dec(b, pos, stop, depth + 1));
  return it;
}
RlpItem rlp_decode(const Bytes& b) {
  size_t pos = 0;
  RlpItem it = dec(b, pos, b.size(), 0);
  if (pos != b.size()) throw KernelError("RLP", "trailing bytes");
  return it;
}

static U256 dec_field(const json& j, const char* k) {
  if (!j.contains(k) || !j[k].is_string()) bad(std::string("tx.") + k + " must be a decimal string");
  auto v = U256::from_dec(j[k].get_ref<const std::string&>());
  if (!v) bad(std::string("tx.") + k + " is not a canonical decimal uint256");
  return *v;
}
Tx parse_tx(const json& j) {
  if (!j.is_object()) bad("tx must be an object");
  Tx t;
  if (!j.contains("chainId") || !j["chainId"].is_number_unsigned()) bad("tx.chainId must be a number");
  t.chainId = j["chainId"].get<uint64_t>();
  t.nonce = dec_field(j, "nonce");
  if (t.nonce > U256::from_u64((1ULL << 53) - 1)) bad("tx.nonce exceeds 2^53-1");
  t.maxPriorityFeePerGas = dec_field(j, "maxPriorityFeePerGas");
  t.maxFeePerGas = dec_field(j, "maxFeePerGas");
  t.gas = dec_field(j, "gas");
  t.value = dec_field(j, "value");
  if (!j.contains("to") || !j["to"].is_string() || !is_address(j["to"].get_ref<const std::string&>()))
    bad("tx.to must be a lowercase 0x address");
  t.to = j["to"].get<std::string>();
  if (!j.contains("data") || !j["data"].is_string()) bad("tx.data must be hex");
  t.data = from_hex(j["data"].get_ref<const std::string&>());
  return t;
}
json tx_to_json(const Tx& t) {
  return json{{"chainId", t.chainId}, {"nonce", t.nonce.to_dec()},
              {"maxPriorityFeePerGas", t.maxPriorityFeePerGas.to_dec()}, {"maxFeePerGas", t.maxFeePerGas.to_dec()},
              {"gas", t.gas.to_dec()}, {"to", t.to}, {"value", t.value.to_dec()}, {"data", to_hex(t.data)}};
}
static RlpItem rb(const Bytes& b) { RlpItem i; i.bytes = b; return i; }
Bytes serialize_tx(const Tx& t) {
  RlpItem l;
  l.list = true;
  Bytes cid = U256::from_u64(t.chainId).to_be_min();
  l.items = {rb(cid), rb(t.nonce.to_be_min()), rb(t.maxPriorityFeePerGas.to_be_min()), rb(t.maxFeePerGas.to_be_min()),
             rb(t.gas.to_be_min()), rb(from_hex(t.to)), rb(t.value.to_be_min()), rb(t.data), RlpItem{true, {}, {}}};
  Bytes out{0x02};
  Bytes body = rlp_encode(l);
  out.insert(out.end(), body.begin(), body.end());
  return out;
}
Tx deserialize_tx(const Bytes& b) {
  if (b.empty() || b[0] != 0x02) throw KernelError("RLP", "not an EIP-1559 transaction");
  RlpItem it = rlp_decode(Bytes(b.begin() + 1, b.end()));
  if (!it.list || (it.items.size() != 9 && it.items.size() != 12)) throw KernelError("RLP", "unexpected field count");
  for (size_t i = 0; i < 8; ++i) if (it.items[i].list) throw KernelError("RLP", "unexpected list");
  auto num = [&](size_t i) {
    const Bytes& x = it.items[i].bytes;
    if (x.size() > 32 || (!x.empty() && x[0] == 0)) throw KernelError("RLP", "non-minimal integer");
    return U256::from_be(x.data(), x.size());
  };
  Tx t;
  auto cid = num(0).to_u64();
  if (!cid) throw KernelError("RLP", "chainId too large");
  t.chainId = *cid;
  t.nonce = num(1); t.maxPriorityFeePerGas = num(2); t.maxFeePerGas = num(3); t.gas = num(4); t.value = num(6);
  if (it.items[5].bytes.size() != 20) throw KernelError("RLP", "contract creation / bad to");
  t.to = to_hex(it.items[5].bytes);
  t.data = it.items[7].bytes;
  return t;
}

}  // namespace kernel
