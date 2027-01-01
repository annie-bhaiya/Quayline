// libFuzzer entry (build with clang: -DKERNEL_FUZZ=ON). Feeds arbitrary bytes to the JSON request dispatcher.
#include <cstddef>
#include <cstdint>
#include <string>

#include "kernel/kernel.hpp"

extern "C" int LLVMFuzzerTestOneInput(const uint8_t* data, size_t size) {
  if (size > (1u << 20)) return 0;
  std::string line(reinterpret_cast<const char*>(data), size);
  // The server splits on '\n'; a request line never contains one.
  for (auto& c : line) if (c == '\n') c = ' ';
  std::string out = kernel::handle_request_line(line);
  if (out.empty() || out.front() != '{') __builtin_trap();  // every reply must be a JSON object
  return 0;
}
