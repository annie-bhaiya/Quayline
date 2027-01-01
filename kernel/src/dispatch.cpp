#include "kernel/kernel.hpp"

namespace kernel {

namespace {
json err(const json& id, const std::string& code, const std::string& msg) {
  return json{{"id", id}, {"error", {{"code", code}, {"message", msg}}}};
}
// Cheap pre-scan so the recursive parts never see pathological nesting.
bool too_deep(const std::string& s, int limit) {
  int depth = 0;
  bool inStr = false, esc = false;
  for (char c : s) {
    if (inStr) {
      if (esc) esc = false;
      else if (c == '\\') esc = true;
      else if (c == '"') inStr = false;
    } else if (c == '"') inStr = true;
    else if (c == '[' || c == '{') { if (++depth > limit) return true; }
    else if (c == ']' || c == '}') --depth;
  }
  return false;
}
}  // namespace

std::string handle_request_line(const std::string& line) {
  json id = nullptr;
  json out;
  try {
    if (too_deep(line, 48)) return err(id, "PARSE_ERROR", "nesting too deep").dump(-1, ' ', false, json::error_handler_t::replace);
    json req = json::parse(line, nullptr, false);
    if (req.is_discarded()) return err(id, "PARSE_ERROR", "invalid JSON").dump();
    if (!req.is_object()) return err(id, "BAD_REQUEST", "request must be an object").dump();
    if (req.contains("id") && (req["id"].is_number_integer() || req["id"].is_string())) id = req["id"];
    if (!req.contains("method") || !req["method"].is_string()) return err(id, "BAD_REQUEST", "method required").dump();
    const std::string m = req["method"].get<std::string>();
    json params = req.contains("params") ? req["params"] : json::object();
    if (!params.is_object()) return err(id, "BAD_REQUEST", "params must be an object").dump();
    json res;
    if (m == "ping") res = method_ping(params);
    else if (m == "build") res = method_build(params);
    else if (m == "check") res = method_check(params);
    else if (m == "approvalId") res = method_approval_id(params);
    else if (m == "verify") res = method_verify(params);
    else if (m == "decode") res = method_decode(params);
    else if (m == "checkRedemption") res = method_check_redemption(params);
    else return err(id, "UNKNOWN_METHOD", "unknown method").dump();
    out = json{{"id", id}, {"result", res}};
  } catch (const KernelError& e) {
    out = err(id, e.code, e.what());
  } catch (const json::exception& e) {
    out = err(id, "BAD_REQUEST", std::string("malformed field: ") + e.what());
  } catch (const std::exception& e) {
    out = err(id, "INTERNAL", e.what());
  } catch (...) {
    out = err(id, "INTERNAL", "unexpected failure");
  }
  try {
    return out.dump(-1, ' ', false, json::error_handler_t::replace);
  } catch (...) {
    return R"({"id":null,"error":{"code":"INTERNAL","message":"serialisation failure"}})";
  }
}

}  // namespace kernel
