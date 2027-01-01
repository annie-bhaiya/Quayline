# HTTP compatibility notes

Use JSON objects for nonempty request bodies. The server rejects arrays, null, malformed UTF-8 and invalid JSON with 400. A non-JSON media type gets 415. Ordinary JSON requests have a 4,000,000-byte limit. Document upload has separate binary and text limits.

After changing an endpoint, compare its window scope, method, payload and failure response with the [HTTP reference](../../contracts/http-api.md). Add a boundary test to the handler suite and a client test for the recovery message.
