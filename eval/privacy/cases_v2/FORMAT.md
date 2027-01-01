# Case file contract

Each YAML document contains a cases list. Choose a stable id, a set and a web3_category. Put the exact synthetic request in text. Set expect to PASS or BLOCK. Use pii for typed sensitive spans, secret for synthetic stop conditions, keep for text that must survive and neutral for unscored context.

Check that every annotated span occurs in text. Reject duplicate IDs and contradictory labels. Preserve UTF-8 and LF endings for digest verification. A held-out set is immutable within a study. Changes require a separately identified baseline.
