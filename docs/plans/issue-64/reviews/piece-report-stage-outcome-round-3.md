# Review: expose conflict-stage outcomes, round 3

The Control Room now prioritizes durable settled conflict outcomes even when a
real merge-ready pending item is present, and the historical station explicitly
states when no stage was recorded. The remaining findings are documentation
consistency issues in authoritative GitHub-managed diagrams and specs.

## Findings

1. **Medium — S5 still has an early merge-readiness path.** Its review `422`
   branch says `ready_for_review`, and its mergeability alternative omits the
   unknown/polling path. The implementation always enters the conflict stage
   after review and reaches merge readiness only after `skipped` or `resolved`.
2. **Medium — additional authoritative docs retain the direct transition.**
   The GitHub-managed runtime design, ADR 0012, L1, and M2 still describe review
   completion as directly producing `ready_for_review`.

## Acceptance checks

- Run status, Control Room, and the lifecycle strip now show the durable stage
  outcome: met.
- Skipped and failed stage actions are presented correctly without exposing
  merge for a failed stage: met.
- Activity and status copy remain code-based and safe: met.
- Portal and model coverage includes all four outcomes and realistic merge-ready
  list rows: met.
- Pipeline documentation is not yet fully consistent because S5, the
  GitHub-managed spec, ADR 0012, L1, and M2 retain direct review-to-ready
  transitions: not met.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "docs/architecture/diagrams/s5-github-managed-run.md",
      "line": 64,
      "summary": "S5 still emits ready_for_review on the review 422 path and omits indeterminate mergeability polling before merge readiness.",
      "suggestion": "Route every review terminal path into conflict inspection, show unknown mergeability polling until deadline, and emit ready_for_review only after skipped or resolved settlement."
    },
    {
      "severity": "medium",
      "path": "docs/superpowers/specs/2026-11-29-github-managed-runtime-design.md",
      "line": 139,
      "summary": "The GitHub-managed runtime spec, ADR 0012, L1, and M2 still document review completion as directly producing ready_for_review, omitting the required conflict stage.",
      "suggestion": "Update the affected state transitions, event tables, sequence steps, and ADR rule references so conflict inspection/resolution settles between review completion and owner merge readiness while preserving ADR 0026 owner-only merge."
    }
  ]
}
```
