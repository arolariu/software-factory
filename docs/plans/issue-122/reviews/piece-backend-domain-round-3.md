# Backend domain review, round 3

Verdict: **changes requested**.

Reviewed `957282ba2922b52d9e6ad4ba7d293dd413b5c924` against the
backend-domain scope, acceptance checks and the round-two findings. The
implementation addresses the prior lifecycle, provider-boundary and exporter
test gaps. One terminal job outcome is still incorrectly reported as a failed
execution span for GitHub-managed jobs.

The implementation session verified the required targeted tests, `npm run
check`, the full server test suite and `npm run coverage` (3,228 server tests
and 1,096 browser tests). This review checkout has no `node_modules`, so a
targeted test rerun could not start because Vitest was unavailable. The current
GitHub Actions agent run 49110873903 was still in progress, and its job logs
were not yet available. Logs for the earlier Desktop run 49008824983 confirm
its failure was the unrelated Information-page button-count assertion in
`src/web/AppShell.test.ts:144` (expected 18 buttons, found 31).

```json
{
  "schemaVersion": 2,
  "pieceId": "backend-domain",
  "round": 3,
  "headSha": "957282ba2922b52d9e6ad4ba7d293dd413b5c924",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "The in-memory exporter test advances a real run through planning and asserts run.advance → run.phase → run.session parentage, outcomes and absence of a sensitive canary."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "Manual scheduling is wrapped once across request replay, GitHub-managed terminal execution emits one span with the persisted duration across repeated ticks, and conflict timeout records after its transaction. However, recordJobFinished maps needs_decision to operation.outcome=failure and ERROR for GitHub-managed executions, while the factory-managed execution span reports that same expected terminal result as success."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "GitHub fetch, response-body reading, JSON decoding and validation are within provider.github.request; malformed-body and rate-limit tests assert failure status without exporting response content, URLs or token canaries."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "The scheduler gauge continues to report queue depth and in-flight work from existing runtime state, subtracting local waiters from activeBackgroundRuns without persistence."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "domainOperation records ERROR and a safe failure for thrown or classified failures, and the exporter tests verify correlated safe failure logs and recovered run-span failure status."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/telemetry/domain.ts",
      "line": 84,
      "summary": "GitHub-managed terminal jobs with outcome needs_decision are marked as operation.outcome=failure and receive ERROR status. needs_decision is a valid terminal outcome when a successful draft_issues execution produced drafts awaiting owner review; factory-managed job.execute leaves this same result as success, so equivalent work is classified inconsistently.",
      "suggestion": "Treat needs_decision as a non-error execution outcome while retaining job.outcome=needs_decision on the span and metrics. Add a regression asserting parity between GitHub-managed and factory-managed terminal classification."
    }
  ]
}
```
