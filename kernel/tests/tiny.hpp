#pragma once
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <string>
#include <vector>

#include "kernel/kernel.hpp"

namespace tiny {
inline std::string str(const std::string& s) { return s; }
inline std::string str(const char* s) { return s; }
template <class T> std::string str(const T& v) { return std::to_string(v); }
inline int& fails() { static int f = 0; return f; }
inline int& passes() { static int p = 0; return p; }
inline std::vector<std::pair<std::string, std::function<void()>>>& registry() {
  static std::vector<std::pair<std::string, std::function<void()>>> r;
  return r;
}
struct Reg { Reg(const char* n, std::function<void()> f) { registry().emplace_back(n, std::move(f)); } };
inline int run() {
  for (auto& t : registry()) {
    int before = fails();
    try { t.second(); } catch (const std::exception& e) { ++fails(); printf("  EXCEPTION in %s: %s\n", t.first.c_str(), e.what()); }
    printf("%s %s\n", fails() == before ? "[ ok ]" : "[FAIL]", t.first.c_str());
  }
  printf("%zu tests, %d checks passed, %d failed\n", registry().size(), passes(), fails());
  return fails() ? 1 : 0;
}
}  // namespace tiny
#define TEST(name) static void name(); static tiny::Reg reg_##name(#name, name); static void name()
#define CHECK(c) do { if (c) ++tiny::passes(); else { ++tiny::fails(); printf("  CHECK failed %s:%d: %s\n", __FILE__, __LINE__, #c); } } while (0)
#define CHECK_EQ(a, b) do { auto _a = (a); auto _b = (b); if (_a == _b) ++tiny::passes(); else { ++tiny::fails(); \
  printf("  CHECK_EQ failed %s:%d: %s != %s\n    got:  %s\n    want: %s\n", __FILE__, __LINE__, #a, #b, tiny::str(_a).c_str(), tiny::str(_b).c_str()); } } while (0)
