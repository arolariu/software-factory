# Review: github-issue-effects, round 1

## Scope

This review checks the durable issue-effect seam, GitHub provider capability and mutation behavior, status-label replacement, close and duplicate handling, reconciliation, Azure DevOps unavailability, migration, and data-model documentation.

## Findings

### Synchronized rows never expose issue-write capability

The provider derives effective `issues: write` capability for mutations, but synchronized GitHub issue rows always carry the generic unavailable triage capability. The UI therefore has no row-level signal that actions are available even when the installation can mutate issues. Capability must be attached while producing an authoritative issue list, while the server must still recheck it before a write.

### Duplicate-of recovery cannot complete a partial close

When the marked duplicate comment succeeds but the close response is lost or refused, reconciliation recognizes the marker but leaves the effect uncertain because the issue remains open. Repeating the request only reconciles back to the same open-plus-comment state, so the missing close can never be completed safely. Reconciliation needs a representation of the confirmed comment stage and must perform only the missing close after verifying the marker.

### Concurrent request IDs can return an in-flight non-receipt

An idempotent request repeated while the original is in flight finds the existing effect, but does not wait or return a defined pending receipt. It reaches the claim step, cannot transition an already in-flight row, and returns that intermediate record. The service must coalesce concurrent requests onto the active operation or expose an explicit pending result that callers cannot mistake for a completed write.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/repositories/github.ts",
      "line": 103,
      "summary": "GitHub issue rows always hard-code the triage capability as unavailable, even when the matching installation has issues: write permission.",
      "suggestion": "Resolve issueActionCapability during an authoritative GitHub issue read and attach that capability to each returned row, while retaining the pre-write capability check."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/github.ts",
      "line": 291,
      "summary": "A confirmed duplicate marker with an open issue reconciles as unknown forever, so a lost or failed close can never be completed after partial success.",
      "suggestion": "Persist and reconcile the comment-confirmed stage, then apply only the missing close after verifying the effect marker; never replay the whole duplicate action."
    },
    {
      "severity": "medium",
      "path": "src/server/repositories/issue-effects.ts",
      "line": 94,
      "summary": "A concurrent submission with the same request ID can return the existing in-flight effect without a completed receipt or a defined pending result.",
      "suggestion": "Coalesce concurrent callers onto the active operation, or return a typed pending receipt and prevent the endpoint from treating in_flight as a confirmed result."
    }
  ]
}
```
