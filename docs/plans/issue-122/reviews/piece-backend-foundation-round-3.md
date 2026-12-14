# Backend foundation review, round 3

Verdict: **approve**.

Reviewed `0b784b12ab94f4da8d2e4a82dde4d3f8aa98b75e` against the plan, the
PR diff and the round-two verdict. The later changes select OTLP transports per
signal, fall back from blank endpoints, pass explicit telemetry settings through
the desktop supervisor, and make shutdown failures safe and idempotent.

The Desktop quality run for this commit passed the type checks and server tests,
but browser coverage failed on the Information-page button count. The same
assertion failed in the `main` run 48988049320; it is not a regression from this
piece. The preceding fix session reported passing targeted tests, build, and
server and browser coverage locally. Its CodeQL run reported no JavaScript
alerts but timed out before all languages completed.

As an observation on the previously accepted work, the SDK registers HTTP,
Undici and Fastify instrumentation but no SQLite instrumentation; the plan and
ADR also describe a SQLite boundary. The numeric sampling default is present in
code, while operator documentation is assigned to the later telemetry-docs piece.

```json
{
  "schemaVersion": 2,
  "pieceId": "backend-foundation",
  "round": 3,
  "headSha": "0b784b12ab94f4da8d2e4a82dde4d3f8aa98b75e",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "main.ts imports bootstrap first; bootstrap starts the SDK synchronously. The container allowlist includes bootstrap and telemetry modules."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "sdk.ts constructs the resource from the configured service name, package version and deployment environment; sdk.test.ts asserts all three."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "fastify.test.ts verifies a W3C server trace with a nested fetch span, route-template metrics and redaction canaries. Automatic HTTP metric streams are dropped."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "sdk.test.ts covers absent endpoints, explicit disablement and repeated shutdown. Desktop cleanup invokes telemetry shutdown on startup failure and normal close."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "backendSampler supports standard sampler settings and defaults to a parent-based 0.1 ratio; config.test.ts covers sampler selection and the ADR specifies a low-volume default."
    }
  ],
  "findings": []
}
```
