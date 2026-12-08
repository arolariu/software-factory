# Review: Index issue snapshots by the three derived views

The implementation accepts `archived` in the issue query and uses the shared
classifier when saving work-item rows. The original issue payload and binary
state are preserved, while the existing snapshot query and cursor scope select
the requested indexed view.

Focused Sync tests verify that closed `not_planned` rows appear only in
Archived, rows without a close reason remain in Closed, and later Sync moves
archived issues to Open when reopened or to Closed when reclassified. The API
route test covers all three accepted query values. Existing tests continue to
cover paging, cursor invalidation, stale retention and provider failures.

The change stays within this piece and does not add UI or a migration.

```json
{
  "verdict": "approve",
  "findings": []
}
```
