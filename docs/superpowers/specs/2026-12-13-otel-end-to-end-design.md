# End-to-End OpenTelemetry Across Svelte Portal and Fastify Backend

**Date:** 2026-12-13
**Status:** Approved
**Base:** Merged PR #123 (`copilot/add-opentelemetry-integration`, commit `d108161b`) + `main`

---

## 1. Intent and Why

Software Factory is a single-owner, self-hosted portal made of one Node 24 / Fastify 5 process and one same-origin Svelte 5 SPA. When something goes wrong — a stalled local Copilot session, a failing git rebase, a slow SQLite transaction, a rejected BYOC runner lease, a broken SSE console stream, or a silently swallowed UI fetch error — both **developers** and **AI coding agents** need to reconstruct the full causal chain from user action to server side-effect without deploying or operating an external observability stack.

PR #123 laid an initial backend foundation (`src/server/bootstrap.ts`, `src/server/telemetry/{config,sdk,logger,fastify,domain,errors}.ts`), but stopped before frontend instrumentation and left four gaps that block real debugging:

1. **No unified console sink.** When `OTEL_EXPORTER_OTLP_ENDPOINT` is unset, `sdk.ts` registers zero span processors and zero metric readers, defaults to 10% trace sampling, and duplicates logs if `OTEL_LOGS_EXPORTER=console` is set.
2. **Overly destructive scrubbing.** `safeSpan` rewrites non-domain spans to generic names (`http.server.request`/`operation`) and drops IDs/metadata (`session.id`, `job.id`, `runner.id`, `connection.id`, DB/git/tool details), while `recordSafeFailure` collapses every error to an opaque code such as `DOMAIN_OPERATION_FAILED` with no stack location or failure category.
3. **Uninstrumented product surfaces.** Zero OpenTelemetry exists in `src/web/` (187 files), and major backend modules added or expanded on `main` lack explicit instrumentation: BYOC control plane & gateway supervisor, capabilities (agents/skills/plugins/MCP), AI work-item drafting, artifact-branch & attachment pipelines, SQLite & vault persistence, git subprocesses, SSE console streaming, and local-session SDK events (`emitLog` is disconnected from OTel).
4. **No browser-to-server convergence.** Browser console exporters only write to DevTools, leaving AI agents inspecting server output blind to UI clicks, navigation, client-side exceptions, and SSE reconnects.

This design turns OpenTelemetry into a first-class, always-available, vendor-neutral diagnostic backbone across Svelte and Fastify — propagating **all traces, metrics, and logs** into a single structured NDJSON console sink (stdout + bounded rolling file + attachable SSE ring buffer) while also fanning out to any OTLP collector when configured.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **One correlated stream across Svelte and Fastify:** Every UI interaction, route navigation, API fetch, SSE stream, Fastify route, SQLite query/transaction, git subprocess, provider HTTP call, run/session/effect lifecycle, scheduled job, BYOC event, capability operation, and unhandled error shares W3C `trace_id` / `span_id` correlation.
- **Agent- and developer-friendly console sink:** Emit compact single-line NDJSON records for all three signals (`trace`, `metric`, `log`) to:
  1. `stdout` (always available when running the server),
  2. a bounded rolling NDJSON file in `<dataDir>/telemetry/otel.ndjson` (zero-auth `rg`/`tail` access for AI agents and post-crash inspection), and
  3. an owner-authenticated live SSE stream (`GET /api/telemetry/stream`) + snapshot (`GET /api/telemetry/recent`) backed by an in-memory ring buffer so tools can attach mid-session.
- **Optional OTLP fan-out:** Standard `OTEL_EXPORTER_OTLP_*` variables fan out all signals to an external collector without replacing the local sink; `OTEL_SDK_DISABLED=true` disables everything cleanly.
- **Structured diagnostic richness with strict ADR 0023 privacy:** Never leak tokens, cookies, authorization headers, vault secrets, prompts, transcripts, URL query values, or untrusted raw platform/agent text — while preserving descriptive span names, opaque Factory IDs, tool/permission/retry/DB/git attributes, and sanitized error class + code + `file:line` stack frames.
- **High-leverage boundary instrumentation:** Cover ~90%+ of code paths via shared boundaries (SQLite proxy, `git-exec`, provider HTTP, Fastify hooks, `portal-read`, `jobs-client`, `navigation`, `console-client`) plus targeted domain spans, keeping per-file noise minimal.

### Non-Goals
- Provisioning, bundling, or operating an external OTLP collector, Grafana/Jaeger stack, or alerting service.
- Instrumenting Rust internals inside `src-byoc/` or `src-tauri/` (they are observed at their Fastify TypeScript boundaries: `byoc/*`, `gateway-supervisor.ts`, `desktop-sidecar.ts`).
- Persisting telemetry in SQLite or changing the run state machine, effect ledger semantics, or business API contracts.
- Replacing the owner-facing local session console (`GET /api/runs/:id/console/stream`).

