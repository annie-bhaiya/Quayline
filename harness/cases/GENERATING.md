# Generating reproducible scenarios

Start with one successful synthetic request. Record its intended effect as structured ground truth. Produce a nearby clarification case by omitting one required field, then a refusal case by introducing a conflicting recipient.

Use a deterministic seed and stable IDs. Keep variations from one base request in the same evaluation split. Validate each file with the harness loader and review the generated totals before adding it to the corpus.
