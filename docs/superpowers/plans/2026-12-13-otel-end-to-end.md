# End-to-End OpenTelemetry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement full, vendor-neutral OpenTelemetry traces, metrics, and correlated logs across the Svelte 5 portal and Fastify 5 backend, propagating all signals into a unified NDJSON console sink (`stdout` + bounded rolling `<dataDir>/telemetry/otel.ndjson` + owner-authenticated `/api/telemetry/{stream,recent}` SSE ring buffer) with optional OTLP fan-out.

**Architecture:** Build directly on PR #123's merged Node OTel foundation (`d108161b`), replacing its destructive span/log scrubbers with one centralized ADR 0023 sanitization & safe-error gate (`sanitize.ts`), adding a unified `TelemetrySink` hub behind three custom NDJSON OTel exporters, instrumenting high-leverage backend boundaries (SQLite/vault proxy, `git-exec`, provider HTTP, SSE console bus, runs/local-sessions, jobs, BYOC, capabilities, identity/drafting), and adding a lean browser OTel provider in `src/web/telemetry/` reusing the already-pinned OTel JS v3 packages (`@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-trace@3.1.2`, `@opentelemetry/resources@3.1.2`, no Zone.js) bridged via `POST /api/telemetry/ingest`.

**Tech Stack:** Node 24.22.3, Fastify 5.12.8, TypeBox 1.4.7, better-sqlite3 13.2.0, Svelte 5.58.0, Vite 8.3.8, OpenTelemetry JS v3 (`@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-node@0.302.0`, `@opentelemetry/sdk-trace@3.1.2`, `@opentelemetry/sdk-metrics@3.1.2`, `@opentelemetry/sdk-logs@3.1.2`, `@opentelemetry/resources@3.1.2`, `@fastify/otel@1.0.3`), Vitest 5.1.1 (Node + browser), Playwright 1.65.1.

**Spec:** [docs/superpowers/specs/2026-12-13-otel-end-to-end-design.md](../specs/2026-12-13-otel-end-to-end-design.md)

## Global Constraints

