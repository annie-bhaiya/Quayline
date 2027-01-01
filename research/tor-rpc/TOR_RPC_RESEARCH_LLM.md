# Does transport choice change what an observer can infer?

Define three observers separately. The local gateway sees the incoming request. The network intermediary sees connection metadata. The RPC provider sees the method and parameters it serves. Decide in advance which observation each experiment measures.

Compare repeated synthetic reads over direct and relayed connections. Hold the provider, block, method and timeout constant. Control for cache warming and rate limits. Measure median latency, tail latency and request completion over repeated trials.

Disconnect the configured relay in a controlled local environment. Verify whether the caller reports an unavailable path or silently changes routes. Do not use latency alone as evidence of privacy. Document any identifiers visible in both conditions.
