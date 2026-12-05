# Review: expose conflict-stage outcomes

The reporting piece adds a conflict-stage DTO, Control Room projection, six
station Run detail, resolver usage reporting, safe code-based failure copy,
and architecture/spec updates. The primary Run detail view exposes the stage
as intended, and merge-ready actions remain state-gated.

## Findings

1. **Medium — the Control Room omits the durable outcome.** Runs and Overview
   receive `conflictStage`, but their displayed status derives only from the
   current run state and pending items. Once a run reaches `ready_for_review`,
   `skipped` and `resolved` are no longer visible in those lists.
2. **Medium — historical runs look as though an unrecorded stage completed.**
   A completed run with no conflict-stage record gets a done Resolve conflicts
   station whose fact says `after review`, which misrepresents history.
3. **Medium — sequence diagrams still show the old ordering.** S5 transitions
   from review directly to merge readiness and omits the conditional resolution
   stage; M1's explanatory text has the same mismatch.

## Acceptance checks

- Run detail shows the stage, but Control Room list/status reporting does not
  yet preserve skipped/resolved outcomes.
- Failed runs do not expose a merge-ready action; skipped runs are visible on
  the detail station but not throughout Control Room.
- Safe, fixed code-based copy is used for resolver failures; raw task error text
  is no longer added to the conflict activity path.
- Portal/model tests cover the detail station states and resolver usage, but
  not Control Room durable-outcome display.
- Specs and part of the architecture were updated, while S5 and M1 still
  describe the pre-change sequence.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/RunsPage.svelte",
      "line": 118,
      "summary": "Runs and Overview status rendering ignores the projected conflictStage, so skipped and resolved outcomes disappear as soon as a run reaches ready_for_review.",
      "suggestion": "Include durable conflict-stage outcomes in the Control Room stage/status text and add tests for skipped, resolved, running, and failed list rows."
    },
    {
      "severity": "medium",
      "path": "src/web/runs/run-detail-model.ts",
      "line": 149,
      "summary": "Completed runs with no conflict-stage record are marked done for Resolve conflicts while the fact says after review, presenting an unrecorded historical stage as completed.",
      "suggestion": "Show an explicit legacy/not-recorded state for absent stage history on completed runs while preserving normal done states for skipped or resolved records."
    },
    {
      "severity": "medium",
      "path": "docs/architecture/diagrams/s5-github-managed-run.md",
      "line": 64,
      "summary": "The GitHub-managed sequence still goes directly from review to ready_for_review and omits conditional conflict resolution and revalidation.",
      "suggestion": "Update S5 and M1 to show Resolve conflicts between Review and ready_for_review, including skipped, resolved, running, timeout and failure paths while retaining owner-only merge per ADR 0026."
    }
  ]
}
```
