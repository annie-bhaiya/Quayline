# Coverage register

Use nfCategories.ts to enumerate feature groups. Match each group to a fixture and the assertion that establishes its outcome. List the requirements for images, model access and transport separately.

| Coverage state | Meaning |
| --- | --- |
| Defined | A scenario and expected decision exist |
| Exercised | A run recorded a decision and evidence |
| Unavailable | A dependency prevented the assertion |
| Regression | An observed decision differed from the expected one |

A group remains unverified until its actual run record is available.
