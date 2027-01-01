# Reference implementation decisions

| Choice | Reason | Cost |
| --- | --- | --- |
| Isolated Python process | Reproduce wallet behavior independently | Separate dependency and test environment |
| Synthetic contacts | Exercise recipient lookup without personal data | Coverage depends on the fixture set |
| Explicit policy files | Inspect limits independently of model output | Changes require review and repeatable tests |

When behavior differs from the main client, compare the intended effect and refusal reason before comparing implementation details.
