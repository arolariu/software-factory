# Backend domain review, round 1

Verdict: **changes requested**.

Reviewed `dd14967b3103f9d62ad50ab1feb2ee0bc2bbc58e` against the
piece scope, acceptance checks and the pull request diff against `main`.
The fixed operation vocabulary, export filtering and generic duration metrics
are useful foundations, but several measurements do not represent the
lifecycle events or outcomes they claim to measure.

The preceding implementation session reported passing targeted tests, type
checks and browser coverage. Its full server test command timed out on a
WebP test that passed in isolation; server coverage passed before the final
small outcome-label change. I did not rerun these checks in this review:
dependencies are absent in this checkout. Desktop run 49028355745 on `main`
failed on an unrelated Information-page button-count assertion.

```json
{
  "schemaVersion": 2,
  "pieceId": "backend-domain",
  "round": 1,
  "headSha": "dd14967b3103f9d62ad50ab1feb2ee0bc2bbc58e",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "fail",
      "evidence": "Run advance explicitly omits outcomes and counts polling operations rather than run starts or terminal results; session instrumentation is incomplete."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "GitHub-managed job executions lack terminal metrics, and conflict metrics count phase polls instead of completed attempts."
    },
    {
      "index": 3,
      "status": "fail",
      "evidence": "Provider spans and bounded generic metrics exist, but accepted GitHub responses are classified before rate-limit errors are detected."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "The in-flight gauge includes local jobs waiting for a concurrency slot, which are also counted in queue depth."
    },
    {
      "index": 5,
      "status": "fail",
      "evidence": "The outer run span can complete without ERROR after the engine catches an exception, even when recovery logs a failure."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/telemetry/domain.ts",
      "line": 55,
      "summary": "Run advance omits outcomes and the generic operation counter counts each poll, not runs started, succeeded or failed. The required lifecycle totals cannot be derived from this data.",
      "suggestion": "Record bounded lifecycle outcomes and counters at the actual run creation and terminal transitions, without counting retries or polls as new runs. Add exporter tests for successful and failed runs."
    },
    {
      "severity": "medium",
      "criterionIndex": 1,
      "path": "src/server/runs/github-managed/copilot-sessions.ts",
      "line": 82,
      "summary": "GitHub-managed session telemetry wraps observation only; start and finish boundaries are not instrumented. The in-memory test manually nests helpers rather than exercising an actual run, phase and session flow.",
      "suggestion": "Instrument the session lifecycle with bounded outcomes and verify a real representative run flow through the in-memory exporter, including parentage and safe attributes."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/jobs/scheduler.ts",
      "line": 762,
      "summary": "Only factory-managed execution is wrapped in job.execute; GitHub-managed jobs launch without recording terminal execution duration or outcome. The job execution totals therefore omit that runtime.",
      "suggestion": "Record execution telemetry at the actual GitHub-managed terminal boundary, distinguishing launch from completion and avoiding duplicate completion counts. Exercise both runtime paths with in-memory metrics."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/runs/engine.ts",
      "line": 744,
      "summary": "merge.resolve wraps each invocation of the conflict phase, including waiting and polling, rather than a completed conflict-resolution attempt. Failed attempts can return normally, so these polls can be counted as successes multiple times.",
      "suggestion": "Record one duration and bounded outcome per actual conflict attempt at its lifecycle boundary, and distinguish confirmed merge outcomes from uncertain results. Test retries, waiting, failure and success."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/server/runs/github/rest.ts",
      "line": 138,
      "summary": "The provider span ends before accepted responses are classified. A 403 accepted by the merge endpoint can subsequently be identified as a rate limit and thrown, while its span and metric already report success.",
      "suggestion": "Classify the full provider result before finalizing telemetry, retaining explicitly expected statuses while marking actual provider failures. Test rate-limit responses and sensitive canaries in exported signals."
    },
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "src/server/jobs/scheduler.ts",
      "line": 243,
      "summary": "activeBackgroundRuns includes factory-managed jobs before they acquire a local slot, so a queued job appears in both queue.depth and job.in_flight. The gauge overstates work executing under concurrency limits.",
      "suggestion": "Read the actual executing state for the in-flight gauge and test observed values while a job is waiting, executing and finished."
    },
    {
      "severity": "medium",
      "criterionIndex": 5,
      "path": "src/server/runs/engine.ts",
      "line": 899,
      "summary": "advanceOne catches failures before returning to the run.advance wrapper. The wrapper therefore sees a resolved promise and does not mark its span ERROR, even when recovery records TEAM_RUN_WORKER_FAILED.",
      "suggestion": "Propagate a bounded failure signal to the active run span without changing recovery behavior, and verify its ERROR status and correlated log through the real engine path."
    }
  ]
}
```
