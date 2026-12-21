---
status: proposed
date: 2026-12-14
supersedes: ["issue-decisions.md#runs-evidence-and-cost"]
superseded_by: []
amends: ["0023"]
amended_by: ["0036"]
---

# Emit vendor-neutral OpenTelemetry traces, metrics, and logs through one sanitized NDJSON telemetry sink

Software Factory correlates Fastify and Svelte traces, metrics and logs with OpenTelemetry.
Sanitized records reach local NDJSON output and a bounded owner-only live view.
Operators can also configure OTLP export without rebuilding the portal.

## Context

- Software Factory runs as one Node 24 / Fastify 5 process and one same-origin Svelte 5 SPA backed by embedded SQLite and a separate credential vault ([ADR 0002](0002-frontend-svelte-static-app-on-the-factory-origin.md), [ADR 0003](0003-backend-one-node-process-fastify-modular-monolith.md), [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md)).
- The [issue 122 proposal](issue-decisions.md#runs-evidence-and-cost) required
  a collector, sampled only 10% of traces and lacked browser-to-server correlation.
- [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) forbids opt-in feature flags; observability must work out of the box with no external observability stack and remain controllable solely through standard `OTEL_*` variables.
- [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) and [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) require that tokens, vault secrets, cookies, authorization headers, prompts, transcripts, query strings, SQL parameters, and raw untrusted platform or agent text never leak into events, logs, or telemetry exports.
- [ADR 0024](0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) requires exact version pins rather than ranges.
- `src/server/slices/settings/desktop-sidecar.ts` communicates readiness (`ready <port>`) to the Tauri Rust supervisor over `process.stdout`, and CLI subcommands (`setup-code`, `rebind-github-app`) emit operator output on `stdout`. Eagerly writing telemetry to `stdout` at module import time would corrupt both protocols.

## Decision

### Bootstrap, dependency pins, and configuration

1. `src/server/main.ts` MUST import `src/server/core/bootstrap.ts` before any application, Fastify, or HTTP client module so `NodeSDK` registers `@opentelemetry/instrumentation-http`, `@opentelemetry/instrumentation-undici`, and `@fastify/otel` before those modules load. Domain and route modules MUST depend only on vendor-neutral `@opentelemetry/api` and internal telemetry helpers.
2. Node and browser telemetry MUST share exact-pinned OTel JS v3 packages already in `package.json` (`@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-trace@3.1.2`, `@opentelemetry/resources@3.1.2`, alongside backend `@opentelemetry/sdk-node@0.302.0`, `@opentelemetry/sdk-metrics@3.1.2`, `@opentelemetry/sdk-logs@3.1.2`, `@fastify/otel@1.0.3`, `@opentelemetry/instrumentation-http@0.302.0`, `@opentelemetry/instrumentation-undici@0.36.1`, and `0.302.0` OTLP exporters) with zero new npm dependencies. The browser MUST use the default `StackContextManager` and MUST NOT install `ZoneContextManager` or noisy DOM/filesystem/DNS auto-instrumentations.
3. Local telemetry MUST be enabled by default with no custom feature flag ([ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md)). Standard `OTEL_*` variables govern behavior (`OTEL_SDK_DISABLED`, `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`, `OTEL_{TRACES,METRICS,LOGS}_EXPORTER`, `OTEL_EXPORTER_OTLP_*`, `OTEL_METRIC_EXPORT_INTERVAL`). The default trace sampler MUST be `parentbased_always_on` (100% sampling), and `OTEL_SDK_DISABLED=true` MUST disable all SDK providers, local sink outputs, and browser telemetry cleanly.
4. Per-signal `OTEL_{TRACES,METRICS,LOGS}_EXPORTER` values MUST behave as: `otlp` (default: emit to the local NDJSON telemetry sink and fan out to OTLP when an endpoint is configured), `console` (local NDJSON telemetry sink only, preventing duplicate console output), and `none` (suppress both local NDJSON sink and OTLP export for that signal).

### Unified NDJSON telemetry sink and `stdout` IPC preservation

5. All three signals (`trace`, `metric`, `log`) from both `source: 'server'` and `source: 'browser'` MUST converge into one `TelemetrySink` (`src/server/core/telemetry/sink.ts`) emitting compact single-line NDJSON `TelemetryRecord` objects with a monotonic process-local `seq` counter (`src/shared/core/telemetry-schemas.ts`).
6. `TelemetrySink` MUST fan out every record to three local outputs without blocking business paths or throwing into callers:
   - **`stdout` NDJSON:** attached exclusively by `runCli()` when starting the long-running HTTP server. `bootstrap.ts` MUST NOT attach `stdout` eagerly so `desktop-sidecar.ts` (`ready <port>` IPC), CLI subcommands (`setup-code`, `rebind-github-app`), and Vitest runs (`VITEST=true` or `NODE_ENV=test`) never have `stdout` polluted. Early startup records buffered before `attachStdout()` are flushed on attach.
   - **Rolling file sink:** `<dataDir>/telemetry/otel.ndjson`, attached by `startServer()` once `dataDir` is verified (including in desktop sidecar mode, excluding Vitest unless explicitly overridden). It MUST enforce directory mode `0o700`, file mode `0o600`, `10 MB` max per file, 1 rotated backup (`otel.1.ndjson`, `20 MB` total cap), an async append queue capped at `1,000` pending lines (dropping oldest and incrementing `droppedCount()` under disk backpressure), and a `1,000 ms` bounded flush on graceful shutdown.
   - **In-memory ring buffer and live tap:** a fixed `2,000`-record circular buffer serving owner-authenticated `GET /api/telemetry/recent` (JSON snapshot, `limit` ≤ 500) and `GET /api/telemetry/stream` (SSE `text/event-stream`, `Cache-Control: no-cache, no-store, no-transform`, `Last-Event-ID` resume, 15s keepalive comments, query filters `signal`, `source`, `traceId`, `level`, `namePrefix`, `afterSeq`, `limit`, tracked and closed cleanly on server drain).
7. Production server and portal modules MUST emit structured diagnostics through `logEvent()` / `logUiEvent()` rather than direct `console.*` calls (except intentional interactive CLI output in `setup-code` / `rebind-github-app` and the sink itself).

### Browser instrumentation, ingest security, and optional OTLP fan-out

8. `src/web/main.ts` MUST bootstrap browser telemetry (`src/web/shell/telemetry/bootstrap/bootstrap.ts`) before mounting Svelte, recording `ui.document.load` (via `PerformanceNavigationTiming`), in-app navigation (`ui.navigate`), explicit owner workflows (`trackAction`), same-origin API fetches (`tracedFetch` injecting W3C `traceparent`), live run-console SSE lifecycle (`ui.sse.console`), global `error` / `unhandledrejection` events, and `logUiEvent()` logs.
9. The server MUST expose `GET /api/telemetry/config` as a public, non-secret, `Cache-Control: no-store` JSON snapshot (`enabled`, `serviceName`, `serviceVersion`, `deploymentEnvironment`, `samplingRatio`, `ingestPath`, `flushIntervalMs`). When `enabled === false`, the browser batcher MUST discard buffered records and become a no-op.
10. Browser telemetry MUST batch to `POST /api/telemetry/ingest` (TypeBox-validated JSON, max `50` records per batch, `64 KB` / `65_536` bytes body limit, `600` records/minute rate limit returning `429`). Every ingest request MUST satisfy uniform same-origin verification (`Origin` matching the canonical origin and `Sec-Fetch-Site: same-origin` when present), valid `X-CSRF-Token`, and either an authenticated owner session or an unclaimed setup pre-session. Page unload flushes MUST use `fetch('/api/telemetry/ingest', { method: 'POST', keepalive: true, headers: { 'X-CSRF-Token': ... } })` rather than `navigator.sendBeacon` so CSRF enforcement stays uniform.
11. When `OTEL_EXPORTER_OTLP_*` endpoints are configured, the server MUST run OTLP exporters in parallel with the local NDJSON sink behind the same sanitization gate and MUST forward sanitized browser records preserving their exact `traceId`, `spanId`, `parentSpanId`, timestamps, and resource `service.name: '<serviceName>-web'` so external OTLP backends render full browser-to-server traces.
12. All HTTP/Fastify/Undici instrumentations and request metric hooks MUST self-exclude `/api/telemetry`, `/api/telemetry/*`, and `/healthz` so observability traffic never triggers recursive telemetry loops.

### Centralized sanitization and safe diagnostics (amends ADR 0023)

13. Every server-originated and browser-ingested span, metric, and log MUST pass through `src/server/core/telemetry/sanitize.ts` before reaching `stdout`, `otel.ndjson`, SSE, or OTLP:
    - Hard-blocked attribute key substrings (`token`, `secret`, `password`, `passwd`, `cookie`, `authorization`, `auth_header`, `apikey`, `api_key`, `credential`, `private_key`, `prompt`, `transcript`, `body`, `content`, `message_text`, `diff`, `patch`, `stdout`, `stderr`, `sql_params`, `query_string`, `url.query`, `url.full`, `http.url`, `http.target`, `user_input`, `issue_body`, `pr_body`, `custom_instructions`) MUST always be dropped.
    - Values matching secret patterns (`gh[pousr]_`, `github_pat_`, `Bearer`, `Basic`, PEM private key blocks, URLs with `?` query strings or `user:pass@` credentials) MUST be replaced with `'[REDACTED]'`.
    - Only allow-listed structured attribute namespaces (≤ 160 characters, primitives only) MAY be exported. Opaque correlation IDs (`run.id`, `session.id`, `job.id`, `runner.id`, `connection.id`, etc.) are permitted on traces and logs ONLY and MUST be stripped from metrics to keep metric cardinality bounded.
    - Errors MUST be normalized into `SafeErrorInfo` (`type`, safe `code`, and up to 6 repo-relative stack `frames` matching `src/...`, `dist/...`, `assets/...`, or `node:...`); raw `error.message` and absolute host paths MUST NOT be emitted.

## Considered options

- **Approach A: Full OTel on Fastify + lean OTel JS v3 browser SDK (no Zone.js) + unified NDJSON telemetry sink.** Reuses exact-pinned `@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-trace@3.1.2`, and `@opentelemetry/resources@3.1.2` across Node and browser with zero new dependencies, converges all signals into `TelemetrySink` (`stdout` + rolling `otel.ndjson` + owner SSE/snapshot) plus optional OTLP fan-out, and instruments high-leverage boundaries (SQLite proxy, `git-exec`, `provider-http`, Fastify hooks, `tracedFetch`, navigation, SSE console, `trackAction`). **Chosen.**
- **Approach B: Full auto-instrumentation (`auto-instrumentations-node` + `ZoneContextManager` + OTLP reverse proxy).** Rejected: floods the sink with `fs`/`dns`/`net` noise, adds dozens of pinned dependencies, inflates the Vite bundle, and risks Zone.js friction with Svelte 5 reactivity.
- **Approach C: Full OTel on Fastify + custom zero-dependency browser W3C reporter.** Rejected: avoids browser OTel packages (~3 KB gzipped), but leaves `src/web/` off vendor-neutral `@opentelemetry/api`, preventing reuse of official OTel browser primitives and `InMemorySpanExporter` in browser tests.
- **Keeping the issue 122 proposal as written (OTLP-only with 10% sampling and opaque error scrubbing).** Rejected: leaves local operators and AI coding agents without correlated traces, metrics, or actionable stack locations unless they deploy an external collector.

## Consequences

- **Good:** Developers and AI coding agents can reconstruct any failure across Svelte, Fastify, SQLite, git, external platforms, local Copilot sessions, scheduled jobs, and BYOC boundaries from one W3C-correlated NDJSON stream via `stdout`, `<dataDir>/telemetry/otel.ndjson`, or `GET /api/telemetry/{stream,recent}` with zero external infrastructure.
- **Good:** Operators who already run an OTLP collector can fan out sanitized server and browser signals using standard `OTEL_EXPORTER_OTLP_*` variables without rebuilding the portal or changing code.
- **Good:** Zero new npm dependencies; desktop sidecar `stdout` IPC and CLI subcommands remain intact; Vitest output stays silent by default.
- **Cost:** Shared OTel JS v3 browser modules add `15.77 kB` gzipped to the Vite web bundle.
- **Cost:** New telemetry attributes must be added to the [sanitizer allowlist](../../src/server/core/telemetry/sanitize.ts) and covered by privacy canary tests before emission.
- **Open work:** CI requirements are [reserved](README.md#reserved-numbers), not
  enforced on every PR. Instrumenting the native processes requires a separate decision.

## Diagrams

See the shared end-to-end telemetry data-flow diagram in [T2 · Telemetry flow](../architecture/diagrams/t2-telemetry-flow.md).

## Amendments

- 2026-12-14: Initial proposed decision superseding the issue 122 proposal.
- 2026-12-18: Accepted [ADR 0036](0036-serve-a-static-sveltekit-portal-from-fastify.md)
  moves browser initialization in point 8 to the SvelteKit client hook.

## References

- [Telemetry implementation](../../src/server/core/telemetry/) and [browser telemetry](../../src/web/shell/telemetry/)
- [Threat model](../architecture/threat-model.md)
- [ADR 0002](0002-frontend-svelte-static-app-on-the-factory-origin.md) · [ADR 0003](0003-backend-one-node-process-fastify-modular-monolith.md) · [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) · [ADR 0024](0024-the-factory-pins-sdk-runtime-and-protocol-versions.md)
