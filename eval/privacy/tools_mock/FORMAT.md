# Mock tool responses

The fixture file maps stable target names to a category and synthetic value. The mock model consumes only these synthetic records. When adding a field, include one case where the value is needed for the task and one where it should remain local.

Regenerate deterministically with build_fixtures.py. Compare the resulting keys, category labels and expected outbound fields. Keep a missing field distinct from an empty string so that unsupported requests lead to clarification.
