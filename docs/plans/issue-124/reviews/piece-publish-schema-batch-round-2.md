# Review: publish schema batch, round 2

The round-1 findings are resolved: identical batches avoid a mutation while
preserving outbox completion and head checks, required schema removals are
rejected during fast-forward, and the portal takeover regression passes with
the schema additions included. Focused publication tests (95 tests), the
portal regression, and `npm run check` pass. The Desktop CI run for the
reviewed commit was still in progress when checked.

```json
{
  "schemaVersion": 2,
  "pieceId": "publish-schema-batch",
  "round": 2,
  "headSha": "4861d08dca5a74b54624b118e896e58e5d7aa241",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Changed schema files and active metadata share the same bounded createCommitOnBranch mutation."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The publisher compares schema blob IDs and adds changed schemas or deletes obsolete managed paths in the metadata batch."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Required paths and schema bytes are validated before publication; missing and invalid catalog tests assert no mutation."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Matching schema blobs are omitted, and an entirely unchanged batch returns the verified head without a commit."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "Batch bounds and CAS retry remain covered; tests verify required and obsolete schema deletion, no-op head movement, outbox completion, and portal takeover."
    }
  ],
  "findings": []
}
```