- **Node & Dependencies:** Run all commands on pinned Node `24.22.3`; reuse already-pinned OTel JS v3 packages in `package.json` (`@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-trace@3.1.2`, `@opentelemetry/resources@3.1.2`) — add zero new npm dependencies (ADR 0024).
- **No Feature Flags (ADR 0011):** Local NDJSON sink is always on by default at 100% sampling (`parentbased_always_on`) in server runtime, controlled solely by standard `OTEL_*` variables (`OTEL_SDK_DISABLED`, `OTEL_TRACES_SAMPLER*`, `OTEL_EXPORTER_OTLP_*`, `OTEL_{TRACES,METRICS,LOGS}_EXPORTER`, `OTEL_METRIC_EXPORT_INTERVAL`).
- **ADR 0023 Privacy Boundary:** Every server and browser record passes through `src/server/telemetry/sanitize.ts` before export. Zero tokens, cookies, auth headers, vault secrets, prompts, transcripts, URL query strings, SQL params, or raw untrusted exception messages may appear in any sink or OTLP payload.
- **Process `stdout` IPC Safety:** `bootstrap.ts` never attaches `stdout` eagerly; `runCli()` attaches `stdout` NDJSON exclusively when starting the HTTP server (never in `desktop-sidecar.ts`, `setup-code`, `rebind-github-app`, or Vitest).
- **Test Silence & Coverage:** Under Vitest (`VITEST=true` or `NODE_ENV=test`), no stdout or rolling-file writers attach unless explicitly injected. Maintain ≥95% lines/statements/branches/functions coverage separately for server and Svelte UI (`npm run coverage`), clean `npm run check`, clean `npm run build`, and passing `npm run test:browser`.
- **Container Allowlist:** Every new file/directory under `src/` must be added to `.containerignore` (`!dir/`, `dir/**`, `!dir/file.ts`).
- **Commit Trailer:** Every git commit includes `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Review Focus

1. **Desktop sidecar & CLI `stdout` framing safety:** Importing `bootstrap.ts` in `desktop-sidecar.ts` or running `setup-code` emits zero NDJSON bytes to `stdout` (preserving Tauri's 33-byte `ready <port>\n` frame), while still writing `<dataDir>/telemetry/otel.ndjson`. *(Pinned in Task 3)*
2. **Self-tracing recursion prevention:** Calls to `/api/telemetry/{config,ingest,recent,stream}` and `/healthz` emit zero new HTTP/Fastify spans, metrics, or logs. *(Pinned in Task 4)*
3. **Rolling-file disk cap & I/O fault resilience:** Crossing 10 MB rotates `otel.ndjson` → `otel.1.ndjson` (20 MB total cap), and write/rename failures or backpressure > 1,000 queued lines increment `factory.telemetry.dropped` without throwing or blocking. *(Pinned in Task 2)*
4. **Defense-in-depth secret/content scrubbing:** Tokens (`ghp_`, `github_pat_`, `Bearer `, `Basic `), cookies, `?token=` query strings, SQL bind values, raw exception messages, and browser-submitted forbidden keys are scrubbed across stdout, file, SSE, and OTLP while keeping `type`, `code`, and repo-relative `file:line` stack frames. *(Pinned in Tasks 1, 4, 5)*
5. **Browser batcher resilience (`401`, `403 CSRF_INVALID`, `pagehide`):** On `401` (signed-out claimed instance), the queue stays capped at 200 (drop-oldest) with no retry storm or uncaught rejection; on `403 CSRF_INVALID`, it refreshes `/api/auth/csrf` once; on `pagehide`, it flushes via `fetch(..., { keepalive: true })` with `X-CSRF-Token`. *(Pinned in Task 7)*

---

## File Structure Map

- **Shared schemas (`src/shared/api/`):**
  - `telemetry-schemas.ts` (new): TypeBox wire schemas for `TelemetryRecord`, `TelemetryConfigResponse`, `TelemetryIngestRequest`, `TelemetryRecentResponse`, `TelemetryQuery`.
  - `schemas.ts` (modify): re-export telemetry schemas.
- **Backend telemetry core (`src/server/telemetry/`):**
  - `sanitize.ts` + `sanitize.test.ts` (new): centralized ADR 0023 attribute/name/error sanitizer & stack-frame normalizer.
  - `sink.ts` + `sink.test.ts` (new): unified `TelemetrySink` (deferred `stdout`, 10 MB × 2 rolling `<dataDir>/telemetry/otel.ndjson`, 2,000-record ring buffer, live subscriber bus).
  - `exporters.ts` + `exporters.test.ts` (new/update): `NdjsonSpanExporter`, `NdjsonMetricExporter`, `NdjsonLogRecordExporter`, and `forwardBrowserRecordsToOtlp`.
  - `sqlite.ts` + `sqlite.test.ts` (new): transparent `better-sqlite3` proxy (`prepare`, `transaction`, `exec`, `backup`).
  - `config.ts`, `sdk.ts`, `logger.ts`, `errors.ts`, `fastify.ts`, `domain.ts` + colocated `.test.ts` (modify): upgrade PR #123 foundation to unified sink, rich safe vocabulary, self-exclusion, and OTel-only logging.
- **Backend HTTP & wiring (`src/server/`):**
  - `http/telemetry-routes.ts` + `http/telemetry-routes.test.ts` (new): `/api/telemetry/{config,ingest,recent,stream}` routes.
  - `bootstrap.ts`, `main.ts`, `build-app.ts`, `http/problems.ts`, `http/routes.ts`, `management/desktop-sidecar.ts`, `management/runtime.ts`, `persistence/open.ts`, `provider-http.ts`, `runs/*`, `jobs/*`, `byoc/*`, `capabilities/*`, `identity/*`, `repositories/*` (modify).
- **Frontend telemetry (`src/web/telemetry/`):**
  - `bootstrap.ts`, `fetch.ts`, `actions.ts`, `logger.ts`, `telemetry.test.ts`, `telemetry.e2e.test.ts` (new).
  - `main.ts`, `portal-read.ts`, `jobs/jobs-client.ts`, `shell/navigation.svelte.ts`, `runs/console-client.ts`, and workflow pages/components (modify).
- **Build & Docs:**
  - `.containerignore` (modify).
  - `docs/adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md` (new), `docs/adr/README.md`, `docs/architecture/diagrams/telemetry-flow.mmd` (new), `docs/architecture/README.md`, `docs/architecture/threat-model.md`, `GLOSSARY.md`, `README.md`.

---

### Task 1: Shared Wire Schemas, Centralized Sanitizer & Safe Logger/Error Upgrade

**Files:**
- Create: `src/shared/api/telemetry-schemas.ts`
- Modify: `src/shared/api/schemas.ts`
- Create: `src/server/telemetry/sanitize.ts`
- Create: `src/server/telemetry/sanitize.test.ts`
- Modify: `src/server/telemetry/errors.ts`
- Modify: `src/server/telemetry/logger.ts`
- Modify: `src/server/telemetry/logger.test.ts`

**Interfaces:**
- Consumes: `@opentelemetry/api`, `typebox`
- Produces:
  - `src/shared/api/telemetry-schemas.ts`: `SafeErrorInfoSchema`, `BrowserIngestRecordSchema`, `TelemetryRecordSchema`, `TelemetryConfigResponseSchema`, `TelemetryIngestRequestSchema`, `TelemetryRecentResponseSchema`, `TelemetryQuerySchema` and their `Static<...>` types (`SafeErrorInfo`, `BrowserIngestRecord`, `TelemetryRecord`, `TraceTelemetryRecord`, `MetricTelemetryRecord`, `LogTelemetryRecord`, `TelemetryConfigResponse`, `TelemetryIngestRequest`, `TelemetryRecentResponse`, `TelemetryQuery`).
  - `src/server/telemetry/sanitize.ts`:
    - `sanitizeAttributes(attrs: Record<string, unknown>, options?: { forMetric?: boolean }): Record<string, string | number | boolean>`
    - `sanitizeSpanName(name: string, kind: SpanKind): string`
    - `redactString(value: string): string`
    - `normalizeError(error: unknown, fallbackCode?: string): SafeErrorInfo`
  - `src/server/telemetry/errors.ts`:
    - `recordSafeFailure(errorOrCode: unknown, level?: LogLevel, attrs?: Record<string, unknown>): SafeErrorInfo`
    - `getRecordedErrorInfo(span: object): SafeErrorInfo | undefined`
  - `src/server/telemetry/logger.ts`:
    - `logEvent(level: LogLevel, event: string, attrs?: Record<string, unknown>, error?: unknown): void`

- [ ] **Step 1: Write failing tests in `src/server/telemetry/sanitize.test.ts`**

Test cases (with exact spec values):
1. Drops every hard-blocked key regardless of casing (`token`, `Authorization`, `cookie`, `api_key`, `secret`, `prompt`, `transcript`, `issue_body`, `url.query`, `http.url`, `stdout`, `stderr`, `sql_params`).
2. Redacts secret value patterns in allowed keys (`ghp_abcdefghij1234`, `github_pat_abcdefghij1234`, `Bearer secret.jwt.token`, `Basic dXNlcjpwYXNz`, `-----BEGIN RSA PRIVATE KEY-----`, `https://api.github.com/repos?token=abc`) to `'[REDACTED]'`.
3. Preserves allowed structural attributes and opaque IDs (`run.id`, `session.id`, `job.id`, `runner.id`, `connection.id`, `db.table`, `git.subcommand`, `ui.action`, `http.route`, `session.tool_name`) when `forMetric: false`, and strips all `*.id` / `*.key` correlation IDs when `forMetric: true`.
4. `normalizeError(new ApiFailure('RATE_LIMITED'), 'FALLBACK')` returns `{ type: 'ApiFailure', code: 'RATE_LIMITED', frames: [...] }` with ≤6 repo-relative `src/...:<line>` / `dist/...:<line>` / `assets/...:<line>:<col>` / `node:...:<line>` frames and zero raw message text even when `error.message` contains `ghp_secret1234567890` or `Bearer topsecret`.
5. `normalizeError` handles nested `cause` chains without leaking raw cause messages, extracts Node `errno` codes (`ENOENT`), and strips Windows/POSIX absolute home paths (`C:\Users\alice\...`, `/home/alice/...`).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/server/telemetry/sanitize.test.ts`
Expected: FAIL with module not found for `./sanitize.js`.

- [ ] **Step 3: Create `src/shared/api/telemetry-schemas.ts` and re-export in `src/shared/api/schemas.ts`**

Define strict TypeBox schemas matching Section 5.1 of the spec:
- `TelemetryIngestRequestSchema`: `records: Type.Array(BrowserIngestRecordSchema, { minItems: 1, maxItems: 50 })` where trace items include `startTimeUnixNano` and `endTimeUnixNano` (for lossless OTLP forwarding), `traceId` (`^[0-9a-f]{32}$`), `spanId` (`^[0-9a-f]{16}$`), optional `parentSpanId` (`^[0-9a-f]{16}$`), `name`, `kind`, `status`, `durationMs`, `attrs`, optional `events`, optional `error`.
- `TelemetryConfigResponseSchema`: `{ enabled, serviceName, serviceVersion, deploymentEnvironment, samplingRatio, ingestPath, flushIntervalMs }`.
- `TelemetryQuerySchema`: optional `signal` (`trace|metric|log`), `source` (`server|browser`), `traceId` (32-hex), `level` (`debug|info|warn|error`), `namePrefix` (max 80 chars), `afterSeq` (non-negative int string), `limit` (`1..500`).

- [ ] **Step 4: Implement `src/server/telemetry/sanitize.ts`**

Implement `sanitizeAttributes`, `sanitizeSpanName`, `redactString`, and `normalizeError` using the exact hard-blocked key list, secret regexes, permitted namespaces, opaque ID regex (`^[A-Za-z0-9._:-]{1,128}$`), length cap (`160`), and stack-frame normalizer (≤6 frames, repo-relative `src/...`, `dist/...`, `assets/...`, `node:...`) from Spec §5.2.

- [ ] **Step 5: Upgrade `src/server/telemetry/errors.ts` and `src/server/telemetry/logger.ts` and update `logger.test.ts`**

- `errors.ts`: `recordSafeFailure(errorOrCode, level = 'error', attrs = {})` accepts either a safe string code OR an `Error`/`ApiFailure`/`GitExecError`/unknown error, normalizes via `normalizeError`, stores `SafeErrorInfo` in a `WeakMap<object, SafeErrorInfo>` keyed by span (`getRecordedErrorInfo`), records a safe exception (`new Error(info.code)`) + `ERROR` status on the active span (or temporary `application.error` span if none active), and emits a single correlated `logEvent(level, 'OPERATION_FAILED', { ...attrs, 'error.code': info.code, 'error.type': info.type }, errorOrCode)`.
- `logger.ts`: **Remove the direct `console[level](line)` call** (preventing duplicate output once `NdjsonLogRecordExporter` feeds `TelemetrySink`); emit exclusively via `logs.getLogger('software-factory').emit(...)` with `sanitizeAttributes(attrs)`, `trace_id`/`span_id` from active span context, and optional normalized `error` attributes (`error.type`, `error.code`, `error.frames`). Accept dotted or `UPPER_SNAKE_CASE` safe event codes (`^[A-Za-z][A-Za-z0-9_.-]{0,79}$`).
- Update `src/server/telemetry/logger.test.ts` to assert OTel Logs API emission, structured attribute preservation, secret/prompt canary scrubbing, `SafeErrorInfo` stack frames, and zero direct `console.*` calls.

- [ ] **Step 6: Run tests to verify Task 1 passes**

Run: `npx vitest run src/server/telemetry/sanitize.test.ts src/server/telemetry/logger.test.ts`
Expected: PASS (all tests green).

- [ ] **Step 7: Commit Task 1**

```bash
git add src/shared/api/telemetry-schemas.ts src/shared/api/schemas.ts src/server/telemetry/sanitize.ts src/server/telemetry/sanitize.test.ts src/server/telemetry/errors.ts src/server/telemetry/logger.ts src/server/telemetry/logger.test.ts
git commit -m "feat(telemetry): add shared schemas, centralized sanitizer, and safe error/log pipeline" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 2: Unified `TelemetrySink` (Stdout, Rolling File, Ring Buffer, SSE Bus) & Custom NDJSON OTel Exporters

**Files:**
- Create: `src/server/telemetry/sink.ts`
- Create: `src/server/telemetry/sink.test.ts`
- Create: `src/server/telemetry/exporters.ts`
- Modify: `src/server/telemetry/exporters.test.ts`

**Interfaces:**
- Consumes: `TelemetryRecord`, `TelemetryQuery` (Task 1), `sanitizeAttributes`, `sanitizeSpanName`, `getRecordedErrorInfo` (Task 1)
- Produces:
  - `src/server/telemetry/sink.ts`:
    - `createTelemetrySink(options?: TelemetrySinkOptions): TelemetrySink`
    - `TelemetrySink` methods: `write(record: Omit<TelemetryRecord, 'seq'>): TelemetryRecord`, `attachStdout(stream?: Pick<NodeJS.WriteStream, 'write'>): void`, `attachFileSink(dataDir: string): void`, `query(filter?: TelemetrySinkFilter): TelemetryRecord[]`, `subscribe(filter: TelemetrySinkFilter, listener: (record: TelemetryRecord) => void): () => void`, `trackStream(closeFn: () => void): () => void`, `closeAllStreams(): void`, `droppedCount(): number`, `flushAndClose(timeoutMs?: number): Promise<void>`
  - `src/server/telemetry/exporters.ts`:
    - `NdjsonSpanExporter`, `NdjsonMetricExporter`, `NdjsonLogRecordExporter`
    - `forwardBrowserRecordsToOtlp(records: readonly BrowserIngestRecord[], serviceConfig: { serviceName: string; serviceVersion: string; deploymentEnvironment: string }, exporters: { trace?: SpanExporter; metric?: PushMetricExporter; log?: LogRecordExporter }): void`

- [ ] **Step 1: Write failing tests in `src/server/telemetry/sink.test.ts` and `src/server/telemetry/exporters.test.ts`**

Test cases (including **Review Focus #3**):
1. `sink.test.ts`:
   - Assigns monotonic `seq` starting at 1; `write()` never throws even if a subscriber or stdout throws.
   - Early-boot buffering: records written before `attachStdout()` and `attachFileSink(tmpDir)` are flushed into stdout and `<tmpDir>/telemetry/otel.ndjson` in `seq` order once attached.
   - Directory permissions (`0o700` on POSIX) and file creation at `<dataDir>/telemetry/otel.ndjson` (valid single-line NDJSON).
   - **Review Focus #3 (rotation & fault resilience):** With configurable `maxFileBytes` (default `10 * 1024 * 1024`, overridden to `1024` in test), writing past threshold rotates `otel.ndjson` → `otel.1.ndjson` and caps total files to 2 (20 MB cap at default); exceeding `maxPendingFileLines` (`1_000`, overridden to `5` in test) or simulating file-write `EPERM`/`ENOSPC` drops oldest queued lines and increments `droppedCount()` without throwing.
   - Ring buffer caps at `2_000` records (overrideable in test), wraps cleanly, and `query({ signal, source, traceId, level, namePrefix, afterSeq, limit })` filters accurately.
   - `subscribe()` pushes matching live records and `closeAllStreams()` closes all tracked SSE streams.
   - `flushAndClose()` drains pending writes within timeout.
2. `exporters.test.ts`:
   - `NdjsonSpanExporter`, `NdjsonMetricExporter`, and `NdjsonLogRecordExporter` emit valid sanitized `TelemetryRecord` objects into `TelemetrySink` for all 3 signals, preserving `traceId`/`spanId`/`parentSpanId`, span events, `SafeErrorInfo`, and metric counter/gauge/histogram values while stripping correlation IDs from metrics.
   - `forwardBrowserRecordsToOtlp` passes synthetic `ReadableSpan` / `ReadableLogRecord` / `ResourceMetrics` to mock OTLP exporters preserving exact browser `traceId`, `spanId`, `parentSpanId`, timestamps, and `service.name: 'software-factory-web'`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/telemetry/sink.test.ts src/server/telemetry/exporters.test.ts`
Expected: FAIL with missing `./sink.js` and `./exporters.js`.

- [ ] **Step 3: Implement `src/server/telemetry/sink.ts`**

Implement `createTelemetrySink` with default `ringCapacity = 2_000`, `maxFileBytes = 10 * 1024 * 1024`, `maxPendingFileLines = 1_000`, single-file backup `otel.1.ndjson`, serialized async `fs/promises` append/rotate pump, and bounded `flushAndClose(1_000)`. Never attach `stdout` or disk automatically inside `createTelemetrySink()`.

- [ ] **Step 4: Implement `src/server/telemetry/exporters.ts`**

Implement `NdjsonSpanExporter` (`SpanExporter`), `NdjsonMetricExporter` (`PushMetricExporter`, cumulative temporality), `NdjsonLogRecordExporter` (`LogRecordExporter`), and `forwardBrowserRecordsToOtlp(...)`. Route every attribute/name/error through `sanitize.ts` before calling `sink.write(...)` or OTLP `export(...)`.

- [ ] **Step 5: Run tests to verify Task 2 passes**

Run: `npx vitest run src/server/telemetry/sink.test.ts src/server/telemetry/exporters.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit Task 2**

```bash
git add src/server/telemetry/sink.ts src/server/telemetry/sink.test.ts src/server/telemetry/exporters.ts src/server/telemetry/exporters.test.ts
git commit -m "feat(telemetry): add unified NDJSON sink with rolling file, ring buffer, and OTel exporters" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 3: Backend OTel Config, `NodeSDK` Wiring, Deferred `stdout`/File Lifecycle & Sidecar Safety

**Files:**
- Modify: `src/server/telemetry/config.ts`
- Modify: `src/server/telemetry/config.test.ts`
- Modify: `src/server/telemetry/sdk.ts`
- Modify: `src/server/telemetry/sdk.test.ts`
- Modify: `src/server/bootstrap.ts`
- Modify: `src/server/main.ts`
- Modify: `src/server/main-telemetry.test.ts`
- Modify: `src/server/management/desktop-sidecar.test.ts`

**Interfaces:**
- Consumes: `createTelemetrySink`, `TelemetrySink`, `Ndjson*Exporter`, `forwardBrowserRecordsToOtlp` (Task 2), `sanitize.ts` (Task 1)
- Produces:
  - `src/server/telemetry/config.ts`: `BackendTelemetryConfig` with `tracesExporter`, `metricsExporter`, `logsExporter` (`'otlp' | 'console' | 'none'`), `metricExportIntervalMs` (default `10_000`), `sampler` (default `'parentbased_always_on'`), `isTestRuntime: boolean`.
  - `src/server/telemetry/sdk.ts`: `BackendTelemetry` returning `{ config, sink, attachStdout, attachFileSink, forwardBrowserRecords, shutdown }`.
  - `src/server/bootstrap.ts`: exports `backendTelemetry`, `backendTelemetryReady`, `attachTelemetryStdout`, `attachTelemetryFileSink`, `shutdownBackendTelemetry`.

- [ ] **Step 1: Write/update failing tests in `config.test.ts`, `sdk.test.ts`, `main-telemetry.test.ts`, and `desktop-sidecar.test.ts`**

Test cases (including **Review Focus #1**):
1. `config.test.ts`: default sampler is `parentbased_always_on`; `OTEL_{TRACES,METRICS,LOGS}_EXPORTER` parse `otlp|console|none`; `OTEL_METRIC_EXPORT_INTERVAL` parses positive ms (default `10_000`, min `1_000`); `OTEL_SDK_DISABLED=true` sets `disabled: true`.
2. `sdk.test.ts`:
   - Default (unconfigured OTLP) registers `NdjsonSpanExporter`, `NdjsonMetricExporter`, `NdjsonLogRecordExporter` into `telemetry.sink` without any OTLP error; `OTEL_LOGS_EXPORTER=console` does NOT emit duplicate logs; `OTEL_TRACES_EXPORTER=none` suppresses trace export to both sink and OTLP; `OTEL_SDK_DISABLED=true` returns no-op sink & providers.
   - `HttpInstrumentation`, `UndiciInstrumentation`, and `FastifyOtelInstrumentation` ignore `/api/telemetry/*` and `/healthz`.
   - When OTLP endpoint is set, both local NDJSON sink and OTLP exporter receive sanitized records; `privacyProcessor` preserves descriptive span names and safe attributes from `sanitize.ts` instead of overwriting to `'operation'`.
3. **Review Focus #1 (`main-telemetry.test.ts` & `desktop-sidecar.test.ts`):**
   - Spawning/invoking `setup-code` writes ONLY the bare setup code to `stdout` (zero NDJSON lines).
   - Running `runDesktopSidecar(...)` writes ONLY `ready <port>\n` to the readiness stream (zero NDJSON bytes on `stdout`), while creating `<dataDir>/telemetry/otel.ndjson` with startup telemetry records.
   - Running `runCli()` in normal HTTP server mode attaches both `stdout` NDJSON and `<dataDir>/telemetry/otel.ndjson`, emits `server.startup` / `server.shutdown` spans, and flushes cleanly on `close()`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/telemetry/config.test.ts src/server/telemetry/sdk.test.ts src/server/main-telemetry.test.ts src/server/management/desktop-sidecar.test.ts`
Expected: FAIL on new assertions.

- [ ] **Step 3: Update `src/server/telemetry/config.ts` and `src/server/telemetry/sdk.ts`**

- `config.ts`: default `sampler` to `'parentbased_always_on'`, parse `OTEL_TRACES_EXPORTER` / `OTEL_METRICS_EXPORTER` / `OTEL_LOGS_EXPORTER`, `OTEL_METRIC_EXPORT_INTERVAL`, and detect `isTestRuntime = env['VITEST'] === 'true' || env['NODE_ENV'] === 'test'`.
- `sdk.ts`:
  - Replace PR #123's destructive `safeSpan` with a `sanitizeSpan(span)` wrapper backed by `sanitize.ts` (preserving descriptive names, safe attrs, events, and `getRecordedErrorInfo(span)`).
  - Create `TelemetrySink`, register `NdjsonSpanExporter` / `NdjsonMetricExporter` / `NdjsonLogRecordExporter` for each signal whose exporter is not `'none'`, and register OTLP exporters in parallel when `exporter === 'otlp'` and an endpoint is configured.
  - Add `ignoreIncomingRequestHook` / `ignoreRequest` on HTTP/Fastify instrumentations for `/healthz` and `/api/telemetry/*`.
  - Remove `ConsoleLogRecordExporter` (eliminating duplicate console logs).
  - Return `{ config, sink, attachStdout, attachFileSink, forwardBrowserRecords, shutdown }` where `shutdown()` flushes `sdk.shutdown()` then `sink.closeAllStreams()` then `sink.flushAndClose(1_000)`.

- [ ] **Step 4: Update `src/server/bootstrap.ts` and `src/server/main.ts`**

- `bootstrap.ts`: export `backendTelemetry`, `attachTelemetryStdout`, `attachTelemetryFileSink`, `shutdownBackendTelemetry`; do NOT call `attachStdout()` at import time.
- `main.ts`:
  - In `startServer()`: call `attachTelemetryFileSink(dataDir)` right after `verifyDataDirectory(dataDir, ...)` (skipped if `backendTelemetry.config.isTestRuntime`); wrap startup, pre-migration backup (`db.pre_migration_backup`), migration (`db.migrate`), and `close()` (`server.shutdown`) in spans; pass `telemetry: backendTelemetry` into `buildApp(...)`; close telemetry streams during drain.
  - In `runCli()`: call `attachTelemetryStdout()` ONLY after the `setup-code` and `rebind-github-app` branches, right before `startServer(...)`.

- [ ] **Step 5: Run tests to verify Task 3 passes**

Run: `npx vitest run src/server/telemetry/config.test.ts src/server/telemetry/sdk.test.ts src/server/main-telemetry.test.ts src/server/main.test.ts src/server/management/desktop-sidecar.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit Task 3**

```bash
git add src/server/telemetry/config.ts src/server/telemetry/config.test.ts src/server/telemetry/sdk.ts src/server/telemetry/sdk.test.ts src/server/bootstrap.ts src/server/main.ts src/server/main-telemetry.test.ts src/server/management/desktop-sidecar.test.ts
git commit -m "feat(telemetry): wire always-on local NDJSON sink with deferred stdout and sidecar safety" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 4: Fastify Telemetry Routes (`/api/telemetry/{config,ingest,recent,stream}`), Self-Exclusion & HTTP Error Hooks

**Files:**
- Create: `src/server/http/telemetry-routes.ts`
- Create: `src/server/http/telemetry-routes.test.ts`
- Modify: `src/server/telemetry/fastify.ts`
- Modify: `src/server/telemetry/fastify.test.ts`
- Modify: `src/server/http/problems.ts`
- Modify: `src/server/build-app.ts`
- Modify: `src/server/build-app.test.ts`

**Interfaces:**
- Consumes: `BackendTelemetry` (Task 3), `Telemetry*Schema` (Task 1), `sanitizeAttributes`, `normalizeError`, `recordSafeFailure` (Task 1), `sessionId` from `src/server/http/routes.ts`
- Produces:
  - `src/server/http/telemetry-routes.ts`: `registerTelemetryRoutes(app: FastifyInstance, options: TelemetryRoutesOptions): void` registering:
    - `GET /api/telemetry/config` (unauthenticated, non-secret `TelemetryConfigResponse`, `Cache-Control: no-store`)
    - `POST /api/telemetry/ingest` (same-origin + `X-CSRF-Token` + owner session or unclaimed setup pre-session, bodyLimit `65_536`, max 50 records, 600 records/min rate limit → `429`, runs `sanitize.ts`, tags `source: 'browser'`, writes to `sink` + calls `forwardBrowserRecords`)
    - `GET /api/telemetry/recent` (owner-authenticated JSON snapshot filtered by `TelemetryQuery`)
    - `GET /api/telemetry/stream` (owner-authenticated SSE with `Last-Event-ID` resume, query filters, 15s keepalive, tracked via `sink.trackStream()`)

- [ ] **Step 1: Write failing tests in `src/server/http/telemetry-routes.test.ts` and update `fastify.test.ts` / `build-app.test.ts`**

Test cases (including **Review Focus #2 & #4**):
1. `GET /api/telemetry/config` returns non-secret config (`enabled: true` normally, `enabled: false` when `OTEL_SDK_DISABLED=true`, zero endpoints/tokens/headers).
2. `POST /api/telemetry/ingest`:
   - Rejects missing/invalid `X-CSRF-Token` (`403`), cross-origin `Origin`/`Sec-Fetch-Site` (`403`), unauthenticated request on a claimed instance (`401`), >50 records or >64 KB (`400`/`413`), and >600 records/min (`429`).
   - Accepts valid authenticated (or unclaimed setup pre-session) batch, **Review Focus #4:** scrubs secret tokens & forbidden keys from browser attrs/errors, tags `source: 'browser'`, stores in `sink`, and invokes `forwardBrowserRecords`.
3. `GET /api/telemetry/recent` requires owner auth (`401` when signed out), filters by `signal`, `source`, `traceId`, `level`, `namePrefix`, `afterSeq`, and caps `limit` at 500.
4. `GET /api/telemetry/stream` requires owner auth, replays matching records after `Last-Event-ID`, streams newly written records as `id: <seq>\nevent: telemetry\ndata: <json>\n\n`, and closes cleanly on `sink.closeAllStreams()`.
5. **Review Focus #2 (self-exclusion):** Calling `GET /api/telemetry/config`, `POST /api/telemetry/ingest`, `GET /api/telemetry/recent`, `GET /api/telemetry/stream`, and `GET /healthz` produces **zero** HTTP request spans, HTTP metrics, or log events in `sink` / in-memory exporters.
6. `problems.ts` & `build-app.ts`: throwing `ApiFailure('RUN_ALREADY_ACTIVE')` or an unexpected `TypeError` records real `type`, `code`, and safe `file:line` frames on the span and log without leaking raw error message secrets.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/http/telemetry-routes.test.ts src/server/telemetry/fastify.test.ts src/server/build-app.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/http/telemetry-routes.ts`**

Follow the exact SSE headers/keepalive/drain pattern from `routes.ts:268-433` (`/api/runs/:id/console/stream`) and auth/CSRF helpers from `routes.ts` / `management-routes.ts`. Use an in-memory sliding-window token bucket (`600` records per `60_000 ms`) for `/api/telemetry/ingest`.

- [ ] **Step 4: Update `src/server/telemetry/fastify.ts`, `src/server/http/problems.ts`, and `src/server/build-app.ts`**

- `fastify.ts`: export `isTelemetryExcludedPath(url: string): boolean` (`/healthz` and `/api/telemetry/` prefix); skip excluded paths in `onRequest`/`onResponse`; add `http.server.request.active` (`UpDownCounter`) incremented in `onRequest` and decremented in `onResponse`/`onError`.
- `problems.ts`: pass actual `error` (with fallback `code`) into `recordSafeFailure(failure ?? error, status >= 500 ? 'error' : 'warn', { 'http.response.status_code': status, 'error.code': code })`.
- `build-app.ts`: accept optional `telemetry?: BackendTelemetry` in `BuildAppOptions` (defaulting to `backendTelemetry`); register `registerTelemetryRoutes(...)`; pass `error` to `recordSafeFailure(error, 'error', { 'error.code': 'UNHANDLED_HTTP_ERROR' })`; call `telemetry.sink.closeAllStreams()` in `app.addHook('onClose', ...)`.

- [ ] **Step 5: Run tests to verify Task 4 passes**

Run: `npx vitest run src/server/http/telemetry-routes.test.ts src/server/telemetry/fastify.test.ts src/server/build-app.test.ts src/server/http/problems.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit Task 4**

```bash
git add src/server/http/telemetry-routes.ts src/server/http/telemetry-routes.test.ts src/server/telemetry/fastify.ts src/server/telemetry/fastify.test.ts src/server/http/problems.ts src/server/build-app.ts src/server/build-app.test.ts
git commit -m "feat(telemetry): add Fastify telemetry ingest/SSE tap routes and self-exclusion" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 5: High-Leverage Backend Boundary Wrappers (SQLite/Vault Proxy, `git-exec`, Providers, Console SSE Bus)

**Files:**
- Create: `src/server/telemetry/sqlite.ts`
- Create: `src/server/telemetry/sqlite.test.ts`
- Modify: `src/server/persistence/open.ts`
- Modify: `src/server/runs/factory-managed/git-exec.ts`
- Modify: `src/server/runs/factory-managed/git-exec.test.ts`
- Modify: `src/server/provider-http.ts`
- Modify: `src/server/repositories/github.ts`
- Modify: `src/server/repositories/azure-devops.ts`
- Modify: `src/server/repositories/artifact-github.ts`
- Modify: `src/server/runs/github/rest.ts`
- Modify: `src/server/runs/factory-managed/console-bus.ts`
- Modify: `src/server/http/routes.ts`

**Interfaces:**
- Consumes: `@opentelemetry/api`, `recordSafeFailure` (Task 1), `logEvent` (Task 1), `domainOperation`
- Produces:
  - `src/server/telemetry/sqlite.ts`: `instrumentDatabase(db: SQLite.Database, instance: 'factory' | 'vault', options?: { slowQueryMs?: number }): SQLite.Database` and `parseSqlSummary(sql: string): { operation: DbOperation; table: string }`.
  - `src/server/persistence/open.ts`: `openDatabase(path: string, instance?: 'factory' | 'vault'): SQLite.Database` (infers `'vault'` when path ends with `credentials.sqlite`, else `'factory'`).

- [ ] **Step 1: Write failing tests in `src/server/telemetry/sqlite.test.ts` and add telemetry assertions to `git-exec.test.ts`**

Test cases (including **Review Focus #4**):
1. `sqlite.test.ts`:
   - `SELECT`/`INSERT`/`UPDATE`/`DELETE`/`PRAGMA` through `instrumentDatabase(db, 'factory')` emit `sqlite.<op>.<table>` spans with `db.system: 'sqlite'`, `db.instance: 'factory'`, `db.operation`, `db.table`, and record `factory.db.query.count` & `factory.db.query.duration` metrics.
   - **Review Focus #4:** Bound parameters containing `ghp_secret1234567890` or `prompt text` NEVER appear in any span name, span attribute, metric attribute, or log record.
   - `db.transaction(fn)` emits a parent `sqlite.transaction` span wrapping nested query spans; SQL errors increment `factory.db.errors`, set `ERROR` span status with safe `SafeErrorInfo`, and rethrow unchanged.
   - Queries exceeding `slowQueryMs` (default `50`, set to `0` in test) emit a `DB_SLOW_QUERY` warn log correlated to the active trace.
   - `openDatabase('.../credentials.sqlite')` tags `db.instance: 'vault'`.
2. `git-exec.test.ts`:
   - `runGit(['rebase', 'origin/main'], ...)` emits `git.exec.rebase` span with `git.subcommand: 'rebase'`, `git.exit_code: 0`, and records `factory.git.exec.count` / `factory.git.exec.duration`.
   - Failed `runGit` with `auth` sets `ERROR` span status with `git.exit_code`, normalized `GitExecError`, and zero auth/token leak.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/server/telemetry/sqlite.test.ts src/server/runs/factory-managed/git-exec.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/server/telemetry/sqlite.ts` and wire `src/server/persistence/open.ts`**

- Wrap `db.prepare()` (wrapping `.get`, `.all`, `.run`, `.iterate`), `db.transaction()`, `db.exec()`, and `db.backup()` transparently via `Proxy` / bound wrappers without breaking `better-sqlite3` prototype checks or `stmt.pluck()`/`stmt.raw()` chaining.
- `parseSqlSummary(sql)` extracts verb (`select|insert|update|delete|pragma|other`) and primary table identifier (`^[a-zA-Z_][a-zA-Z0-9_]{0,63}$`, else `'unknown'`), never touching literals or parameters.
- Update `openDatabase(path, instance?)` to return `instrumentDatabase(db, instance ?? (path.endsWith('credentials.sqlite') ? 'vault' : 'factory'))`.

- [ ] **Step 4: Instrument `git-exec.ts`, `provider-http.ts`/providers, and `console-bus.ts`/SSE route**

- `git-exec.ts`: wrap `runGit` (`git.exec.<subcommand>`) and `probeGit` (`git.probe`); allow-list subcommand verb from `args` (skipping leading `-c` / `-C` flags) falling back to `'other'`; record `factory.git.exec.count` & `factory.git.exec.duration`.
- `provider-http.ts` & provider modules (`repositories/github.ts`, `repositories/azure-devops.ts`, `repositories/artifact-github.ts`, `runs/github/rest.ts`): add `recordProviderRateLimit(provider, operation, retryAfterSeconds)` helper in `provider-http.ts`, tag `provider.operation` / `http.response.status_code` / `provider.rate_limited` on provider spans, and wrap `artifact-github.ts` CAS/queue operations in `artifact_branch.cas` spans.
- `console-bus.ts` & `http/routes.ts` (`/api/runs/:id/console/stream`): register observable gauge `factory.sse.streams.active` wired to `bus.activeStreamCount()`; emit `sse.console.stream` span/events (`sse.connected`, `sse.replayed` with `sse.replayed_count`, `sse.closed`) correlated with `run.id`.

- [ ] **Step 5: Run tests to verify Task 5 passes**

Run: `npx vitest run src/server/telemetry/sqlite.test.ts src/server/runs/factory-managed/git-exec.test.ts src/server/http/routes.test.ts src/server/repositories/artifact-github.test.ts --testTimeout=15000`
Expected: PASS.

- [ ] **Step 6: Commit Task 5**

```bash
git add src/server/telemetry/sqlite.ts src/server/telemetry/sqlite.test.ts src/server/persistence/open.ts src/server/runs/factory-managed/git-exec.ts src/server/runs/factory-managed/git-exec.test.ts src/server/provider-http.ts src/server/repositories/github.ts src/server/repositories/azure-devops.ts src/server/repositories/artifact-github.ts src/server/runs/github/rest.ts src/server/runs/factory-managed/console-bus.ts src/server/http/routes.ts
git commit -m "feat(telemetry): instrument SQLite/vault proxy, git-exec, providers, and console SSE" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 6: Complete Backend Domain Instrumentation & Remove All Stray `console.*`

**Files:**
- Modify: `src/server/telemetry/domain.ts`
- Modify: `src/server/telemetry/domain.test.ts`
- Modify: `src/server/runs/effects-runner.ts`
- Modify: `src/server/runs/factory-managed/local-sessions.ts`
- Modify: `src/server/runs/factory-managed/permission-guard.ts`
- Modify: `src/server/jobs/scheduler.ts`, `src/server/jobs/factory-managed.ts`, `src/server/jobs/github-managed.ts`, `src/server/jobs/draft-publisher.ts`, `src/server/jobs/sync.ts`
- Modify: `src/server/byoc/module.ts`, `src/server/byoc/gateway-supervisor.ts`, `src/server/byoc/worker-artifacts.ts`, `src/server/byoc/copilot-flows.ts`, `src/server/management/runtime.ts`
- Modify: `src/server/capabilities/mcp-listing.ts`, `src/server/capabilities/network-guard.ts`, `src/server/capabilities/agent-store.ts`, `src/server/capabilities/plugin-store.ts` (and remaining capability stores/generators)
- Modify: `src/server/identity/work-item-draft.ts`, `src/server/identity/copilot-access.ts`, `src/server/identity/copilot-catalog.ts`, `src/server/management/desktop-sidecar.ts`
- Modify: `src/server/repositories/sync.ts`, `src/server/repositories/access-checks.ts`, `src/server/repositories/metadata-sync.ts`

**Interfaces:**
- Consumes: `sanitizeAttributes` (Task 1), `logEvent` (Task 1), `recordSafeFailure` (Task 1)
- Produces:
  - Expanded `domainOperations` and typed metric helpers in `src/server/telemetry/domain.ts`: `recordEffectOutcome`, `recordLocalToolCall`, `recordPermissionDecision`, `recordLocalRetry`, `recordCircuitBreak`, `observeLocalSessions`, `observeByocRunners`, `recordByocGatewayRestart`, `recordCapabilityOperation`, `recordNetworkGuardBlock`, `recordDraftOutcome`, `recordAuthFlow`.

- [ ] **Step 1: Write failing tests in `src/server/telemetry/domain.test.ts`**

Test cases:
1. `domainOperation` preserves all opaque correlation IDs (`run.id`, `session.id`, `job.id`, `execution.id`, `runner.id`, `pairing.id`, `connection.id`) on spans while stripping them from `factory.domain.duration` and `factory.domain.operations` metrics.
2. New domain helpers emit expected counters/histograms/gauges for effect ledger (`needs_recovery`, `abandoned`), local-session tool calls/permissions/retries/circuit-breaks, BYOC gateway restarts & connected runners, capability operations & network-guard blocks, AI drafting outcomes, and auth flows.
3. Failed `domainOperation` records normalized `SafeErrorInfo` (`type`, `code`, `frames`) from the thrown error instead of opaque `'DOMAIN_OPERATION_FAILED'`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/server/telemetry/domain.test.ts`
Expected: FAIL.

- [ ] **Step 3: Expand `src/server/telemetry/domain.ts`**

Delegate attribute sanitization to `sanitizeAttributes` (Task 1), expand `domainOperations` to cover every row in Spec §5.4 (`effect.reserve`, `effect.perform`, `effect.confirm`, `job.tick`, `job.draft_publish`, `job.sync`, `byoc.pairing`, `byoc.copilot_grant`, `byoc.gateway.spawn`, `byoc.gateway.restart`, `byoc.artifact.publish`, `capability.operation`, `mcp.list_tools`, `capability.ai_generate`, `auth.oauth`, `auth.device_flow`, `copilot.catalog`, `work_item.draft`, `work_item.draft_field`, `repo.sync`, `repo.access_check`, `metadata.sync`, `attachment.upload`, `attachment.recheck`, `desktop.sidecar.ipc`), and pass thrown `error` directly into `recordSafeFailure(error, 'error', { 'operation.name': operation })`.

- [ ] **Step 4: Wire domain instrumentation across Runs/LocalSessions, Jobs, BYOC, Capabilities, Identity/Drafting, Sync & eliminate stray `console.*`**

- `runs/factory-managed/local-sessions.ts`: unify `emitLog()` to call `logEvent('info'|'warn'|'error', ...)` (still forwarding to optional test `log` callback if injected); emit span events (`attempt.start`, `retry.scheduled`, `tool.start`, `tool.complete`, `permission.decision`, `stall.detected`, `circuit_break`, `usage.captured`) on the active `run.session` span + call `recordLocalToolCall`, `recordPermissionDecision`, `recordLocalRetry`, `recordCircuitBreak`, and `observeLocalSessions`.
- `runs/effects-runner.ts`: wrap reserve/perform/confirm and call `recordEffectOutcome(kind, state)`.
- `jobs/{scheduler,factory-managed,github-managed,draft-publisher,sync}.ts`: add `job.tick`, `job.draft_publish`, `job.sync`, and `job.id`/`execution.id` on `job.execute`.
- `byoc/*` & `management/runtime.ts`: replace `onLog: (level, message) => { console[level](...) }` in `management/runtime.ts:149` with `logEvent(level, 'BYOC_EVENT', ...)` (using structured safe fields/codes in `byoc/*` instead of raw message interpolation); instrument pairing, Copilot grant, gateway spawn/restart/backoff, worker artifacts, and `observeByocRunners`.
- `capabilities/*`: wrap store operations, `mcp-listing.ts` probes (`mcp.list_tools` + `factory.mcp.probe.duration`), `network-guard.ts` blocks (`recordNetworkGuardBlock`), and AI generators (`capability.ai_generate`).
- `identity/*`, `repositories/*`, `management/desktop-sidecar.ts`: wrap OAuth/device flows, `copilot-catalog.ts`, `work-item-draft.ts` (`work_item.draft` / `work_item.draft_field`), `repo.sync`, `repo.access_check`, `metadata.sync`, attachment ops, and sidecar IPC framing. Replace all remaining non-CLI `console.*` in `src/server/` (`copilot-access.ts`, built-in agent warning, trial helpers).

- [ ] **Step 5: Verify zero stray `console.*` and run server tests**

Run:
```bash
rg 'console\.(log|warn|error|info|debug)' src/server --glob '!**/*.test.ts'
npx vitest run src/server/telemetry/domain.test.ts src/server/runs/ src/server/jobs/ src/server/byoc/ src/server/capabilities/ src/server/identity/ --testTimeout=15000
```
Expected: `rg` matches ONLY interactive CLI prompts in `main.ts` (`rebind-github-app`) / `owner-rebind.ts` (zero diagnostic `console.*`), and all Vitest tests PASS.

- [ ] **Step 6: Commit Task 6**

```bash
git add src/server/telemetry/domain.ts src/server/telemetry/domain.test.ts src/server/runs/ src/server/jobs/ src/server/byoc/ src/server/capabilities/ src/server/identity/ src/server/repositories/ src/server/management/
git commit -m "feat(telemetry): instrument all backend domains and remove stray console diagnostics" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 7: Frontend OTel Bootstrap, `tracedFetch` (W3C `traceparent`), Navigation, SSE & Browser Logger

