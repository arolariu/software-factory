# Review: publish schema batch, round 1

The piece publishes changed schemas alongside metadata in one bounded CAS
mutation and validates the required catalog before dispatch. The focused
publication tests (92 tests) and `npm run check` pass.

Changes are requested for three issues: identical publication inputs still
reach the commit mutation; fast-forward accepts deletion of a required schema
even from an unverified commit; and the existing portal integration test fails
because its commit assertion does not account for schema additions.

The Desktop CI run `48991808853` also reported a timeout in the WebP
validation test; its relationship to this piece is not established.

```json
{
  "schemaVersion": 2,
  "pieceId": "publish-schema-batch",
  "round": 1,
  "headSha": "ca05940e90aa84c88173f899a5054b3e6bbd6483",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Changed schema additions and metadata are submitted together through one createCommitOnBranch mutation."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The publisher compares desired schema blob IDs and adds changed files or deletes obsolete registered paths in the metadata mutation."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "Both the outbox and publisher validate required catalog paths and schema bytes before the branch write."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "Identical metadata is always added to the mutation, even when both metadata and schemas already match the branch."
    },
    {
      "index": 5,
      "status": "fail",
      "evidence": "Fast-forward accepts deletion of required schemas without provenance or catalog checks, and the portal integration test fails on the changed commit contents."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "src/server/repositories/artifact-github.ts",
      "line": 3521,
      "summary": "Identical publication inputs still dispatch a commit mutation.",
      "suggestion": "Compare metadata blob IDs with the current CAS head as well as schema IDs. If no additions or deletions remain, return the existing head without dispatching a mutation, while preserving outbox completion and CAS behavior. Add a regression for repeated identical publication."
    },
    {
      "severity": "medium",
      "criterionIndex": 5,
      "path": "src/server/repositories/artifact-github.ts",
      "line": 1396,
      "summary": "Fast-forward accepts removal of a required schema even when the commit is not owner-verified.",
      "suggestion": "Distinguish intentional removal of obsolete managed paths from deletion of a required catalog entry. Preserve drift protection for required schemas, including the unverified-commit fallback, and test required and obsolete deletions separately."
    },
    {
      "severity": "medium",
      "criterionIndex": 5,
      "path": "src/server/identity/portal.test.ts",
      "line": 4189,
      "summary": "The portal takeover integration test fails because it expects one added file but the mutation now includes two schema files.",
      "suggestion": "Update the integration fixture and assertions to verify the metadata and schema additions in the same mutation while retaining the takeover and idempotent replay checks. Obtain permission to change this file if the piece target-path restriction still applies."
    }
  ]
}
```
