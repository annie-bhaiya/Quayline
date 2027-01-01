# Local document reader

Start at [the reader API](src/index.ts). QR parsing and invoice OCR produce candidate payment fields. The caller must verify their source, network, recipient and units before using them.

- **Plain text.** Validate supported payment-request syntax before resolving addresses.
- **Image.** Enforce size limits, decode locally and compare QR values with recognizable invoice fields.
- **Conflict.** Ask for clarification on multiple destinations, uncertain amounts or incompatible networks. Never choose a destination by visual prominence.

Use the image fixtures under `test/fixtures` for regression work. Run OCR benchmarks separately and record the engine, model files, machine and cold-start time. Keep private invoices out of the corpus.