### Anti-Goals (Failure Conditions Even If Code Works)
- **Telemetry noise floods:** Enabling `fs`/`dns`/`net` auto-instrumentation that drowns AI agents in thousands of low-value spans per minute.
- **Opaque errors:** Swallowing real failure codes, categories, and `file:line` stack frames into generic `OPERATION_FAILED` records.
- **Secret or content leaks:** Emitting any token, cookie, vault key, prompt, transcript, issue/PR body, git remote credential, or query parameter to stdout, rolling files, SSE, or OTLP.
- **Self-tracing feedback loops:** Tracing `/api/telemetry/*` requests or sink writes, causing unbounded recursive telemetry generation.
- **Business-path coupling or test pollution:** Blocking HTTP responses or background ticks on telemetry I/O, letting telemetry exceptions crash application logic, or spamming stdout/disk during `vitest run`.
- **Svelte 5 / Promise interference:** Using `ZoneContextManager` in the browser and destabilizing Svelte 5 reactivity or bloating the Vite bundle.

---

## 3. Constraints and ADR Alignment

- **Stack (ADRs 0002, 0003, 0004):** Single Node 24 / Fastify 5 process, same-origin Svelte 5 SPA, embedded SQLite + separate vault (no new database or daemon).
- **One owner, no feature flags (ADR 0011):** Local console + rolling file + SSE ring buffer is **always on by default at 100% sampling** for server runtime (`npm start`, container, desktop sidecar), overridable only through standard `OTEL_*` variables (`OTEL_SDK_DISABLED`, `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`, `OTEL_EXPORTER_OTLP_*`, `OTEL_METRIC_EXPORT_INTERVAL`). No custom opt-in feature flag gates telemetry.
- **Trust & privacy boundary (ADRs 0022, 0023):** Every record — server-originated or browser-ingested — passes through one centralized sanitization gate (`sanitize.ts`) before reaching stdout, rolling file, SSE, or OTLP.
- **Exact dependency pins (ADR 0024):** Reuse the already-pinned OTel JS v3 packages in `package.json` (`@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-trace@3.1.2`, `@opentelemetry/resources@3.1.2`) across both Node and browser — zero new OTel npm dependencies required.
- **Process `stdout` IPC preservation:** `src/server/management/desktop-sidecar.ts` uses `process.stdout` for Tauri's 1-line `ready <port>` readiness frame (`src-tauri/supervisor/src/readiness.rs`), and CLI subcommands (`setup-code`, `rebind-github-app`) write operator output to `stdout`. Therefore, `bootstrap.ts` initializes the sink in memory only and **never attaches `stdout` eagerly**; `runCli()` attaches `stdout` NDJSON exclusively when starting the long-running HTTP server. Desktop sidecar runs still get the rolling `<dataDir>/telemetry/otel.ndjson` file sink + SSE ring buffer automatically via `startServer()`.
- **Container & build hygiene:** Every new file/directory under `src/` is added to the `.containerignore` allowlist. `npm run check` (`tsc` + `svelte-check`), `npm run coverage` (95% server & UI thresholds), `npm run build`, and `npm run test:browser` must stay green.
- **Unit-test silence:** Under Vitest (`process.env.VITEST === 'true'` or `NODE_ENV === 'test'`), `bootstrap.ts` does not attach stdout or file writers; tests supply in-memory exporters via overrides.
- **ADR update:** Formalize the evolved decision in `docs/adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md` (proposed, superseding `docs/plans/issue-122/adr.md`) and update `docs/adr/README.md`, `docs/architecture/README.md`, `docs/architecture/threat-model.md`, `docs/architecture/diagrams/`, and `README.md`.

---

## 4. Approaches Considered and Selected

| Approach | Summary | Trade-offs | Verdict |
|---|---|---|---|
| **A. Full OTel on Fastify + Lean OTel Web SDK (no Zone.js) + Unified NDJSON Sink** | Keep/upgrade `NodeSDK` on Fastify with custom NDJSON exporters feeding one `TelemetrySink` (stdout + rolling file + SSE ring buffer) + optional OTLP. Reuse already-pinned OTel JS v3 (`@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-trace@3.1.2`, `@opentelemetry/resources@3.1.2`, default `StackContextManager`) in the browser plus a lightweight `PerformanceNavigationTiming` helper, sending batched telemetry to `POST /api/telemetry/ingest`. Cover backend/UI via high-leverage boundary wrappers + domain/action helpers. | Vendor-neutral `@opentelemetry/api` on both sides, zero new npm dependencies (no v2/v3 peer conflicts), testable with `InMemorySpanExporter` in Vitest browser mode, zero Zone.js / `fs`/`dns` noise, small Vite bundle impact. Multi-step browser async flows pass context explicitly via `trackAction()`. | **Selected** |
| **B. Full Auto-Instrumentation (`auto-instrumentations-node` + `ZoneContextManager` + OTLP/HTTP proxy)** | Turn on all Node auto-instrumentations and full browser OTel suite with Zone.js and an OTLP JSON reverse proxy on Fastify. | Automatic DOM click spans and automatic Promise context tracking, but floods the sink with noisy `fs`/`dns`/`net` spans, pulls dozens of pinned deps, bloats Vite bundle, and risks Zone.js friction with Svelte 5. | Rejected |
| **C. Full OTel on Fastify + Zero-Dependency Browser W3C Reporter** | Same Fastify OTel SDK as A, but a ~150-line custom W3C `traceparent` + JSON batcher in `src/web/` with zero browser OTel packages. | Ultra-tiny (~3 KB gzipped) browser footprint and zero browser OTel dep churn, but `src/web/` doesn't use `@opentelemetry/api` and cannot use official browser OTel instrumentations or direct browser OTLP export. | Rejected |

---

## 5. Architecture and Component Design

