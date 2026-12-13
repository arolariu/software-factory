# Review: define schema artifacts, round 1

The piece is narrowly scoped to the four shared paths named by the plan, and
the existing work-item and run payload schemas are unchanged. The canonical
paths, deterministic bytes, source equivalence, size caps and reserved-path
classification are covered by focused tests. The verification commands pass
on commit `c79638c4d7d2f074079de86998f17cbc4da662a3`.

One blocking validation gap remains: `TypeBox`'s `Compile` creates a value
validator but does not verify that a plain object is a valid JSON Schema
document. That means an invalid source definition can still be serialized and
published because the subsequent exact source comparison succeeds. This fails
the requirement to reject an invalid catalog entry clearly. A JSON Schema
meta-validation step, rather than `Compile` alone, is needed before materialized
artifacts are returned.

No non-blocking findings or scope deviations were found.

```json
{
  "schemaVersion": 2,
  "pieceId": "define-schema-artifacts",
  "round": 1,
  "headSha": "c79638c4d7d2f074079de86998f17cbc4da662a3",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Verified each TypeBox definition maps once to work-items/schema.json or runs/schema.json and the catalog exposes exactly those two paths."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Focused tests prove repeated byte identity, valid parsed JSON, TypeBox source equivalence, and equivalent acceptance of valid and invalid payload samples."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Both schema paths are recognized explicitly, rejected by assertArtifactPath, and runs/schema.json is rejected as a run snapshot id."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "Syntax and oversized bytes fail clearly, but Compile accepts invalid JSON Schema keywords and constraints, so an invalid source catalog entry can pass materialization."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "src/shared/branch-metadata.ts",
      "line": 465,
      "summary": "Compile is treated as JSON Schema meta-validation even though it accepts structurally invalid schemas.",
      "suggestion": "Validate parsed and source definitions against the supported JSON Schema meta-schema before compilation and exact source comparison; convert meta-validation failure into a clear catalog-entry TypeError."
    }
  ]
}
```
