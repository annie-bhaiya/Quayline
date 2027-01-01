#include "tiny.hpp"

using namespace kernel;

static std::string kh(std::string_view s) { return to_hex(keccak256(s)); }

TEST(keccak256_known_answers) {
  CHECK_EQ(kh(""), "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  CHECK_EQ(kh("abc"), "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
  CHECK_EQ(kh(std::string(200, 'a')), kh(std::string(200, 'a')));
  CHECK_EQ(selector_hex("transfer(address,uint256)"), "0xa9059cbb");
  CHECK_EQ(selector_hex("approve(address,uint256)"), "0x095ea7b3");
  CHECK_EQ(selector_hex("setApprovalForAll(address,bool)"), "0xa22cb465");
  CHECK_EQ(selector_hex("permit(address,address,uint256,uint256,uint8,bytes32,bytes32)"), "0xd505accf");
  CHECK_EQ(selector_hex("redeemDelegations(bytes[],bytes32[],bytes[])"), "0xcef6d209");
  CHECK_EQ(selector_hex("disableDelegation((address,address,bytes32,(address,bytes,bytes)[],uint256,bytes))"), "0x49934047");
}

TEST(eip55_checksum) {
  CHECK_EQ(eip55("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed"), "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
  CHECK_EQ(eip55("0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359"), "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359");
  CHECK(is_valid_eip55_or_uniform("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"));
  CHECK(!is_valid_eip55_or_uniform("0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"));
}

TEST(u256_arithmetic) {
  auto d = [](const char* s) { return *U256::from_dec(s); };
  const char* max = "115792089237316195423570985008687907853269984665640564039457584007913129639935";
  CHECK_EQ(d(max).to_dec(), std::string(max));
  CHECK(!U256::from_dec("115792089237316195423570985008687907853269984665640564039457584007913129639936").has_value());
  CHECK(!U256::from_dec("007").has_value());
  CHECK(!U256::from_dec("-1").has_value());
  CHECK(!U256::from_dec("1.5").has_value());
  CHECK(!U256::from_dec("").has_value());
  CHECK_EQ(d("0").to_dec(), "0");
  CHECK_EQ(add_sat(d("340282366920938463463374607431768211455"), d("1")).to_dec(), "340282366920938463463374607431768211456");
  CHECK_EQ(add_sat(d(max), d("1")).to_dec(), std::string(max));
  CHECK_EQ(mul_sat(d("65000"), d("3000000000")).to_dec(), "195000000000000");
  CHECK_EQ(mul_sat(d("340282366920938463463374607431768211455"), d("340282366920938463463374607431768211455")).to_dec(),
           "115792089237316195423570985008687907852589419931798687112530834793049593217025");
  CHECK_EQ(mul_sat(d(max), d("2")).to_dec(), std::string(max));
  CHECK(d("5") < d("6") && d("6") > d("5") && d("5") == d("5"));
  CHECK(U256::pow2(255).bit(255));
  CHECK_EQ(U256::pow2(255).negate().to_dec(), U256::pow2(255).to_dec());
}

TEST(rlp_encoding) {
  RlpItem dog; dog.bytes = {'d', 'o', 'g'};
  CHECK_EQ(to_hex(rlp_encode(dog)), "0x83646f67");
  RlpItem empty; CHECK_EQ(to_hex(rlp_encode(empty)), "0x80");
  RlpItem emptyList; emptyList.list = true; CHECK_EQ(to_hex(rlp_encode(emptyList)), "0xc0");
  RlpItem big; big.bytes.assign(56, 'a');
  Bytes e = rlp_encode(big);
  CHECK(e[0] == 0xb8 && e[1] == 56);
  CHECK(rlp_decode(e).bytes == big.bytes);
  bool threw = false;
  try { rlp_decode(Bytes{0x81, 0x05}); } catch (const KernelError&) { threw = true; }  // non-canonical single byte
  CHECK(threw);
}

TEST(jcs_rfc8785) {
  CHECK_EQ(jcs(json::parse(R"({"b":1,"a":[true,null,"x\n\u0001\"\\"],"c":{"z":0,"y":-5}})")), R"({"a":[true,null,"x\n\u0001\"\\"],"b":1,"c":{"y":-5,"z":0}})");
  // UTF-16 code unit ordering: U+FF5E (0xFF5E) sorts AFTER U+1F600 (surrogates 0xD83D..) although UTF-8 bytes sort the other way
  std::string k1 = "\xEF\xBD\x9E", k2 = "\xF0\x9F\x98\x80";
  json o = json::object();
  o[k1] = 1; o[k2] = 2;
  CHECK_EQ(jcs(o), "{\"" + k2 + "\":2,\"" + k1 + "\":1}");
  bool threw = false;
  try { jcs(json::parse("1.5")); } catch (const KernelError&) { threw = true; }
  CHECK(threw);
  threw = false;
  try { jcs(json::parse("18446744073709551615")); } catch (const KernelError&) { threw = true; }
  CHECK(threw);
  CHECK_EQ(jcs(json::parse(R"({"é":"é\u007f"})")), "{\"\xC3\xA9\":\"\xC3\xA9\x7f\"}");
  CHECK_EQ(jcs(strip_labels(json::parse(R"({"to":{"a":1,"label":"x"},"label":"y","l":[{"label":1,"k":2}]})"))), R"({"l":[{"k":2}],"to":{"a":1}})");
}

TEST(eip191_and_eip712_known_answers) {
  CHECK_EQ(to_hex(eip191_hash("hello world")), "0xd9eba16ed0ecae432b71fe008c98cc872bb4cc214d3220a36f365326cf807d68");
  // EIP-712 specification example (Ether Mail)
  json td = json::parse(R"({
    "types":{"EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],
      "Person":[{"name":"name","type":"string"},{"name":"wallet","type":"address"}],
      "Mail":[{"name":"from","type":"Person"},{"name":"to","type":"Person"},{"name":"contents","type":"string"}]},
    "primaryType":"Mail",
    "domain":{"name":"Ether Mail","version":"1","chainId":1,"verifyingContract":"0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC"},
    "message":{"from":{"name":"Cow","wallet":"0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826"},"to":{"name":"Bob","wallet":"0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB"},"contents":"Hello, Bob!"}})");
  TypedHash h = eip712_hash(td);
  CHECK_EQ(to_hex(h.domainSeparator), "0xf2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f");
  CHECK_EQ(to_hex(h.structHash), "0xc52c0ee5d84264471806290a3f2c4cecfc5490626bf912d01f240d7a274b371e");
  CHECK_EQ(to_hex(h.digest), "0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2");
}

TEST(siwe_parse_and_time) {
  CHECK_EQ(parse_iso8601("2026-11-08T14:00:00Z"), 1794146400LL);
  CHECK_EQ(parse_iso8601("2026-11-08T15:30:00+01:30"), 1794146400LL);
  bool threw = false;
  try { parse_iso8601("2026-13-08T14:00:00Z"); } catch (const KernelError&) { threw = true; }
  CHECK(threw);
  std::string m = "app.example wants you to sign in with your Ethereum account:\n0x8bA1f109551bD432803012645Ac136ddd64DBA72\n\nSign in\n\nURI: https://app.example\nVersion: 1\nChain ID: 11155111\nNonce: abcd1234efgh\nIssued At: 2026-11-08T14:00:00Z\nExpiration Time: 2026-11-08T14:10:00Z";
  Siwe s = parse_siwe(m);
  CHECK_EQ(s.domain, "app.example");
  CHECK_EQ(s.address, "0x8ba1f109551bd432803012645ac136ddd64dba72");
  CHECK_EQ(s.statement, "Sign in");
  CHECK(*s.chainId == 11155111);
  CHECK(*s.expirationUnix - *s.issuedAtUnix == 600);
  threw = false;
  try { parse_siwe("not a siwe message"); } catch (const KernelError& e) { threw = e.code == "SIWE_MALFORMED"; }
  CHECK(threw);
}

TEST(homoglyph_and_lookalike_primitives) {
  CHECK(!homoglyph_reason("Alice").has_value());
  CHECK(!homoglyph_reason("Jos\xC3\xA9" " Garc\xC3\xAD" "a").has_value());           // NFC accents are fine
  CHECK(homoglyph_reason("\xD0\x90" "lice").has_value());                          // Cyrillic A + Latin
  CHECK(homoglyph_reason("Al\xCE\xB9" "ce").has_value());                          // Greek iota + Latin
  CHECK(homoglyph_reason("\xEF\xBC\xA1" "lice").has_value());                      // fullwidth A: NFKC change
  CHECK(homoglyph_reason("\xEF\xAC\x81" "sh").has_value());                        // fi ligature
  CHECK(homoglyph_reason("Jose\xCC\x81").has_value());                          // decomposed e + acute
  CHECK(homoglyph_reason("Al\xE2\x80\xAE" "ice").has_value());                  // RLO
  CHECK(homoglyph_reason("\xE2\x81\xA6" "x").has_value());                      // LRI
  CHECK(homoglyph_reason("Al\xE2\x80\x8B" "ice").has_value());                  // zero width space
  CHECK(homoglyph_reason("Al\xEF\xBB\xBF" "ice").has_value());                  // BOM / ZWNBSP
  CHECK(homoglyph_reason("A\xC2\xA0" "lice").has_value());                      // NBSP changes under NFKC
  CHECK(is_lookalike("0x70997970c51812dc3a010c7d01b50e0d17dc79c8", "0x709aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa79c8", 3, 4));
  CHECK(!is_lookalike("0x70997970c51812dc3a010c7d01b50e0d17dc79c8", "0x70997970c51812dc3a010c7d01b50e0d17dc79c8", 3, 4));
  CHECK(!is_lookalike("0x70997970c51812dc3a010c7d01b50e0d17dc79c8", "0x709aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa79c9", 3, 4));
  CHECK(!is_lookalike("0x70997970c51812dc3a010c7d01b50e0d17dc79c8", "0x719aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa79c8", 3, 4));
}

int main() { return tiny::run(); }
