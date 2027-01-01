// g++-buildable stand-in for libFuzzer: replays a seed corpus, then N random + mutated inputs through the same
// LLVMFuzzerTestOneInput entry. Real coverage-guided fuzzing needs clang (-DKERNEL_FUZZ=ON).
#include <dirent.h>

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iterator>
#include <random>
#include <string>
#include <vector>

extern "C" int LLVMFuzzerTestOneInput(const uint8_t*, size_t);

int main(int argc, char** argv) {
  std::string dir = argc > 1 ? argv[1] : "";
  long iters = argc > 2 ? atol(argv[2]) : 200000;
  std::vector<std::string> seeds;
  if (!dir.empty()) {
    if (DIR* d = opendir(dir.c_str())) {
      while (dirent* e = readdir(d)) {
        if (e->d_name[0] == '.') continue;
        std::ifstream f(dir + "/" + e->d_name, std::ios::binary);
        seeds.emplace_back(std::istreambuf_iterator<char>(f), std::istreambuf_iterator<char>());
      }
      closedir(d);
    }
  }
  for (auto& s : seeds) LLVMFuzzerTestOneInput(reinterpret_cast<const uint8_t*>(s.data()), s.size());
  std::mt19937_64 rng(0xA11CE5);
  static const char* tokens[] = {"{", "}", "[", "]", "\"", "\\", ",", ":", "null", "true", "9999999999999999999999", "1e400", "-0", "0x",
                                 "\\ud800", "\\u0000", "\"method\":\"check\"", "\"params\":", "\"id\":1", "\"intent\":", "\"tx\":", "\"simDiff\":"};
  long ran = 0;
  for (long i = 0; i < iters; ++i) {
    std::string in;
    int mode = static_cast<int>(rng() % 3);
    if (mode == 0 || seeds.empty()) {  // pure random bytes / token soup
      size_t n = rng() % 256;
      for (size_t k = 0; k < n; ++k) {
        if (rng() % 4 == 0) in += tokens[rng() % (sizeof tokens / sizeof *tokens)];
        else in.push_back(static_cast<char>(rng()));
      }
    } else {  // mutate a seed
      in = seeds[rng() % seeds.size()];
      int muts = 1 + static_cast<int>(rng() % 6);
      for (int m = 0; m < muts && !in.empty(); ++m) {
        size_t p = rng() % in.size();
        switch (rng() % 5) {
          case 0: in[p] = static_cast<char>(rng()); break;
          case 1: in.erase(p, 1 + rng() % 8); break;
          case 2: in.insert(p, tokens[rng() % (sizeof tokens / sizeof *tokens)]); break;
          case 3: in.insert(p, in.substr(rng() % in.size(), rng() % 32)); break;
          default: in[p] = "0123456789abcdefx\"{}[]"[rng() % 22]; break;
        }
      }
    }
    LLVMFuzzerTestOneInput(reinterpret_cast<const uint8_t*>(in.data()), in.size());
    ++ran;
  }
  printf("fuzz_replay: %zu seeds + %ld generated inputs, no crash\n", seeds.size(), ran);
  return 0;
}
