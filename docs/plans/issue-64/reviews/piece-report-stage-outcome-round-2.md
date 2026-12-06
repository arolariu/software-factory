# Review: expose conflict-stage outcomes, round 2

The historical station is now explicit for runs that predate conflict-stage
history, and the diagrams include the conditional pre-merge stage. The
Control Room status helper was added, but it is still hidden by the merge-ready
pending item ordering. S5 also overstates which resolver failures are terminal.

## Findings

1. **Medium — pending merge items hide settled outcomes.** Both Runs and
   Overview return the first pending-item label before consulting
   `conflictStage`. A real `ready_for_review` row always has a `merge_ready`
   item, so users still see “Ready to merge” rather than “Conflicts skipped”
   or “Conflicts resolved.”
2. **Medium — the sequence diagram makes retryable failures terminal.** S5
   sends refusal, missing ancestry, markers, and failed checks directly to
   `needs_attention`. The implementation retries those outcomes while attempts
   remain and becomes attention only at exhaustion or an explicitly terminal
   timeout/scan/capability condition.

## Acceptance checks

- Run detail and lifecycle output show the durable stage, but Runs/Overview
  still omit settled outcomes on realistic merge-ready DTOs.
- Failed stages remain merge-action gated; skipped/resolved text is visible in
  the helper but still masked by the pending merge decision.
- Safe conflict failure copy remains fixed and token/provider-error free.
- Portal/model tests cover the detail states, but the list test currently uses
  a DTO without the server-generated merge-ready pending item.
- Most docs now match the ordering, but S5 still misstates retry versus terminal
  failure behavior.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/web/runs/RunsPage.svelte",
      "line": 118,
      "summary": "Runs and Overview return the merge_ready pending-item label before durable conflictStage text, so realistic ready_for_review rows hide skipped or resolved outcomes.",
      "suggestion": "Render settled conflict-stage text before or alongside the merge-ready decision in both Control Room views and add a test with the server-realistic pending item present."
    },
    {
      "severity": "medium",
      "path": "docs/architecture/diagrams/s5-github-managed-run.md",
      "line": 84,
      "summary": "S5 sends retryable resolver refusal, ancestry, marker, and check failures directly to needs_attention even though the implementation retries while attempts remain.",
      "suggestion": "Diagram retryable validation/refusal outcomes returning to the bounded attempt loop and reserve needs_attention for exhaustion, timeout, incomplete evidence, or terminal capability/approval conditions."
    }
  ]
}
```
