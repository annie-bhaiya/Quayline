# Minimum context for payment planning

**Question.** Which user details are necessary to preserve intent across a clarification?

Generate synthetic conversations with two similar contacts, repeated transfers, corrections, mixed scripts and currency changes. Give each example a gold recipient reference, asset, amount and expected action or clarification. Split by contact family before generating variants.

Compare a fully local baseline, per-turn placeholders and session-scoped opaque references. A mock provider records the exact serialized request. Replace all real secrets with known synthetic markers. Use a fixed model revision, decoding parameters and seed list. Test both successful and unavailable privacy services.

Score exact matches, unnecessary clarification, wrong-recipient selection, marker exposure and p95 processing time. Count failures in the denominator. Report outcomes by language and input length. Check that references stop resolving after expiry and cannot cross sessions. Stop the run on unexpected outbound traffic. Promote no variant that exports a private marker, even if task accuracy improves.