```text
Svelte Portal (src/web)                           Fastify Process (src/server)
───────────────────────                           ────────────────────────────
NavTiming + nav + trackAction() ──┐            ┌─ @fastify/otel + HTTP + Undici
tracedFetch (+ W3C traceparent) ─────┼─► Fastify ─┼─ SQLite proxy + git-exec + provider-http
SSE console-client + window errors ──┘   ingest   ├─ Domain spans/metrics (runs, jobs, BYOC, ...)
  (batched POST /api/telemetry/ingest)            └─ Unified logEvent() (no direct console.*)
                                                             │
                                                  [src/server/telemetry/sanitize.ts]
                                                 (ADR 0023 redaction + safe stacks)
                                                             │
                                                  [src/server/telemetry/sink.ts]
                                           ┌─────────────────┼──────────────────┐
                                           ▼                 ▼                  ▼
                                    stdout NDJSON   <dataDir>/telemetry/  GET /api/telemetry/stream
                                                    otel.ndjson (rot.)    GET /api/telemetry/recent
                                                                          (owner-auth SSE + snapshot)
                                           └──────► optional OTLP fan-out (OTEL_EXPORTER_OTLP_*)
```

### 5.1 Unified NDJSON Record Contract (`TelemetryRecord`)

Every record written to `stdout`, `<dataDir>/telemetry/otel.ndjson`, and `GET /api/telemetry/stream` is a single-line JSON object with a stable, machine-parseable envelope:

```ts
export interface SafeErrorInfo {
  type: string;             // e.g. 'ApiFailure', 'GitExecError', 'TypeError', 'Error'
  code: string;             // e.g. 'RATE_LIMITED', 'ENOENT', 'LOCAL_TOOL_ERROR_LOOP', 'HTTP_502'
  frames?: string[];        // up to 6 repo-relative frames, e.g. 'src/server/runs/engine.ts:412'
}

export interface TelemetryRecordBase {
  seq: number;              // monotonic process-local sequence (also SSE event id)
  ts: string;               // ISO-8601 UTC timestamp
  signal: 'trace' | 'metric' | 'log';
  source: 'server' | 'browser';
  service: string;          // e.g. 'software-factory' or 'software-factory-web'
  traceId?: string;         // 32-hex W3C trace id when correlated
  spanId?: string;          // 16-hex W3C span id when correlated
  parentSpanId?: string;    // 16-hex parent span id (traces)
}

export interface TraceTelemetryRecord extends TelemetryRecordBase {
  signal: 'trace';
  name: string;             // e.g. 'POST /api/connections/:id/runs', 'sqlite.select.runs', 'ui.action.run_launch'
  kind: 'server' | 'client' | 'internal' | 'producer' | 'consumer';
  status: 'ok' | 'error' | 'unset';
  durationMs: number;
  attrs: Record<string, string | number | boolean>;
  events?: Array<{
    ts: string;
    name: string;
    attrs?: Record<string, string | number | boolean>;
  }>;
  error?: SafeErrorInfo;
}

export interface MetricTelemetryRecord extends TelemetryRecordBase {
  signal: 'metric';
  name: string;             // e.g. 'http.server.request.duration', 'factory.run.started'
  kind: 'counter' | 'up_down_counter' | 'gauge' | 'histogram';
  unit?: string;
  attrs: Record<string, string | number | boolean>;
  value?: number;           // counter / gauge / up_down_counter
  count?: number;           // histogram count
  sum?: number;             // histogram sum
  min?: number;
  max?: number;
}

export interface LogTelemetryRecord extends TelemetryRecordBase {
  signal: 'log';
  level: 'debug' | 'info' | 'warn' | 'error';
  event: string;            // UPPER_SNAKE_CASE or dotted event code, e.g. 'LOCAL_SESSION_RETRYING'
  attrs: Record<string, string | number | boolean>;
  error?: SafeErrorInfo;
}
```

### 5.2 Centralized Sanitization and Error Normalization (`src/server/telemetry/sanitize.ts`)

All server spans, metrics, logs, and browser-ingested records pass through `sanitize.ts` before export. It replaces PR #123's opaque `safeSpan` and tiny 16-field `logger.ts` filter with a **structured allow-list + secret-pattern defense-in-depth gate**:

- **Hard-blocked attribute keys (case-insensitive substring match — always dropped):**
  `token`, `secret`, `password`, `passwd`, `cookie`, `authorization`, `auth_header`, `apikey`, `api_key`, `credential`, `private_key`, `prompt`, `transcript`, `body`, `content`, `message_text`, `diff`, `patch`, `stdout`, `stderr`, `sql_params`, `query_string`, `url.query`, `url.full`, `http.url`, `http.target`, `user_input`, `issue_body`, `pr_body`, `custom_instructions`.
- **Hard-blocked value patterns (any string value matching these is replaced with `'[REDACTED]'`):**
  `gh[pousr]_[A-Za-z0-9_]{10,}`, `github_pat_[A-Za-z0-9_]{10,}`, `Bearer\s+\S+`, `Basic\s+[A-Za-z0-9+/=]+`, `-----BEGIN [A-Z ]+PRIVATE KEY-----`, URLs containing `?` query parameters or embedded `user:pass@`.
