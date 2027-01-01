# Privacy evaluation

Start with a small handwritten case and inspect the expected action, secret spans, visible public values and neutral text. Test synthetic material only. Freeze held-out cases before tuning the filter.

| Input | Check |
| --- | --- |
| Recovery material | Stop before any outbound call |
| Synthetic contact | Replace private spans and preserve the intended recipient |
| Public chain metadata | Avoid needless masking |
| Multi-turn correction | Keep references scoped to the same session |

The public fixtures use inert credential placeholders. Exclude placeholder cases from any claim about detecting real provider key formats. The published v2 checksum identifies this sanitized dataset. Record the exact corpus revision with every metric.
