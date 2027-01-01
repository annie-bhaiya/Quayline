cmake_minimum_required(VERSION 3.16)
project(policy_kernel LANGUAGES C CXX VERSION 1.0)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

option(KERNEL_FUZZ "Build the libFuzzer target (requires clang)" OFF)
option(KERNEL_TESTS "Build tests" ON)

find_package(OpenSSL REQUIRED)

add_library(kernel STATIC
  src/util.cpp src/rlp_tx.cpp src/jcs_approval.cpp src/unicode.cpp src/eip712_siwe.cpp
  src/policy.cpp src/decode.cpp src/check.cpp src/dispatch.cpp src/nft.cpp
  src/swap.cpp)
target_include_directories(kernel PUBLIC include third_party)
target_link_libraries(kernel PUBLIC OpenSSL::Crypto)
target_compile_options(kernel PRIVATE -Wall -Wextra -Wno-unused-parameter)

add_executable(policy-kernel src/main.cpp)
target_link_libraries(policy-kernel PRIVATE kernel)
target_compile_options(policy-kernel PRIVATE -Wall -Wextra)

# Replay driver: runs the same entry point as the libFuzzer target over a corpus + random/mutated inputs (g++ OK).
add_executable(fuzz_replay fuzz/fuzz_replay.cpp fuzz/fuzz_check.cpp)
target_compile_definitions(fuzz_replay PRIVATE KERNEL_FUZZ_REPLAY=1)
target_link_libraries(fuzz_replay PRIVATE kernel)

if(KERNEL_FUZZ)
  if(NOT CMAKE_CXX_COMPILER_ID MATCHES "Clang")
    message(FATAL_ERROR "KERNEL_FUZZ=ON requires clang: cmake -DCMAKE_CXX_COMPILER=clang++ -DCMAKE_C_COMPILER=clang -DKERNEL_FUZZ=ON")
  endif()
  add_executable(fuzz_check fuzz/fuzz_check.cpp)
  target_compile_options(fuzz_check PRIVATE -fsanitize=fuzzer,address -g -O1)
  target_link_options(fuzz_check PRIVATE -fsanitize=fuzzer,address)
  target_link_libraries(fuzz_check PRIVATE kernel)
endif()

if(KERNEL_TESTS)
  enable_testing()
  set(VECTORS_PATH "${CMAKE_CURRENT_SOURCE_DIR}/../contracts/vectors/approval_id.json")
  foreach(t primitives vectors rules section12 socket nft)
    add_executable(test_${t} tests/test_${t}.cpp)
    target_link_libraries(test_${t} PRIVATE kernel)
    target_compile_definitions(test_${t} PRIVATE VECTORS_PATH="${VECTORS_PATH}" REDEEM_PATH="${CMAKE_CURRENT_SOURCE_DIR}/tests/data/redeem_vector.json")
    add_test(NAME ${t} COMMAND test_${t} $<TARGET_FILE:policy-kernel>)
  endforeach()
  # V-047 token swaps
  add_executable(test_swap tests/test_swap.cpp)
  target_link_libraries(test_swap PRIVATE kernel)
  target_compile_definitions(test_swap PRIVATE VECTORS_PATH="${VECTORS_PATH}" CHAIN_PATH="${CMAKE_CURRENT_SOURCE_DIR}/../contracts/chain.json" SWAP_FIXTURE="${CMAKE_CURRENT_SOURCE_DIR}/tests/data/swap_calldata.json")
  add_test(NAME swap COMMAND test_swap)
  add_test(NAME fuzz_replay COMMAND fuzz_replay ${CMAKE_CURRENT_SOURCE_DIR}/fuzz/corpus 20000)
endif()
