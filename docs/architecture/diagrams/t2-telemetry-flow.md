# T2 · Telemetry flow

How do browser and server diagnostics reach local outputs and an optional collector?

```mermaid
flowchart LR
  Boot["Server bootstrap"] -->|OTEL_SDK_DISABLED=true| Off["No-op telemetry"]
  Boot -->|Enabled| SDK["Load and register Node SDK before Fastify"]
  SDK --> Server["Server spans, logs and metrics"]
  Hook["SvelteKit client init"] -->|Before layout and page reads| UI["Portal spans and events"]
  Nav["Committed navigation"] -->|Route templates only| UI
  UI -->|Batched POST| Ingest["/api/telemetry/ingest"]
  UI -->|traceparent| HTTP["API requests"]
  HTTP --> Server
  Ingest --> Gate["Sanitization and attribute limits"]
  Server --> Gate
  Gate --> Sink["NDJSON sink"]
  Sink --> Ring["In-memory ring"]
  Ring --> Read["Owner snapshot and SSE"]
  Sink --> File["Rolling otel.ndjson"]
  Sink --> Console["Server stdout when enabled"]
  Gate -->|Optional OTLP export| Collector["Operator's collector"]
```

The ring is bounded and process-local. These records do not replace the persisted
[run activity stream](s3-poll-event-log-live-update.md). The desktop sidecar reserves
stdout for its protocol.

[ADR 0031](../../adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md) ·
[Telemetry routes](../../../src/server/core/telemetry/routes.ts) ·
[Server telemetry](../../../src/server/core/telemetry/) · [Client entry](../../../src/web/hooks.client.ts) ·
[Browser telemetry](../../../src/web/shell/telemetry/)
