#include <algorithm>

#include "kernel/kernel.hpp"

namespace kernel {

#include "unicode_tables.inc"

std::vector<uint32_t> utf8_to_cps(std::string_view s, bool* valid) {
  std::vector<uint32_t> out;
  bool ok = true;
  size_t i = 0;
  while (i < s.size()) {
    unsigned char c = static_cast<unsigned char>(s[i]);
    uint32_t cp = 0xFFFD;
    size_t n = 1;
    if (c < 0x80) cp = c;
    else if (c >= 0xC2 && c <= 0xDF) n = 2, cp = c & 0x1F;
    else if (c >= 0xE0 && c <= 0xEF) n = 3, cp = c & 0x0F;
    else if (c >= 0xF0 && c <= 0xF4) n = 4, cp = c & 0x07;
    else ok = false;
    if (n > 1) {
      if (i + n > s.size()) { ok = false; n = 1; cp = 0xFFFD; }
      else {
        bool good = true;
        for (size_t k = 1; k < n; ++k) {
          unsigned char cc = static_cast<unsigned char>(s[i + k]);
          if ((cc & 0xC0) != 0x80) { good = false; break; }
          cp = (cp << 6) | (cc & 0x3F);
        }
        if (!good || (n == 3 && cp < 0x800) || (n == 4 && (cp < 0x10000 || cp > 0x10FFFF)) ||
            (cp >= 0xD800 && cp <= 0xDFFF)) { ok = false; cp = 0xFFFD; n = 1; }
      }
    }
    out.push_back(cp);
    i += n;
  }
  if (valid) *valid = ok;
  return out;
}

namespace {
template <size_t N>
bool in_ranges(const uint32_t (&tab)[N][2], uint32_t cp) {
  size_t lo = 0, hi = N;
  while (lo < hi) {
    size_t mid = (lo + hi) / 2;
    if (cp < tab[mid][0]) hi = mid;
    else if (cp > tab[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}
template <size_t N>
bool in_pairs(const uint32_t (&tab)[N][2], uint32_t a, uint32_t b) {
  size_t lo = 0, hi = N;
  while (lo < hi) {
    size_t mid = (lo + hi) / 2;
    if (tab[mid][0] < a || (tab[mid][0] == a && tab[mid][1] < b)) lo = mid + 1;
    else hi = mid;
  }
  return lo < N && tab[lo][0] == a && tab[lo][1] == b;
}

bool nfkc_changes(const std::vector<uint32_t>& cps) {
  for (size_t i = 0; i < cps.size(); ++i) {
    uint32_t c = cps[i];
    if (in_ranges(kNfkcChanged, c)) return true;
    if (i > 0) {
      uint32_t p = cps[i - 1];
      if (in_pairs(kNfcPairs, p, c)) return true;
      if (p >= 0x1100 && p <= 0x1112 && c >= 0x1161 && c <= 0x1175) return true;           // Hangul L+V
      if (p >= 0xAC00 && p <= 0xD7A3 && (p - 0xAC00) % 28 == 0 && c >= 0x11A8 && c <= 0x11C2) return true;  // LV+T
    }
  }
  return false;
}

bool is_bidi(uint32_t c) {
  return (c >= 0x202A && c <= 0x202E) || (c >= 0x2066 && c <= 0x2069) || c == 0x200E || c == 0x200F || c == 0x061C;
}
bool is_zero_width(uint32_t c) {
  return c == 0x200B || c == 0x200C || c == 0x200D || c == 0x2060 || c == 0xFEFF || c == 0x180E || c == 0x00AD ||
         c == 0x034F || (c >= 0xFE00 && c <= 0xFE0F) || c == 0x2061 || c == 0x2062 || c == 0x2063 || c == 0x2064;
}
// 1 = Latin, 2 = Cyrillic, 4 = Greek
int script_of(uint32_t c) {
  if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == 0xAA || c == 0xBA || (c >= 0xC0 && c <= 0x24F && c != 0xD7 && c != 0xF7) ||
      (c >= 0x1E00 && c <= 0x1EFF) || (c >= 0x2C60 && c <= 0x2C7F) || (c >= 0xA720 && c <= 0xA7FF) || (c >= 0xFF21 && c <= 0xFF3A) ||
      (c >= 0xFF41 && c <= 0xFF5A) || (c >= 0x1D00 && c <= 0x1D2B))
    return 1;
  if ((c >= 0x400 && c <= 0x52F) || (c >= 0x1C80 && c <= 0x1C8F) || (c >= 0x2DE0 && c <= 0x2DFF) || (c >= 0xA640 && c <= 0xA69F)) return 2;
  if ((c >= 0x370 && c <= 0x3FF) || (c >= 0x1F00 && c <= 0x1FFF)) return 4;
  return 0;
}
}  // namespace

std::optional<std::string> homoglyph_reason(std::string_view label) {
  bool valid = true;
  auto cps = utf8_to_cps(label, &valid);
  if (!valid) return "label is not valid UTF-8";
  int scripts = 0;
  bool nonstd = false;
  for (uint32_t c : cps) {
    if (is_bidi(c)) return "label contains bidirectional control characters";
    if (is_zero_width(c)) return "label contains zero-width or invisible characters";
    if (c < 0x20 || (c >= 0x7F && c <= 0x9F)) nonstd = true;
    scripts |= script_of(c);
  }
  if (nonstd) return "label contains control characters";
  if (scripts & (scripts - 1)) return "label mixes Latin, Cyrillic and/or Greek letters";
  if (nfkc_changes(cps)) return "label changes under Unicode NFKC normalisation";
  return std::nullopt;
}

bool is_lookalike(const std::string& a, const std::string& b, unsigned prefix, unsigned suffix) {
  if (a == b || a.size() != 42 || b.size() != 42) return false;
  prefix = std::min(prefix, 40u);
  suffix = std::min(suffix, 40u);
  for (unsigned i = 0; i < prefix; ++i) if (a[2 + i] != b[2 + i]) return false;
  for (unsigned i = 0; i < suffix; ++i) if (a[41 - i] != b[41 - i]) return false;
  return true;
}

}  // namespace kernel
