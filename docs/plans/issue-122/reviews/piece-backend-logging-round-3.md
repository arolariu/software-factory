# Backend logging review, round 3

Verdict: **changes requested**.

Reviewed `585fdcccae7cfb1ff613fcad4d22a5074a3179ad` against the
pull request's `main` base, the piece checks and the round-two findings.
The earlier server assertion failures, error-boundary, correlation and
privacy-test gaps have been addressed. Startup failures are now recorded
before shutdown and several configuration errors have specific codes, but
common operational failures still lose their actionable diagnostics.

Desktop [run 49007937470](https://github.com/arolariu/software-factory/actions/runs/49007937470)
passed `npm run check` and `npm test -- --run`. Its coverage step failed on
the unrelated Information-page button-count assertion in
`src/web/AppShell.test.ts:144` (expected 18, received 31); the prior local
coverage run passed. No implementation was changed in this review.

```json
{
  "schemaVersion": 2,
  "pieceId": "backend-logging",
  "round": 3,
  "headSha": "585fdcccae7cfb1ff613fcad4d22a5074a3179ad",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Production console calls outside the shared logger are limited to intentional CLI and trial reporting."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "Fastify, background and process boundaries call recordSafeFailure; in-memory tests verify safe exception codes, ERROR status and correlated logs."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "The shared logger adds active trace and span identifiers; normal, draft and error log tests inspect exported records."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "Logger, process, Fastify and authorization tests inspect console and in-memory telemetry for sensitive canaries."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "The shared logger writes readable local output independently of the configured OTLP exporter."
    }
  ],
  "findings": [
    {
      "severity": "medium",
      "path": "src/server/main.ts",
      "line": 263,
      "summary": "The startup classifier still collapses common actionable failures to SERVER_START_FAILED. For example, an occupied listening port, missing compiled assets, and an invalid container data mount become indistinguishable, whereas the previous CLI reported their causes. Operators cannot tell which recovery action to take.",
      "suggestion": "Map trusted startup error types or bounded error codes for these operational failures to distinct safe reason codes without emitting raw error text, and test the CLI output for representative cases."
    }
  ]
}
```
