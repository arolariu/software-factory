# Review: consume schema read, round 2

The round-1 finding is resolved: schema object keys may be reordered without
weakening catalog matching or changing array ordering. Hydration and
fast-forward retain local validation and the absent-schema fallback.

The focused tests (126 tests) and `npm run check` pass. The earlier Desktop
CI retry on a prior commit timed out in the metadata interop test.

```json
{
  "schemaVersion": 2,
  "pieceId": "consume-schema-read",
  "round": 2,
  "headSha": "67a61fc50cc3e4a583bfe06f156f1c696229016e",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Hydration compiles present sibling schemas and uses their validators for both metadata kinds. Reordered object keys are accepted, with parser and fast-forward regressions."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Absent schema entries leave existing local metadata parsers in use; focused legacy hydration and fast-forward tests pass."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Schema bytes are bounded, checked against the trusted local catalog and compiled before use; malformed and mismatched schemas are rejected and local validation remains the final boundary."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Hydration filters managed schema paths out of changed metadata and synced blob records; tests cover both namespaces."
    }
  ],
  "findings": []
}
```
