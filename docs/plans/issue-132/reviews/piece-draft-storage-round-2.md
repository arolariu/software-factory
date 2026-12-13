# Piece `draft-storage` review — round 2

The round-1 finding is fixed: `upsert` now validates attachment references before
the delete-on-empty path, and the regression test confirms that receipt-only
input leaves both the saved snapshot and its active batch unchanged. The
migration, owner/connection scoping, exact replacement, reference-only storage,
restart durability, cleanup behavior, and documentation all satisfy the
approved piece scope. No routes or portal behavior are introduced.

The requested migration and draft-store Vitest suites pass: 32 migration tests
and 6 store tests. There are no blocking findings.

```json
{
  "schemaVersion": 2,
  "pieceId": "draft-storage",
  "round": 2,
  "headSha": "ee9794ebb614393db9bdaa1e4693724424ec4645",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Migration 37 upgrades a v36 database, registers issue_composer_drafts in readiness, and its migration suite passes."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The (user_id, connection_id) primary key enforces one snapshot; every store operation and tested read/write is owner scoped."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Tests verify exact field and ordered receipt round-trips, replacement timestamps, createdAt preservation, and empty-save removal."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "The schema stores references only; the store validates an owned active batch and ordered confirmed receipts, including receipt-only rejection."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "The durability test closes and reopens factory.sqlite, recreates the store, and reads back the same snapshot."
    },
    {
      "index": 6,
      "status": "pass",
      "evidence": "data-model.md states repositories ownership, reference-only attachment storage, and deletion after submit, discard, or Start new."
    }
  ],
  "findings": []
}
```
