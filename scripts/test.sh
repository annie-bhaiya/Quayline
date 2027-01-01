#!/bin/sh
# Runs the vitest suite in two passes.
# The slow suites each start an anvil fork of public Sepolia (or run PaddleOCR over the bench corpus). Run in parallel with
# everything else they compete for the RPC and the CPU and hit their timeouts, so they run one file at a time after the rest.
# Extra arguments go to both passes (e.g. --reporter=verbose).
set -e

npx vitest run \
  --exclude '**/*.fork.test.ts' \
  --exclude '**/scheduler.daemon.test.ts' \
  --exclude '**/session-daemon/test/modeb.test.ts' \
  --exclude '**/simulator/test/simulator.test.ts' \
  --exclude '**/doc-reader/test/paddle.test.ts' \
  "$@"

npx vitest run --no-file-parallelism \
  fork.test scheduler.daemon session-daemon/test/modeb.test simulator/test/simulator.test doc-reader/test/paddle.test \
  "$@"