- **Permitted structured attribute namespaces (bounded length ≤ 160 chars, primitives only):**
  - **Correlation IDs (traces & logs only — NEVER on metrics to keep cardinality bounded):** `run.id`, `session.id`, `session.row_id`, `piece.id`, `job.id`, `execution.id`, `runner.id`, `pairing.id`, `flow.id`, `connection.id`, `operation.id`, `draft.id`, `attachment.key`, `agent.id`, `skill.id`, `plugin.id`, `mcp.id`, `request.id`. Validated against opaque ID format (`^[A-Za-z0-9._:-]{1,128}$`).
  - **HTTP:** `http.request.method`, `http.route`, `http.response.status_code`, `http.response.status_class`, `server.address` (host only, never credentials/path/query), `http.aborted`.
  - **Database:** `db.system` (`sqlite`), `db.instance` (`factory` | `vault`), `db.operation` (`select` | `insert` | `update` | `delete` | `pragma` | `tx` | `backup` | `migrate`), `db.table` (validated table identifier), `db.rows_changed`, `db.slow`.
  - **Git:** `git.subcommand` (allow-listed verb e.g. `status`, `fetch`, `rebase`, `merge`, `commit`, `push`, `clone`, `worktree`, `checkout`, `reset`, `clean`, `diff`, `rev-parse`, `version`), `git.exit_code`, `git.timed_out`.
  - **Domain (Runs / Sessions / Jobs / BYOC / Capabilities / Identity / Sync):** `run.mode` (`github_managed` | `factory_managed` | `byoc`), `run.phase`, `run.state`, `run.pass_kind`, `effect.kind`, `effect.state`, `session.role`, `session.outcome`, `session.attempt`, `session.retry_count`, `session.failure_category`, `session.tool_name`, `session.tool_success`, `session.permission_kind`, `session.permission_decision`, `session.model`, `job.runtime`, `job.outcome`, `job.trigger`, `conflict.outcome`, `conflict.trigger`, `provider.name` (`github` | `azure_devops` | `mcp`), `provider.operation`, `provider.rate_limited`, `provider.retry_after_s`, `byoc.event`, `byoc.state`, `byoc.restart_attempt`, `capability.kind` (`agent` | `skill` | `plugin` | `mcp` | `loadout`), `capability.action`, `auth.provider`, `auth.flow_state`, `sse.state`, `sse.replayed_count`, `operation.name`, `operation.outcome`, `reason.code`, `error.code`, `error.category`, `count`, `duration_ms`, `cache`.
  - **Frontend UI:** `ui.route`, `ui.route.from`, `ui.route.to`, `ui.nav.trigger` (`link` | `push` | `replace` | `popstate`), `ui.action`, `ui.component`, `ui.scope_kind`, `ui.visibility`, `ui.sse.state`, `ui.sse.reconnects`, `ui.load.phase`.
- **Safe error normalization (`normalizeError(error, fallbackCode)`):**
  - Never emits raw `error.message` (which may embed untrusted provider responses, user text, or leaked tokens).
  - Extracts `type` (constructor name, validated `^[A-Za-z][A-Za-z0-9_]{0,47}$`), `code` (from `ApiFailure.code`, `GitExecError.code`, Node `errno` code, HTTP status class, or caller-provided safe code matching `^[A-Z0-9_:-]{1,64}$`, else `fallbackCode`), and `frames`: up to 6 parsed stack frames rewritten to repo-relative `src/...:<line>`, `dist/...:<line>`, `assets/...:<line>:<col>`, or `node:...:<line>` (stripping absolute host paths/usernames and stripping the header message line entirely). *(Architectural call: do not emit public browser `.map` files under `/assets/` or require `--enable-source-maps` on desktop sidecar launch; compiled `dist/`/`assets/` frames are accepted directly, and `src/...` frames appear automatically under Vitest or when a developer runs with `NODE_OPTIONS=--enable-source-maps`.)*
- **Metric cardinality guard:** `sanitizeMetricAttributes()` strips all opaque correlation IDs (`*.id`, `*.key`) so metric series remain strictly bounded by route templates and low-cardinality enums.

### 5.3 Unified `TelemetrySink`, Rolling File, SSE Tap, and SDK Wiring

- **`src/server/telemetry/sink.ts` (`TelemetrySink`):**
  - Single fan-out hub with monotonic `seq` counter and a `write(recordWithoutSeq)` method (wrapped in `try/catch` so sink faults never throw into callers).
  - **Output 1 — `stdout`:** Writes `JSON.stringify(record) + '\n'` to `process.stdout` once `attachStdout()` is called by `runCli()` when starting the HTTP server (never enabled in `desktop-sidecar.ts`, CLI subcommands `setup-code`/`rebind-github-app`, or under Vitest unless explicitly injected). Replaces `logger.ts`'s direct `console[level]()` write so logs are emitted **once** in the same NDJSON format as traces and metrics. Early boot records buffered before `attachStdout()` are flushed on attach.
  - **Output 2 — Rolling file (`<dataDir>/telemetry/otel.ndjson`):**
    - `attachFileSink(dataDir)` is called in `startServer()` as soon as `dataDir` is verified. Records emitted during early startup (before `dataDir` is ready) are held in the in-memory ring buffer and flushed into the file on attach.
    - Bounded rotation: max `10 MB` per file, 1 rotated backup (`otel.1.ndjson`), total disk cap `20 MB`, directory mode `0o700`, file mode `0o600`. Uses async append queue with an in-memory backlog cap (e.g. 1,000 pending lines); if disk lags, drops oldest queued lines and increments an internal `factory.telemetry.dropped` counter instead of growing RAM.
    - `flushAndClose()` drains pending writes within a bounded timeout (1,000 ms) during graceful shutdown.
  - **Output 3 — In-memory ring buffer + live subscriber bus:**
    - Fixed-size circular buffer (`2,000` records).
    - `query(filter)` returns recent matching records (`signal`, `source`, `traceId`, `level`, `namePrefix`, `afterSeq`, `limit`).
    - `subscribe(filter, listener)` pushes live matching records to connected SSE clients, with `closeAllStreams()` wired into server drain/shutdown (mirroring `console-bus.ts`).
