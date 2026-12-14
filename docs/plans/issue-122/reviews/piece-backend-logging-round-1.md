# Backend logging review, round 1

Verdict: **changes requested**.

Reviewed `50eddfb4782bd81a473cc665e64cdcb146c25ed5` against `main`,
the piece scope, acceptance checks and proposed telemetry ADR. The requested
telemetry and HTTP tests passed in the implementation session, and its type
check was clean. The subsequent Desktop quality run
[49002890276](https://github.com/arolariu/software-factory/actions/runs/49002890276)
failed its server suite: 28 tests failed across 16 files, including assertions
for migrated logging. This is separate from the earlier Information-page CI
failure. The review below records blocking gaps; no implementation was changed.

```json
{
  "schemaVersion": 2,
  "pieceId": "backend-logging",
  "round": 1,
  "headSha": "50eddfb4782bd81a473cc665e64cdcb146c25ed5",
  "verdict": "changes_requested",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "Direct console calls remaining outside the telemetry logger are explicit CLI and trial reporting, including interactive setup output."
    },
    {
      "index": 2,
      "status": "fail",
      "evidence": "Some worker catches only call logEvent, exported span exceptions lose their specific safe code, and startup logging occurs after SDK shutdown."
    },
    {
      "index": 3,
      "status": "fail",
      "evidence": "The draft-failure path still uses Fastify's independent request logger rather than the correlated logger; it is not wired to the OTel logs exporter."
    },
    {
      "index": 4,
      "status": "fail",
      "evidence": "Logger canary tests cover normal log fields on both sinks but process exception canaries only on console, and do not cover authorization or cookie canaries in exported error records."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "logEvent always emits a readable level and event locally; SDK configuration permits absent endpoints or explicit disablement without requiring a collector."
    }
  ],
  "findings": [
    {
      "severity": "high",
      "path": "src/server/repositories/sync.test.ts",
      "line": 301,
      "summary": "The logging migration leaves the existing server suite failing: Desktop quality run 49002890276 reports 28 failed tests across 16 files, including repository sync, worker, scheduler and startup diagnostic assertions.",
      "suggestion": "Update affected tests to assert the intended safe structured diagnostics, preserve the behavioral checks and rerun the full server suite and coverage."
    },
    {
      "severity": "high",
      "criterionIndex": 2,
      "path": "src/server/build-app.ts",
      "line": 38,
      "summary": "The app still enables Fastify's independent default logger and installs no global error handler. Routes such as /healthz and static-file handling do not use sendProblem, so unexpected errors can go through Fastify's default error logging rather than the safe exception boundary.",
      "suggestion": "Route uncaught framework and route errors through a safe, correlated handler or a redacting logger, without changing response contracts; exercise an unhandled route or static error with sensitive canaries."
    },
    {
      "severity": "medium",
      "criterionIndex": 3,
      "path": "src/server/http/routes.ts",
      "line": 71,
      "summary": "Draft failures still use request.log, which is an independent Fastify/Pino logger with no trace correlation or OTel log bridge. These production diagnostics are not exported with the correlated structured records.",
      "suggestion": "Send the bounded category, phase and attempt information through the shared logger or integrate the Fastify logger with the same safe OTel bridge; verify correlation and export for draft failures."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/management/authorization.ts",
      "line": 207,
      "summary": "An authorization polling failure is caught and logged with logEvent alone, so it neither records a safe exception nor marks an active or newly created span ERROR; metadata hydration and serialization catches have the same gap.",
      "suggestion": "Use the safe failure recorder at background catch boundaries while retaining their stable bounded reason codes, and test worker failures with in-memory span and log exporters."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/telemetry/sdk.ts",
      "line": 112,
      "summary": "The privacy processor overwrites every exception message with INTERNAL_ERROR, including the already-normalized stable code recorded by recordSafeFailure. Exported exceptions therefore do not carry the same safe code as their correlated logs.",
      "suggestion": "Preserve only explicitly trusted normalized failure codes at export while retaining the generic fallback for arbitrary auto-instrumentation exceptions; test matching exported span and log codes."
    },
    {
      "severity": "medium",
      "criterionIndex": 2,
      "path": "src/server/main.ts",
      "line": 253,
      "summary": "Startup failures are recorded only after the SDK is shut down, so their error span and OTLP log cannot be exported. The single SERVER_START_FAILED code also replaces actionable safe diagnostics such as invalid PORT or unsupported legacy configuration.",
      "suggestion": "Classify startup errors into safe, actionable codes and record them before best-effort telemetry shutdown so export can flush; test configured export and local startup failures."
    },
    {
      "severity": "medium",
      "path": "src/server/telemetry/config.ts",
      "line": 34,
      "summary": "The new per-signal log endpoint, protocol and exporter settings are not forwarded by the desktop supervisor's cleared-environment allowlist. Desktop users cannot configure a logs-only endpoint or its signal-specific transport, headers and TLS settings, nor disable just log export.",
      "suggestion": "Explicitly allow the supported log-specific OTEL variables through the desktop supervisor while preserving credential isolation, and extend its environment-filter tests."
    },
    {
      "severity": "medium",
      "criterionIndex": 4,
      "path": "src/server/telemetry/logger.test.ts",
      "line": 71,
      "summary": "The error-canary test checks only console output; the in-memory exporter is inspected only for a normal log. Cookie and authorization canaries and unsafe exception properties are not checked across exported error records.",
      "suggestion": "Exercise actual Fastify, background and process failure boundaries with token, cookie, authorization, prompt and exception-property canaries; inspect complete console and in-memory exported log and span payloads."
    }
  ]
}
```
