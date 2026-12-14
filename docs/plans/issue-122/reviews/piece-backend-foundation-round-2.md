# Backend foundation review, round 2

Verdict: **approve**.

The round-one verdict approved all five criteria without findings. The subsequent fix adds
the bootstrap and telemetry files to the container context, flushes telemetry during desktop
shutdown and startup failure, and filters completed spans before export. The updated
in-memory test exercises trace parentage, bounded HTTP metrics and privacy canaries.

The latest Desktop quality run failed in the Information-page browser test because it
expected 18 buttons and found 31. The same assertion failed in the contemporaneous `main`
run, so it is not a finding against this piece. The preceding fix session reported passing
targeted tests, checks, build and server/browser coverage locally. CodeQL timed out.

As a non-blocking observation, the export filter currently replaces internal span names
with `operation` and removes unlisted attributes; later domain instrumentation will need to
extend its safe vocabulary to preserve the planned domain names and correlation fields.

```json
{
  "schemaVersion": 2,
  "pieceId": "backend-foundation",
  "round": 2,
  "headSha": "0c35e3516601b2405d0b81d1efd75cc7d6316da0",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "main.ts imports bootstrap first; bootstrap starts the SDK before application modules. The container allowlist now includes bootstrap and telemetry files."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "sdk.ts constructs the resource from the configured service name, package version and deployment environment; sdk.test.ts asserts all three."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "fastify.test.ts checks a W3C server trace with a nested fetch span and bounded route, method and status-class metrics. Automatic HTTP metric streams are dropped."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "sdk.test.ts covers absent endpoints, explicit disablement and repeated shutdown. Desktop cleanup now also invokes telemetry shutdown on startup failure and normal close."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "backendSampler supports standard sampler settings and defaults to a parent-based 0.1 ratio; config.test.ts covers sampler selection and the approved plan documents the default."
    }
  ],
  "findings": []
}
```
