// V-047 token swaps (kernel/src/swap.cpp). check.cpp calls these for action "swap".
#pragma once
#include "internal.hpp"

namespace kernel {

/** Pinned Uniswap v3 deployment of one chain (lowercase addresses). */
struct SwapChain { uint64_t chainId; std::string router, factory, weth, initCodeHash; };
const SwapChain* swap_chain(uint64_t chainId);           // nullptr = no swaps on that chain
std::string uniswap_pool(const SwapChain& c, const std::string& tokenA, const std::string& tokenB, uint64_t fee);  // CREATE2
Tx build_swap_tx(const Intent& in, const json& intentJson);  // to / value / data of the template (no gas, nonce, fees)
json method_build_swap(const json& params, const Intent& in);
Verdict check_swap(const json& params, const Intent& in, const Policy& pol, uint64_t now);

}  // namespace kernel
