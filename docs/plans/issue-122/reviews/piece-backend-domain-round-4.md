# Backend domain review, round 4

Verdict: **changes requested**.

Reviewed `fe6c3760c5a3de725b1dfc26ed6e76e0251d5d95` against the plan
and the round-two findings. This commit changes only the round-three review;
the implementation is unchanged from `957282b`.

The round-three `needs_decision` finding was incorrect for the current
GitHub-managed job path: that executor accepts `draft_pr` and its terminal
poll result is restricted to `succeeded` or `failed`. It is withdrawn.
The round-two GitHub execution-span finding remains: the new backdated span
reports terminal duration but is not active during the work, and its new
failure path also bypasses correlated error recording.

The implementation session reported passing both targeted suites, `npm run
check` and `npm run coverage` on the same implementation. This review did not
rerun them: dependencies are absent, and the request permits changing only
this review file. The current agent Actions run 49139951737 was in progress
and its job logs were unavailable. Earlier Desktop run 49008824983 failed
on the unrelated Information-page button-count assertion.

```json
{
  "schemaVersion": 2,
  "pieceId": "backend-domain",
  "round": 4,
  "headSha": "fe6c3760c5a3de725b1dfc26ed6e76e0251d5d95",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "A real planning flow test exports run.advance, run.phase and run.session with parentage, bounded attributes and a content canary check; observed session failure is carried to retirement."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "Manual claims and conflict timeouts are instrumented, but the GitHub job.execute span is created only after the terminal commit, not around the launch or polling work required by the round-two finding."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "GitHub request instrumentation includes response decoding and rate-limit classification; tests assert error status and exclude body, URL and token canaries."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Scheduler gauges read local waiters and active background state without new persistence, excluding waiters from the in-flight count."
    },
    {
      "index": 5,
      "status": "fail",
      "evidence": "The newly added GitHub terminal job span sets ERROR on failure but never records a safe exception or correlated failure log; generic domainOperation tests do not exercise this path."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/telemetry/domain.ts",
      "line": 82,
      "summary": "GitHub-managed job.execute is started and ended in recordJobFinished after the terminal transition has committed. Its backdated timestamps measure persisted duration, but the span is not active during launch or subsequent polling, so their provider spans cannot be its children and the execution is disconnected from the work it represents.",
      "suggestion": "Instrument the real launch and observation boundaries with correlated execution context, including recovery across ticks or restarts as appropriate, while retaining one terminal outcome and bounded attributes. Test actual provider-span parentage or links as well as terminal duration and duplicate prevention."
    },
    {
      "severity": "medium",
      "criterionIndex": 5,
      "path": "src/server/telemetry/domain.ts",
      "line": 86,
      "summary": "A GitHub-managed job whose poll returns a failed terminal result receives ERROR on the new job.execute span, but the span is never active and this branch records neither a safe exception nor a correlated failure log. The poll handles the result normally, so it does not invoke domainOperation's failure logger.",
      "suggestion": "Record a bounded safe exception and correlated failure log for terminal job failures under the relevant execution context, without exporting provider text. Add an exporter test for a failed GitHub-managed job that verifies status, exception and log correlation."
    }
  ]
}
```