**Files:**
- Create: `src/web/telemetry/bootstrap.ts`
- Create: `src/web/telemetry/fetch.ts`
- Create: `src/web/telemetry/actions.ts`
- Create: `src/web/telemetry/logger.ts`
- Create: `src/web/telemetry/telemetry.test.ts`
- Modify: `src/web/main.ts`
- Modify: `src/web/main.test.ts`
- Modify: `src/web/portal-read.ts`
- Modify: `src/web/jobs/jobs-client.ts`
- Modify: `src/web/shell/navigation.svelte.ts`
- Modify: `src/web/shell/navigation.test.ts`
- Modify: `src/web/runs/console-client.ts`
- Modify: `src/web/runs/console-client.test.ts`
- Modify: `src/web/settings/Management.svelte`, `src/web/settings/DefaultLoadouts.svelte`, `src/web/work/IssuesPage.svelte`, `src/web/work/scope-sync.ts`

**Interfaces:**
- Consumes: `@opentelemetry/api@1.10.0`, `@opentelemetry/sdk-trace@3.1.2`, `@opentelemetry/resources@3.1.2`, `TelemetryConfigResponse`, `TelemetryIngestRequest` (Task 1), `resolveRoute` from `src/web/shell/routes.ts`
- Produces:
  - `src/web/telemetry/bootstrap.ts`: `initBrowserTelemetry(options?: BrowserTelemetryOptions): BrowserTelemetryHandle` (with `flush()`, `recordMetric(...)`, `recordLog(...)`, `shutdown()`) and `getBrowserTelemetry(): BrowserTelemetryHandle | null`.
  - `src/web/telemetry/fetch.ts`: `tracedFetch(input: string, init?: RequestInit): Promise<Response>` and `normalizeApiRoute(url: string): string`.
  - `src/web/telemetry/actions.ts`: `trackAction<T>(action: string, attrs: Record<string, string | number | boolean>, work: () => Promise<T> | T): Promise<T>`.
  - `src/web/telemetry/logger.ts`: `logUiEvent(level: 'debug' | 'info' | 'warn' | 'error', event: string, attrs?: Record<string, string | number | boolean>, error?: unknown): void`.

