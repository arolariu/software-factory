# Review: consume schema read, round 1

Changes are requested because an equivalent published schema is rejected when
its JSON object members are reordered. This blocks hydration and fast-forward
even though the schema's validation meaning has not changed.

The focused tests (121 tests) and `npm run check` pass. A direct check of both
catalog schemas confirmed that reversing their top-level object keys causes
the trusted schema parser to reject them. The earlier Desktop CI retry failed
on a metadata interop test timeout.

```json
{
  "schemaVersion": 2,
  "pieceId": "consume-schema-read",
  "round": 1,
  "headSha": "8ccdc6b697e2eabc5ac97e468bd4c1a7dee53ae3",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "fail",
      "evidence": "Hydration rejects a valid catalog-equivalent schema when JSON object keys are reordered, before it can validate either metadata kind."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Absent schema entries leave the existing local metadata parsers in use; focused legacy-branch hydration and fast-forward tests pass."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Schema bytes are bounded and checked against the local catalog before use, and local metadata validation remains the final boundary."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Hydration excludes reserved schema paths from changed metadata and synced blob records; tests cover both namespaces."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/repositories/metadata-sync.ts",
      "line": 348,
      "summary": "Hydration rejects semantically identical published schemas when JSON object members are reordered.",
      "suggestion": "Compare parsed schema structures independent of object-key order before compiling, while retaining strict trusted-catalog matching and array ordering. Add hydration and fast-forward regressions for reordered top-level and nested property keys."
    }
  ]
}
```
