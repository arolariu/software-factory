# Review: document schema contract, round 1

The documentation describes sibling discovery, the trusted-catalog boundary,
legacy fallback and reconciliation in the existing metadata batch. It
explicitly distinguishes the intended managed-removal contract from the
current publisher limitation; that implementation gap belongs to the skipped
publication piece, not this documentation change.

At the reviewed head, the preceding implementation session ran the focused
tests (126 passed), full tests (3,224 passed, 3 skipped), server and browser
coverage, `npm run check`, `npm run build`, and Mermaid parsing successfully.
Server and browser coverage exceeded all 95% thresholds with two workers.
An earlier Desktop CI attempt on a prior commit timed out in the metadata
interop test.

```json
{
  "schemaVersion": 2,
  "pieceId": "document-schema-contract",
  "round": 1,
  "headSha": "745c0f1c2687b1adec1851f528706dae8849d5f2",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Both branch layouts show work-items/schema.json and runs/schema.json; the metadata-sync design states the same-directory discovery rule."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "The storage and sync designs describe atomic reconciliation, no-op behavior, publish failure and legacy fallback, and disclose the current required-path removal limitation."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The repository sync sequence names schema reconciliation in the due metadata outbox batch and its bounded CAS commit."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "The preceding implementation session ran focused tests, npm test, npm run coverage, npm run check and npm run build on Node 24.22.3; all passed, with coverage using two workers."
    }
  ],
  "findings": []
}
```
