# Piece `draft-storage` review — round 1

The migration, ownership model, durability behavior, bounded persistence, and data-model documentation are implemented within the piece's scope. However, `upsert` checks whether the draft is empty before validating attachment references. Consequently, an input containing only receipt IDs and no batch ID is accepted as an empty save, deletes an existing snapshot, and abandons its active batch instead of rejecting the invalid attachment reference. This is a blocking medium defect in the attachment-validation boundary.

The requested migration and draft-store Vitest suites both pass; neither covers this receipt-only malformed-input path.

```json
{
  "schemaVersion": 2,
  "pieceId": "draft-storage",
  "round": 1,
  "headSha": "5796624adc6c97f5196dbf7bf351b985d4b5bcdd",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Migration 37 creates and readiness recognizes issue_composer_drafts; the v36 upgrade test passes, as does the migration suite."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The (user_id, connection_id) primary key enforces one row, and store reads/writes are owner and active-connection scoped."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Store tests verify exact field and receipt ordering round-trips, timestamp behavior, replacement, and empty-save removal."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "The table stores only reference fields, but receipt-only input without a batch bypasses attachment validation and is treated as an empty save."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "The durability test closes and reopens factory.sqlite, recreates the store, and reads back the same snapshot."
    },
    {
      "index": 6,
      "status": "pass",
      "evidence": "The data-model reference states repositories ownership, reference-only attachment storage, and deletion retention."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "src/server/repositories/issue-drafts.ts",
      "line": 232,
      "summary": "Receipt-only invalid input is classified as empty and deletes the current draft before attachment references are validated.",
      "suggestion": "Validate attachment references before the empty-draft cleanup path, and add a regression test asserting receipt IDs without a batch reject without changing the row or batch."
    }
  ]
}
```
