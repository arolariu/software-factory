# Backend domain review, round 2

Verdict: **changes requested**.

Reviewed `3b4b762c40cb72a66ae7a2f3ed3f0b6605d1fd9f` against the backend-domain
scope, acceptance checks and the round-one findings. Run lifecycle counters,
bounded attributes, provider rate-limit classification, recovered-run failure
status and scheduler gauge accounting have improved. Several terminal and
manual execution paths still bypass or misreport telemetry, and the exporter
test does not exercise an actual run flow.

Local verification on this commit passed `npm run check` and `npm run coverage`
(3,225 server tests and 1,096 browser tests). The current GitHub Actions run
49108399708 was still in progress when reviewed, and its job logs were not yet
available. The earlier Desktop run 49008824983, on commit
`500bb4280478ed1f66780fe7dae807b64ca314d2`, failed only at the unrelated
Information-page assertion in `src/web/AppShell.test.ts:144` (expected 18
buttons, found 31).

```json
{
  "schemaVersion": 2,
  "pieceId": "backend-domain",
  "round": 2,
  "headSha": "3b4b762c40cb72a66ae7a2f3ed3f0b6605d1fd9f",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "fail",
      "evidence": "The production run path nests run.advance, run.phase and run.session spans, but the in-memory exporter test manually nests domainOperation helpers and does not exercise an actual run flow."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "Automatic claims and factory-managed execution are instrumented, but manual claims omit job.schedule, GitHub-managed launches omit job.execute, and deadline-expired conflict attempts omit their terminal metrics."
    },
    {
      "index": 3,
      "status": "fail",
      "evidence": "The provider span ends after fetching and status classification; response-body read and JSON decoding errors are raised after the span has recorded success."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "The in-flight gauge subtracts local waiters from activeBackgroundRuns, keeping queued work out of the executing count without adding persistence."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "domainOperation records ERROR and a safe failure for thrown or classified failures, and markActiveDomainFailure propagates recovered worker failures to the active span."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/telemetry/domain.test.ts",
      "line": 73,
      "summary": "The exporter regression constructs run.advance, run.phase and run.session spans by manually nesting domainOperation calls; it does not exercise a real engine/phase/session flow or establish that the production call path preserves the expected parentage and bounded attributes.",
      "suggestion": "Add an in-memory exporter test that advances a representative run through a phase and session observation, and assert the emitted span names, parent relationships, outcomes and safe attributes."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/jobs/scheduler.ts",
      "line": 1189,
      "summary": "Manual runNow claims call commitSlotClaim directly, unlike automatic claims wrapped in job.schedule at line 1064, so manual job scheduling has no duration, outcome or failure telemetry.",
      "suggestion": "Instrument the manual claim boundary with the same bounded job scheduling operation, preserving request idempotency."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/jobs/scheduler.ts",
      "line": 766,
      "summary": "GitHub-managed jobs are dispatched to launchAndRecordGitHubRun without a job.execute span; the only job.execute span wraps factoryManaged.execute at line 686. Terminal counters do not provide the required span-level execution outcome and duration for the GitHub-managed path.",
      "suggestion": "Wrap the GitHub-managed launch/observation lifecycle at its actual boundary and ensure its terminal result is represented once without recording sensitive provider data."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/runs/engine.ts",
      "line": 814,
      "summary": "expireConflict completes the active conflict attempt as failed on deadline, but unlike concludeAttempt it never records the conflict-attempt counter or duration. Timed-out attempts are therefore absent from conflict telemetry.",
      "suggestion": "Record the failed attempt and elapsed duration after the timeout transaction commits, using the same persisted-attempt guard as other conflict completion paths."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/server/runs/github/rest.ts",
      "line": 159,
      "summary": "The provider span ends when fetcher returns. Response.text and JSON.parse run afterward, so body-read or malformed-JSON failures throw invalid() while the span and latency metric remain successful.",
      "suggestion": "Keep safe response decoding and validation inside the provider operation boundary so failures are recorded without exporting body content."
    },
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/runs/github-managed/mentions.ts",
      "line": 32,
      "summary": "A not-taken-up session returns kind=failed while providerState and turnEndedAt remain null; retirement then labels its single finished counter as cancelled. The counter is no longer duplicated, but the failure outcome is inaccurate.",
      "suggestion": "Carry the observed terminal outcome to the retirement boundary without persisting it in business session state, and count the session exactly once as failed."
    }
  ]
}
```
