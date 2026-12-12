# Backend logging review, round 2

Verdict: **changes requested**.

Reviewed `7d155893968d0ff90b078cd5cce4dc2daec5a10a` against the
pull request's `main` base, the piece acceptance checks and the round-one
findings. The desktop supervisor now explicitly forwards the supported log
configuration and its filter test preserves the unrelated-credential denial.
The other seven round-one findings remain. Desktop quality
[run 49004530969](https://github.com/arolariu/software-factory/actions/runs/49004530969)
still fails on migrated logging assertions; the preceding local full test and
coverage runs reported 28 failures across 16 files. The preceding targeted
telemetry/HTTP tests and `npm run check` passed. No implementation was
changed in this review.

```json
{
  "schemaVersion": 2,
  "pieceId": "backend-logging",
  "round": 2,
  "headSha": "7d155893968d0ff90b078cd5cce4dc2daec5a10a",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Remaining direct console calls are intentional CLI or trial reporting; application diagnostics use the shared logger."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "Unhandled Fastify errors and some background catches bypass the safe failure recorder; export replaces normalized exception codes, and startup records failure after SDK shutdown."
    },
    {
      "index": 3,
      "status": "fail",
      "evidence": "Draft-failure diagnostics still use Fastify's independent request logger rather than the correlated OTel logger."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "Process error canaries are checked only on console, not exported records; actual error-boundary coverage does not verify cookie, authorization and exception-property canaries on both sinks."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "The shared logger writes readable local records independently of the configured OTel exporter."
    }
  ],
  "findings": [
    {
      "severity": "high",
      "path": "src/server/repositories/sync.test.ts",
      "line": 301,
      "summary": "The existing server suite still fails on migrated diagnostic assertions. Desktop quality run 49004530969 reports failures for repository sync, workers and cost hydration; the preceding local full run reported 28 failures across 16 files.",
      "suggestion": "Update affected tests to assert safe structured diagnostics while retaining behavioral checks, then rerun the full suite and coverage."
    },
    {
      "severity": "high",
      "criterionIndex": 2,
      "path": "src/server/build-app.ts",
      "line": 38,
      "summary": "Fastify still uses its independent default logger and has no global error handler. Unexpected errors in routes such as health or static-file handling can bypass the safe failure recorder and reach default error logging.",
      "suggestion": "Handle uncaught framework and route errors through a safe correlated boundary or redacting logger without changing response contracts; test an unhandled error with sensitive canaries."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/server/http/routes.ts",
      "line": 71,
      "summary": "Draft-failure category, phase and attempt diagnostics go to the independent Fastify request logger, not the trace-correlated OTel log bridge.",
      "suggestion": "Emit bounded draft diagnostics through the shared logger or integrate the request logger with the same safe OTel bridge; verify correlation and export."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/management/authorization.ts",
      "line": 207,
      "summary": "Authorization polling failures use logEvent alone, so they do not record a safe exception or mark a span ERROR. Metadata hydration and serialization catches have the same gap.",
      "suggestion": "Record safe failures at these background catch boundaries while retaining bounded reason codes; exercise them using in-memory span and log exporters."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/telemetry/sdk.ts",
      "line": 115,
      "summary": "The privacy processor replaces every exported exception message with INTERNAL_ERROR, including the normalized code recorded by recordSafeFailure, so the exported exception and correlated log do not carry the same code.",
      "suggestion": "Preserve only explicitly trusted normalized failure codes while keeping the generic fallback for arbitrary exceptions; test matching exported span and log codes."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/main.ts",
      "line": 253,
      "summary": "Startup failures are recorded after telemetry shutdown and therefore cannot be flushed to the configured exporter. One generic code also loses actionable distinctions such as invalid PORT or unsupported legacy configuration.",
      "suggestion": "Classify startup errors using safe actionable codes and record them before best-effort telemetry shutdown; test local and configured-export failure paths."
    },
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "src/server/telemetry/logger.test.ts",
      "line": 71,
      "summary": "The process error canary test checks console output only; it does not inspect exported error logs or spans, and cookie, authorization and unsafe exception-property canaries are not covered across actual error boundaries.",
      "suggestion": "Exercise Fastify, background and process failure boundaries with secret and prompt canaries and inspect complete console and in-memory exported log and span payloads."
    }
  ]
}
```
