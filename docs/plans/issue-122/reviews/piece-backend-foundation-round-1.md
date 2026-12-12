# Backend foundation review, round 1

Verdict: **approve**.

The reviewed commit establishes the backend telemetry foundation before the application
graph is evaluated, and the SDK configuration keeps exact resource identity, bounded
Fastify HTTP metrics, and W3C parentage across an outbound fetch. URL and header-bearing
telemetry is covered by explicit redaction, while tests use in-memory processors and
exporters rather than requiring a collector.

The piece remains additive to the current one-process architecture. Disabled and absent
endpoint configurations select no-op providers/processors without changing application
startup, and the sampler path honors the standard sampler variables with a 10% parent-based
ratio default. The dependency set is exact-pinned and limited to the required Node, Fastify,
HTTP, fetch, OTLP and SDK packages.

No blocking findings were identified. As a non-blocking test-hardening observation, the
privacy test could assert the raw outbound and route parameter strings are absent in
addition to its existing query-canary assertion.

```json
{
  "schemaVersion": 2,
  "pieceId": "backend-foundation",
  "round": 1,
  "headSha": "f779fd91a71c6511c8ffb7bd62189f06815df62d",
  "verdict": "approve",
  "criteriaChecks": [
    {
      "index": 1,
      "status": "pass",
      "evidence": "src/server/main.ts imports bootstrap.ts first and waits on backendTelemetryReady; bootstrap.ts starts the Node SDK before build-app.ts or other application dependencies execute."
    },
    {
      "index": 2,
      "status": "pass",
      "evidence": "src/server/telemetry/sdk.ts creates a resource with service.name, package service.version, and deployment.environment; sdk tests export and inspect all three attributes."
    },
    {
      "index": 3,
      "status": "pass",
      "evidence": "In-memory Fastify tests verify a server trace with a nested fetch client span, while metrics contain only method, status class and the Fastify route template; tests cover URL/header redaction."
    },
    {
      "index": 4,
      "status": "pass",
      "evidence": "config and SDK tests cover no endpoint and OTEL_SDK_DISABLED=true with idempotent shutdown; production smoke verification starts and serves health in both modes."
    },
    {
      "index": 5,
      "status": "pass",
      "evidence": "backendSampler handles standard always_on, always_off, traceidratio and parentbased variants, while an unset or unsupported sampler resolves to parentbased_traceidratio at 0.1."
    }
  ],
  "findings": []
}
```