- [ ] **Step 1: Write failing Vitest browser tests in `src/web/telemetry/telemetry.test.ts`**

Test cases (including **Review Focus #5**):
1. `initBrowserTelemetry()` registers an OTel v3 `TracerProvider` with `StackContextManager`, emits `ui.document.load` from `PerformanceNavigationTiming`, and buffers pre-config spans until `GET /api/telemetry/config` resolves.
2. When `/api/telemetry/config` returns `{ enabled: false }`, provider enters no-op mode and discards buffered records without posting to `/api/telemetry/ingest`.
3. `tracedFetch('/api/runs/run-123?foo=bar')` creates a `ui.http.request` span with `http.route: '/api/runs/:id'` (no query string), injects a valid W3C `traceparent: 00-<32hex>-<16hex>-01` header, records `ui.http.request.duration` metric, and skips self-tracing `/api/telemetry/*`.
4. `trackAction('ui.run.launch', { 'connection.id': 'conn-1' }, () => tracedFetch('/api/connections/conn-1/runs', { method: 'POST' }))` propagates the parent action's `traceId` into `tracedFetch`'s `traceparent` header!
5. `createNavigation()` emits `ui.navigate` spans with route templates (`ui.route.from`, `ui.route.to`, `ui.nav.trigger`).
6. `openRunConsoleStream()` emits `ui.sse.console` lifecycle records (`connecting`→`live`, `reconnecting`, malformed frame warning, `done`, `closed`).
7. Global `window` `error` and `unhandledrejection` listeners emit normalized `SafeErrorInfo` logs without raw secret-bearing messages.
8. **Review Focus #5 (`401` / `403 CSRF_INVALID` / `pagehide`):**
   - When `POST /api/telemetry/ingest` returns `401`, batcher retains up to 200 records (dropping oldest beyond 200), backs off without tight loops or unhandled rejections.
   - When `POST /api/telemetry/ingest` returns `403` with `{ code: 'CSRF_INVALID' }`, batcher refreshes `/api/auth/csrf` once and retries the batch.
   - Dispatching `pagehide` triggers `fetch('/api/telemetry/ingest', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ... } })`.

- [ ] **Step 2: Run browser test to verify it fails**

Run: `npx vitest run --config vitest.ui.config.ts src/web/telemetry/telemetry.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/web/telemetry/{bootstrap,fetch,actions,logger}.ts`**

- `bootstrap.ts`: use `TracerProvider` from `@opentelemetry/sdk-trace`, `resourceFromAttributes` from `@opentelemetry/resources`, default `StackContextManager`, custom `BrowserIngestSpanProcessor`, `PerformanceNavigationTiming` listener, `window` `error`/`unhandledrejection` handlers, and `BrowserIngestBatcher` (`flushIntervalMs = 2_000`, `maxBatch = 20`, `maxQueue = 200`, CSRF cache + single 403 refresh, `401` pause-until-next-success/cap, `pagehide`/`visibilitychange:hidden` `fetch({ keepalive: true })`, all internal fetches bypassing `tracedFetch`).
- `fetch.ts`: `tracedFetch` creates active `CLIENT` span, formats `traceparent` from `span.spanContext()`, merges into `Headers` only for same-origin `/api/*` (excluding `/api/telemetry/*`), normalizes API route templates (`normalizeApiRoute`), handles `AbortError` cleanly without marking abort as unexpected error, and records client duration/error metrics.
- `actions.ts`: `trackAction` starts an active `ui.action.<name>` span via `trace.getTracer('software-factory-web').startActiveSpan(...)`, records safe errors on throw, and increments `ui.actions.count`.
- `logger.ts`: `logUiEvent` normalizes errors (safe type/code/relative `assets/`/`src/` frames, zero raw messages) and enqueues a `log` record into `BrowserIngestBatcher` with active `traceId`/`spanId`.

- [ ] **Step 4: Wire `main.ts`, `portal-read.ts`, `jobs-client.ts`, `navigation.svelte.ts`, `console-client.ts` & migrate 4 `console.error` sites**

- `src/web/main.ts`: call `initBrowserTelemetry()` before `mountPortal(document.getElementById('app'))` (skip auto-flush side effects when `import.meta.env.MODE === 'test'` unless explicitly initialized by tests).
- `src/web/portal-read.ts` & `src/web/jobs/jobs-client.ts`: route all `fetch(...)` calls through `tracedFetch(...)`.
- `src/web/shell/navigation.svelte.ts`: record `ui.navigate` span + `ui.navigation.count` on `go()` and `popstate` using template names derived from `routes.ts`.
- `src/web/runs/console-client.ts`: record `ui.sse.console` lifecycle transitions, reconnect count, malformed-frame `logUiEvent('warn', 'UI_SSE_MALFORMED_FRAME', ...)`, and stream duration.
- Replace `console.error` in `Management.svelte`, `DefaultLoadouts.svelte`, `IssuesPage.svelte`, and `scope-sync.ts` with `logUiEvent('error', ...)`.

- [ ] **Step 5: Run UI tests to verify Task 7 passes**

Run: `npx vitest run --config vitest.ui.config.ts src/web/telemetry/telemetry.test.ts src/web/main.test.ts src/web/shell/navigation.test.ts src/web/runs/console-client.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit Task 7**

```bash
git add src/web/telemetry/ src/web/main.ts src/web/main.test.ts src/web/portal-read.ts src/web/jobs/jobs-client.ts src/web/shell/navigation.svelte.ts src/web/shell/navigation.test.ts src/web/runs/console-client.ts src/web/runs/console-client.test.ts src/web/settings/Management.svelte src/web/settings/DefaultLoadouts.svelte src/web/work/IssuesPage.svelte src/web/work/scope-sync.ts
git commit -m "feat(web-telemetry): add browser OTel bootstrap, tracedFetch propagation, nav, SSE, and logger" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 8: Explicit UI Owner Action Coverage Across All Portal Workflows & `.containerignore`

**Files:**
- Modify: `src/web/AppShell.svelte`, `src/web/shell/AccountMenu.svelte`, `src/web/shell/ScopePicker.svelte`, `src/web/shell/CommandPalette.svelte`, `src/web/settings/Management.svelte`
- Modify: `src/web/work/IssuesPage.svelte`, `src/web/work/IssueEditDialog.svelte`, `src/web/work/AiAssistance.svelte`, `src/web/work/PullRequestsPage.svelte`, `src/web/Workbench.svelte`
- Modify: `src/web/runs/RunLaunch.svelte`, `src/web/runs/CustomRunDialog.svelte`, `src/web/runs/RunDetailPage.svelte`, `src/web/runs/RunView.svelte`, `src/web/runs/TakeoverDialog.svelte`, `src/web/runs/ConflictRecovery.svelte`, `src/web/IssueTaskLaunch.svelte`
- Modify: `src/web/jobs/JobsPage.svelte`
- Modify: `src/web/settings/AgentsPage.svelte`, `src/web/settings/SkillsPage.svelte`, `src/web/settings/PluginsPage.svelte`, `src/web/settings/McpServersPage.svelte`, `src/web/settings/DefaultLoadouts.svelte`, `src/web/settings/RunnersPage.svelte`
- Modify: `src/web/insights/InsightsPage.svelte`, `src/web/insights/InsightsRunsDrawer.svelte`
- Modify: `.containerignore`
- Modify: `src/web/telemetry/telemetry.test.ts`

**Interfaces:**
- Consumes: `trackAction` (Task 7), `tracedFetch` (Task 7), `logUiEvent` (Task 7)
- Produces: Complete owner-action span coverage (`ui.action.<domain>.<verb>`) across all 6 workflow groups and updated `.containerignore` allowlist.

- [ ] **Step 1: Add failing tests in `src/web/telemetry/telemetry.test.ts` for action coverage and standalone `fetch` audit**

Assert that representative workflows (e.g., launching a run / saving settings / triggering repo sync / toggling a job) wrap their mutations in `trackAction(...)` producing a parent `ui.action.*` span linked to child `ui.http.request` spans via shared `traceId`.

- [ ] **Step 2: Run browser test to verify it fails**

Run: `npx vitest run --config vitest.ui.config.ts src/web/telemetry/telemetry.test.ts`
Expected: FAIL on new workflow action assertions.

- [ ] **Step 3: Audit standalone `fetch` calls in `src/web/` and wrap all 6 workflow groups with `trackAction()`**

Run `rg '\bfetch\(' src/web --glob '!**/*.test.ts'` to catch any direct `fetch` calls outside `portal-read.ts`/`jobs-client.ts` (e.g. `run-api.ts`, `capability-client.ts`, `plugin-client.ts`, `runners-client.ts`, `control-room-client.ts`) and route them through `tracedFetch`. Wrap every owner workflow listed in Spec §5.5 (`ui.action.auth.*`, `ui.action.scope.*`, `ui.action.palette.*`, `ui.action.work.*`, `ui.action.draft.*`, `ui.action.run.*`, `ui.action.job.*`, `ui.action.artifact_branch.*`, `ui.action.capability.*`, `ui.action.runner.*`, `ui.action.settings.*`, `ui.action.insights.*`).

- [ ] **Step 4: Update `.containerignore` allowlist**

Add explicit `!` entries for every new directory and file:
- `!src/shared/api/telemetry-schemas.ts`
- `!src/server/http/telemetry-routes.ts`
- `!src/server/http/telemetry-routes.test.ts`
- Verify `!src/server/telemetry/` and `!src/server/telemetry/**` cover `sanitize.ts`, `sink.ts`, `exporters.ts`, `sqlite.ts`, and their tests.
- `!src/web/telemetry/`, `src/web/telemetry/**`, and each `!src/web/telemetry/*.ts` file.

- [ ] **Step 5: Verify zero stray `console.*` in `src/web/` and run full UI test suite**

Run:
```bash
rg 'console\.(log|warn|error|info|debug)' src/web --glob '!**/*.test.ts'
npx vitest run --config vitest.ui.config.ts --testTimeout=15000
```
Expected: zero `console.*` matches in `src/web/`, and all UI tests PASS.

- [ ] **Step 6: Commit Task 8**

```bash
git add src/web/ .containerignore
git commit -m "feat(web-telemetry): instrument all portal owner actions and update container allowlist" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 9: Playwright End-to-End Trace Continuity Proof & Full Quality Gate Verification

**Files:**
- Create: `src/web/telemetry/telemetry.e2e.test.ts`

**Interfaces:**
- Consumes: Complete Svelte + Fastify OTel stack (Tasks 1–8)
- Produces: End-to-end Playwright proof joining browser spans to server spans/logs/SQLite queries via one `traceId` in both `/api/telemetry/recent` and `<dataDir>/telemetry/otel.ndjson`.

- [ ] **Step 1: Write `src/web/telemetry/telemetry.e2e.test.ts`**

End-to-end assertions:
1. Launch portal in Playwright against built server (`dist/server/main.js`) with an isolated temp `FACTORY_DATA_DIR`.
2. Perform a real UI navigation + API-triggering owner action in the Svelte portal.
3. Read `GET /api/telemetry/recent` (authenticated) AND inspect `<dataDir>/telemetry/otel.ndjson` on disk.
4. Assert at least one `traceId` appears on BOTH a `source: 'browser'` record (`ui.action.*` or `ui.http.request`) AND a `source: 'server'` Fastify route span + child `sqlite.*` span.
5. Assert zero occurrences of canary secrets/cookies/query params in `otel.ndjson`, and assert `/api/telemetry/*` and `/healthz` do not appear as traced HTTP spans.

- [ ] **Step 2: Run full quality gates**

Run in order:
```bash
npm run check
npm run coverage
npm run build
npm run test:browser
```
Verify:
- `npm run check`: 0 `tsc` errors, 0 `svelte-check` errors/warnings.
- `npm run coverage`: ≥95% lines/statements/branches/functions on BOTH server and Svelte UI suites.
- `npm run build`: succeeds cleanly; record exact Vite bundle size delta for the PR/summary.
- `npm run test:browser`: all Playwright E2E tests including `telemetry.e2e.test.ts` PASS.

- [ ] **Step 3: Commit Task 9**

```bash
git add src/web/telemetry/telemetry.e2e.test.ts
git commit -m "test(telemetry): add Playwright end-to-end browser-to-server trace correlation test" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 10: Proposed ADR 0031, Architecture Diagram, Threat Model, Glossary & Operator Docs

**Files:**
- Create: `docs/adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md`
- Modify: `docs/adr/README.md`
- Create: `docs/architecture/diagrams/telemetry-flow.mmd`
- Modify: `docs/architecture/README.md`
- Modify: `docs/architecture/threat-model.md`
- Modify: `GLOSSARY.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: Final implemented config vars, NDJSON schema, endpoints, and Vite bundle delta from Tasks 1–9.
- Produces: Complete repository documentation matching AGENTS.md definition of done.

- [ ] **Step 1: Write proposed ADR `docs/adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md` and register in `docs/adr/README.md`**

Follow `docs/adr/template.md`; record the unified NDJSON console sink (`stdout` + rolling `<dataDir>/telemetry/otel.ndjson` + `/api/telemetry/{stream,recent}`), OTel JS v3 shared Node+browser pins, centralized ADR 0023 sanitization & safe stack frames, desktop sidecar `stdout` IPC preservation, and optional OTLP fan-out; note it supersedes `docs/plans/issue-122/adr.md`.

- [ ] **Step 2: Add Mermaid diagram `docs/architecture/diagrams/telemetry-flow.mmd` and update `docs/architecture/README.md`, `docs/architecture/threat-model.md`, `GLOSSARY.md`, and `README.md`**

- `telemetry-flow.mmd`: Mermaid flowchart matching Spec §5 (Svelte → `POST /api/telemetry/ingest` + `traceparent` → Fastify boundaries → `sanitize.ts` → `TelemetrySink` (`stdout` / `otel.ndjson` / `/api/telemetry/stream`) + optional OTLP).
- `docs/architecture/threat-model.md`: document the telemetry trust boundary, hard-blocked keys/patterns, uniform CSRF + same-origin + auth on `/api/telemetry/ingest`, rate limit, and `0o600` rolling file permissions.
- `GLOSSARY.md`: add `telemetry sink` definition.
- `README.md`: document the NDJSON record format, how AI agents and developers attach (`stdout`, `rg`/`tail <dataDir>/telemetry/otel.ndjson`, `GET /api/telemetry/stream` SSE & `/recent` query filters), every supported `OTEL_*` environment variable, `OTEL_SDK_DISABLED=true`, and a local OTLP collector recipe (no checked-in backend).

- [ ] **Step 3: Run final check to confirm docs & code stay clean**

Run: `npm run check && git status --short`
Expected: 0 errors, only expected doc files modified.

- [ ] **Step 4: Commit Task 10**

```bash
git add docs/adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md docs/adr/README.md docs/architecture/diagrams/telemetry-flow.mmd docs/architecture/README.md docs/architecture/threat-model.md GLOSSARY.md README.md
git commit -m "docs(telemetry): add ADR 0031, telemetry flow diagram, threat model, and operator guide" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```