- **HTTP Tap & Ingest Routes (`src/server/http/telemetry-routes.ts`, registered in `build-app.ts`):**
  - `GET /api/telemetry/config`: public, non-secret runtime browser config (`{ enabled, serviceName, serviceVersion, deploymentEnvironment, samplingRatio, ingestPath, flushIntervalMs }`). Returns `{ enabled: false, ... }` when `OTEL_SDK_DISABLED=true`.
  - `POST /api/telemetry/ingest`: accepts TypeBox-validated `application/json` batches from the Svelte portal (max 50 records, max 64 KB body; each trace record includes `startTimeUnixNano`/`endTimeUnixNano`, `traceId`, `spanId`, optional `parentSpanId`, `name`, `kind`, `status`, `attrs`, `events`, `error`; metric and log records carry their matching signal payloads). *(Architectural call on auth & unload flush:)* Requires **uniform** same-origin check (`Origin === publicOrigin` / `Sec-Fetch-Site: same-origin`), valid `X-CSRF-Token` header, AND either an authenticated owner session or an unclaimed setup pre-session — never allowing unauthenticated writes on a claimed internet-exposed instance (when signed out on a claimed instance, `401` causes the browser batcher to retain its bounded queue until sign-in completes or drop oldest cleanly, while Fastify's own `/api/auth/*` spans still capture every auth/OAuth failure). Unload flushes use `fetch('/api/telemetry/ingest', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': cachedCsrfToken }, body })` instead of `navigator.sendBeacon`, keeping CSRF verification 100% uniform without body-parser exceptions. Enforces a lightweight per-minute rate limit (600 records/min) returning `429` without error-log spam. Every record is passed through `sanitize.ts`, tagged `source: 'browser'`, and written to `TelemetrySink`. *(Architectural call on browser OTLP fan-out:)* When OTLP exporters are configured, Fastify constructs sanitized `ReadableSpan` / `ResourceMetrics` / `ReadableLogRecord` payloads preserving the browser's exact `traceId`, `spanId`, `parentSpanId`, timestamps, and resource `service.name: '<serviceName>-web'` and forwards them directly to the OTLP exporter's `export(...)` method (best-effort async), preserving exact browser→server parent-child linkage in external OTLP backends.
  - `GET /api/telemetry/recent`: owner-authenticated JSON snapshot of the ring buffer with optional query filters (`signal`, `source`, `traceId`, `level`, `namePrefix`, `afterSeq`, `limit` ≤ 500).
  - `GET /api/telemetry/stream`: owner-authenticated SSE stream (`text/event-stream`, `Cache-Control: no-store`, `Last-Event-ID` resume, same query filters as `/recent`, 15 s keepalive comments, tracked for clean close during drain).
- **Self-Exclusion Rule (Anti-Loop):**
  - `HttpInstrumentation`, `UndiciInstrumentation`, `FastifyOtelInstrumentation`, and `registerFastifyTelemetry` ignore `/api/telemetry/ingest`, `/api/telemetry/stream`, `/api/telemetry/recent`, `/api/telemetry/config`, and `/healthz` so observability traffic never generates recursive spans, metrics, or logs.
- **Custom OTel Exporters (`src/server/telemetry/exporters.ts`):**
  - `NdjsonSpanExporter` (`SpanExporter`), `NdjsonMetricExporter` (`PushMetricExporter`), and `NdjsonLogRecordExporter` (`LogRecordExporter`) translate OTel `ReadableSpan`, `ResourceMetrics`, and `ReadableLogRecord` through `sanitize.ts` into `TelemetryRecord` and call `sink.write(...)`.
  - Wired into `NodeSDK` in `sdk.ts` via `BatchSpanProcessor`, `PeriodicExportingMetricReader` (default interval `10_000 ms`, respects `OTEL_METRIC_EXPORT_INTERVAL`), and `BatchLogRecordProcessor` (plus `SimpleLogRecordProcessor` or immediate flush for `error`-level logs? Builder choice, provided shutdown always flushes).
  - When `OTEL_EXPORTER_OTLP_*_ENDPOINT` is configured, the existing OTLP exporters run in parallel as additional processors/readers (still behind `sanitize.ts`).
- **Sampling & Config (`src/server/telemetry/config.ts`):**
  - Default sampler changes from `parentbased_traceidratio (0.1)` to `parentbased_always_on` (`1.0`) so local debugging and AI agents never miss 90% of traces. Setting `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG` overrides it cleanly.
  - `OTEL_SDK_DISABLED=true` disables all SDK providers, sinks, and browser telemetry (`enabled: false`).
  - *(Architectural call on per-signal exporter vars:)* `OTEL_{TRACES,METRICS,LOGS}_EXPORTER` support `otlp` (default: emit to local NDJSON sink + fan out to OTLP when endpoint is set), `console` (alias for local NDJSON sink only, eliminating PR #123's duplicate `ConsoleLogRecordExporter` output), and `none` (suppresses both OTLP and local NDJSON export for that signal).
  - Under Vitest (`VITEST=true` or `NODE_ENV=test`), `startBackendTelemetry()` defaults to no stdout/file sink unless overrides are passed, keeping test output clean.

### 5.4 Complete Backend Instrumentation Map

| Boundary / Module | Mechanism | Spans & Events | Metrics | Logs / Migrations |
|---|---|---|---|---|
| **Process & Boot** (`bootstrap.ts`, `main.ts`) | Direct lifecycle spans + process handlers | `server.startup`, `db.pre_migration_backup`, `db.migrate`, `server.shutdown` | `factory.process.uptime` (gauge) | Normalized `UNHANDLED_REJECTION`, `UNCAUGHT_EXCEPTION`, startup/shutdown events; attach & flush file sink |
| **HTTP & SSE Edge** (`build-app.ts`, `telemetry/fastify.ts`, `http/routes.ts`, `http/problems.ts`) | `@fastify/otel` + hooks + SSE wrapper | Fastify route-template spans (`METHOD /api/...`), `sse.console.stream` (connect, replay count, keepalive/error, close) | `http.server.request.count`, `.duration`, `.error.count`, `.active` (UpDownCounter); `factory.sse.streams.active` (gauge) | `sendProblem` & `setErrorHandler` record exact `ApiFailure.code` + status + safe frames on span & log |
| **SQLite & Vault** (`persistence/open.ts`, `telemetry/sqlite.ts`) | Transparent proxy around `Database.prepare`, `.transaction`, `.exec`, `.backup` | `sqlite.<op>.<table>` (`db.instance`: `factory`\|`vault`), `sqlite.transaction`, `sqlite.backup` (zero SQL params/values) | `factory.db.query.duration`, `factory.db.query.count`, `factory.db.errors` | Slow-query warning log when query > 50 ms (`DB_SLOW_QUERY`) |
| **Git Subprocesses** (`runs/factory-managed/git-exec.ts`) | Wrapper inside `runGit` and `probeGit` | `git.exec.<subcommand>`, `git.probe` (`git.exit_code`, `git.timed_out`) | `factory.git.exec.duration`, `factory.git.exec.count` | Normalized `GitExecError` on span & log (redacted, no raw stdout/stderr) |
| **External Providers** (`provider-http.ts`, `repositories/{github,azure-devops,artifact-github}.ts`, `runs/github/rest.ts`) | Shared provider call helper + Undici client spans | `provider.github.request`, `provider.azure.request`, `artifact_branch.cas` | `factory.provider.request.duration`, `.count`, `.rate_limited` | Rate-limit & retry logs with `provider.operation`, status, `retry_after_s` |
| **Run Engine & Effect Ledger** (`runs/engine.ts`, `runs/commands.ts`, `runs/effects-runner.ts`, `runs/hydrate-costs.ts`) | Expand `domainOperation` vocabulary | `run.advance`, `run.phase`, `run.command`, `effect.reserve`, `effect.perform`, `effect.confirm`, `run.hydrate_costs` | `factory.run.{started,succeeded,failed,stopped,rejected}`, `factory.run.phase.duration`, `factory.effect.outcomes` (incl. `needs_recovery`, `abandoned`) | State transition, recovery, and cost hydration logs with `run.id`, `run.phase` |
| **GitHub-Managed Runs** (`runs/github-managed/*`) | Existing + complete coverage | `run.session` (cloud), `run.planning`, `run.piece`, `merge.execute`, `merge.resolve_conflicts` | `factory.run.session.{started,finished}`, `factory.merge.conflict.{attempts,duration}` | Correlated session/mention/conflict logs |
| **Factory-Managed Local Sessions & Console Bus** (`runs/factory-managed/{local-sessions,permission-guard,console-bus,conflicts}.ts`) | Unify `emitLog()` into `logEvent()`; add span events inside `run.session` | `run.session` with span events for `attempt.start`, `retry.scheduled`, `tool.start`, `tool.complete`, `permission.decision`, `stall.detected`, `circuit_break`, `usage.captured`; `console_bus.publish` metrics | `factory.local.sessions.{queued,active}` (gauges), `factory.local.tool.calls` (by tool & success), `factory.local.permission.decisions` (by kind & decision), `factory.local.retries`, `factory.local.circuit_breaks` | Replace disconnected `emitLog()` with OTel-correlated `logEvent()` |
| **Scheduled Jobs** (`jobs/{scheduler,github-managed,factory-managed,draft-publisher,sync}.ts`) | Expand scheduler + executors | `job.tick`, `job.schedule`, `job.execute`, `job.draft_publish`, `job.sync` | `factory.job.{started,executions,execution.duration}`, `factory.job.{queue.depth,in_flight}` | Correlated claim, lease, recovery, and draft-publish logs with `job.id`, `execution.id` |
| **BYOC Control Plane** (`byoc/{module,gateway-supervisor,worker-artifacts,copilot-flows}.ts`, `management/runtime.ts`) | Replace `[byoc]` `console[level]` callback with `logEvent()`; instrument lifecycle | `byoc.pairing`, `byoc.copilot_grant`, `byoc.gateway.spawn`, `byoc.gateway.restart`, `byoc.artifact.publish` | `factory.byoc.runners.connected` (gauge), `factory.byoc.gateway.restarts`, `factory.byoc.artifacts.published` | All `[byoc]` logs routed through OTel `logEvent()` with `runner.id`/`pairing.id` |
| **Capabilities & MCP** (`capabilities/*`) | Store & probe wrappers | `capability.<kind>.<action>`, `mcp.list_tools`, `capability.ai_generate` | `factory.capability.operations`, `factory.mcp.probe.duration`, `factory.capability.network_blocked` | Network guard blocks and store failures logged with safe codes |
| **Identity, Auth, AI Drafting & Desktop Sidecar** (`identity/*`, `management/*`) | Boundary spans + logger migration | `auth.oauth`, `auth.device_flow`, `vault.access`, `copilot.catalog`, `work_item.draft`, `work_item.draft_field`, `desktop.sidecar.ipc` | `factory.auth.flows`, `factory.draft.duration`, `factory.draft.outcomes`, `factory.copilot.catalog.duration` | Migrate remaining `console.*` in `copilot-access.ts`, trial/agent helpers, and `management/runtime.ts` |
| **Repositories, Sync & Attachments** (`repositories/{sync,access-checks,metadata-sync}.ts`, attachments) | Boundary spans | `repo.sync`, `repo.access_check`, `metadata.sync`, `attachment.upload`, `attachment.recheck` | `factory.repo.sync.duration`, `factory.metadata.outbox.depth` | Correlated sync/drift/attachment logs with `connection.id` |

### 5.5 Frontend (Svelte) OTel Architecture (`src/web/telemetry/`)

- **Exact-pinned browser dependencies (zero new npm packages):**
  - Reuse the already-pinned OTel JS v3 packages in `package.json`: `@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-trace@3.1.2` (unified Node + browser `TracerProvider` and `StackContextManager` via `#platform`), and `@opentelemetry/resources@3.1.2`.
  - *Explicitly excluded:* Legacy v2 `@opentelemetry/sdk-trace-web`, experimental `0.x` `@opentelemetry/instrumentation-document-load` (replaced by a ~30-line `PerformanceNavigationTiming` span emitter using `@opentelemetry/api`), `@opentelemetry/context-zone` (no Zone.js), `@opentelemetry/instrumentation-user-interaction` (noisy untyped DOM clicks), and client OTLP exporters (browser ships compact sanitized batches to same-origin `POST /api/telemetry/ingest` instead).
- **Bootstrap (`src/web/telemetry/bootstrap.ts`, called from `src/web/main.ts` before `mountPortal()`):**
  1. Creates a `TracerProvider` (`@opentelemetry/sdk-trace`) using default `StackContextManager` and a custom `BrowserIngestSpanProcessor` (buffers spans immediately during initial render so boot/hydration spans are never lost).
  2. Emits a `ui.document.load` span from `performance.getEntriesByType('navigation')` once `load` fires (recording DNS/connect/TTFB/DOM-interactive/load durations as safe numeric attributes).
  3. Installs global `window.addEventListener('error', ...)` and `window.addEventListener('unhandledrejection', ...)` listeners that record normalized `SafeErrorInfo` logs + increment `ui.errors.count`.
  4. Fetches `GET /api/telemetry/config` asynchronously (excluded from self-tracing). If `enabled === false` (e.g., `OTEL_SDK_DISABLED=true`), switches the browser batcher to no-op and discards buffered records; otherwise caches a CSRF token from `/api/auth/csrf` (refreshing on `403 CSRF_INVALID`), starts periodic flushing (every `2_000 ms` or `20` records, max queue `200` with drop-oldest), and flushes on `pagehide` / `visibilitychange:hidden` via `fetch('/api/telemetry/ingest', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': cachedCsrfToken }, body })`.
- **Single-point client instrumentation seams (covering all 187 UI files with minimal churn):**
  1. **Fetch & W3C propagation (`src/web/telemetry/fetch.ts`):** `tracedFetch(url, init)` wraps `fetch`: starts a `ui.http.request` client span (`ui.route` template normalized via `routes.ts` / API pattern — never raw query strings), injects W3C `traceparent` header on same-origin `/api/*` requests (skipping `/api/telemetry/*`), records HTTP status / `PortalReadError.code` / `JobsApiError.code` / `AbortError`, and increments `ui.http.request.duration` and `ui.http.request.errors`. Used directly inside `src/web/portal-read.ts` (`readPortal`) and `src/web/jobs/jobs-client.ts` (`readJson`, `mutateJson`, `fetchCsrfToken`) plus any standalone `fetch` calls in `src/web/`.
  2. **In-app navigation (`src/web/shell/navigation.svelte.ts`):** `createNavigation()` emits a `ui.navigate` span + `ui.navigation.count` metric on `go()` and `popstate` with `ui.route.from`, `ui.route.to` (template names from `routes.ts`), and `ui.nav.trigger`.
  3. **Live SSE console (`src/web/runs/console-client.ts`):** `openRunConsoleStream()` emits `ui.sse.console` lifecycle spans/events (`connecting`→`live`, `reconnecting` counter, malformed frame warning log, `done` state, `closed` duration) with `run.id`.
  4. **Explicit owner actions (`src/web/telemetry/actions.ts`):** `trackAction(actionName, attrs, work)` creates an active parent span (`ui.action.<name>`) around key owner workflows so nested CSRF + mutation `tracedFetch()` calls automatically inherit the same `traceId` all the way into Fastify → SQLite/git/provider/run-engine:
     - Shell & Auth: sign-in/setup pair, device flow start/complete, logout, scope change, command palette execute.
     - Work & Drafting: repo sync, access check, issue create/edit/close, AI draft & field-enhance (incl. abort), attachment upload/cancel.
     - Runs: run launch (standard/custom/from-issue), plan decision, run action, stop, refresh, merge, takeover, conflict recovery.
     - Jobs & Artifact Branch: job create/edit/toggle/delete/run-now/sync, draft publish/discard, artifact-branch initialize/recheck/acknowledge-drift.
     - Capabilities & BYOC: agent/skill/plugin/MCP create/edit/archive/restore/AI-generate/list-tools/loadouts, runner pair/grant/edit/delete, instance/BYOC settings save.
     - Insights: range/tab/filter change, runs drawer open.
  5. **Browser structured logger (`src/web/telemetry/logger.ts`):** `logUiEvent(level, event, attrs, error?)` replaces the 4 existing `console.error` sites (`Management.svelte`, `DefaultLoadouts.svelte`, `IssuesPage.svelte`, `scope-sync.ts`) and ships correlated logs through the same ingest batcher.

### 5.6 Testing, Verification, and Documentation

- **Backend unit & contract tests (`src/server/telemetry/*.test.ts`):**
  - Import-order test proving `bootstrap.ts` initializes OTel before Fastify/HTTP imports.
  - Privacy canary suite verifying tokens (`ghp_...`, `github_pat_...`, `Bearer ...`, `Basic ...`), cookies, vault keys, prompts, transcripts, URL query strings, raw SQL params, and untrusted exception messages are **never** emitted across spans, metrics, logs, stack frames, stdout, rolling file, or SSE.
  - Sink & rotation tests: NDJSON schema validity, `seq` ordering, 10 MB file rotation + 20 MB cap, ring buffer wrap-around, SSE `Last-Event-ID` resume & query filtering, drop-on-backpressure behavior, shutdown flush.
  - Self-exclusion test: calling `/api/telemetry/*` and `/healthz` creates zero telemetry records.
  - Boundary tests: SQLite proxy (table/op spans, zero params, slow-query log), `git-exec` spans, `local-sessions` unified logs + tool/permission events, BYOC logs/spans, provider HTTP spans, `OTEL_SDK_DISABLED=true`, and OTLP parallel fan-out with in-memory exporters.
- **Frontend Vitest browser tests (`src/web/telemetry/*.test.ts`):**
  - Provider mounts before `AppShell`, injects valid W3C `traceparent` on `readPortal` & `jobs-client`, correlates `trackAction` → `tracedFetch`, emits navigation/document-load/SSE/global-error telemetry, respects `enabled: false` no-op, flushes via `fetch(..., { keepalive: true })` with `X-CSRF-Token` on `pagehide`, retains/drops bounded queue cleanly on `401`, and passes browser privacy canaries.
- **Playwright end-to-end correlation test:**
  - Triggers a real UI action in the Svelte portal, reads `GET /api/telemetry/recent` (and inspects `<dataDir>/telemetry/otel.ndjson`), and asserts **one shared `traceId`** links `source: 'browser'` (`ui.action.*` + `ui.http.request`) to `source: 'server'` (Fastify route + `sqlite.*` / domain span + log).
- **Quality gates:** `npm run check`, `npm run coverage` (≥95% lines/statements/branches/functions for both server & UI), `npm run build` (reporting exact Vite bundle delta), `npm run test:browser`, and verifying zero stray `console.(log|warn|error|info|debug)` in production `src/server/` and `src/web/` (outside `sink.ts` / CLI interactive prompts).
- **Documentation updates:**
  - Add proposed ADR `docs/adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md` and register it in `docs/adr/README.md`.
  - Add Mermaid diagram `docs/architecture/diagrams/telemetry-flow.mmd` and update `docs/architecture/README.md` and `docs/architecture/threat-model.md`.
  - Document NDJSON sink format, `<dataDir>/telemetry/otel.ndjson`, `/api/telemetry/{stream,recent}`, standard `OTEL_*` variables, and an external OTLP collector recipe in `README.md`.
  - Add `telemetry sink` to `GLOSSARY.md` if used in code/docs.

---

## 6. What Is Left to the Builder

The builder/planner has freedom to decide:
- Exact file decomposition inside `src/server/telemetry/` and `src/web/telemetry/` (beyond the core boundaries above).
- Exact TypeBox schema field ordering and validation error codes for `src/shared/api/telemetry-schemas.ts`.
- Exact SQL regex / parser implementation for extracting verb and primary table name in `telemetry/sqlite.ts` (falling back to `'unknown'` for complex CTEs without failing).
- Whether `sqlite.*` emits spans for every query or applies a configurable micro-threshold for noisy pragma/heartbeat reads (provided transactions, writes, errors, and slow queries are always traced).
- Exact histogram bucket boundaries and periodic metric flush interval tuning (respecting `OTEL_METRIC_EXPORT_INTERVAL`).
- How implementation work is sliced into incremental, testable tasks/commits while preserving 95% coverage at every step.
