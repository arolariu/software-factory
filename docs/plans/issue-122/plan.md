# Add end-to-end OpenTelemetry

## Problem

The factory currently has no OpenTelemetry SDK on either side of the portal. The Fastify
application is assembled by `src/server/build-app.ts`, while `src/server/main.ts` imports
server modules, opens SQLite, starts background work and then binds the listener. Fastify
logging is optional and request logging is disabled. Diagnostic output in server background
workers, repository Sync, jobs and a small set of Svelte components still goes directly to
`console.*`, so it has no shared structure or trace correlation.

The key observable boundaries already exist: HTTP routes in `src/server/http/`, outbound
provider calls through `fetch` and the GitHub/connector clients, the run engine and phases in
`src/server/runs/`, session ports under `src/server/runs/github/` and
`src/server/runs/factory-managed/`, scheduled jobs in `src/server/jobs/`, and merge/conflict
flows in `src/server/runs/github/` and `src/server/runs/factory-managed/`. The portal mounts
from `src/web/main.ts`; its same-origin API reads converge on `readPortal` and the helpers in
`src/web/runs/run-api.ts`.

Without a deliberately initialized SDK and one telemetry vocabulary, instrumentation can
miss startup and outbound calls, duplicate errors, put bounded identifiers in unbounded
attributes, or leak tokens, prompts and owner text in exception/log data. This plan therefore
separates bootstrap and infrastructure from domain instrumentation, and keeps frontend
propagation and verification in later pieces.

## Goals

- Initialize backend OpenTelemetry before application imports, with resource identity and a
  clean no-op/console fallback when OTLP is absent or telemetry is explicitly disabled.
- Produce server and client spans for Fastify requests, outbound `fetch`/HTTP calls and SQLite
  work where supported instrumentation exists, with W3C context propagation.
- Add bounded, consistent manual spans for runs, phases/stages, sessions, jobs, external
  platform calls, and merge/conflict handling without changing effects or state transitions.
- Record route, background and process-level failures on active spans and correlated logs.
- Export bounded-cardinality HTTP, run, stage, job, in-flight and external-call metrics.
- Instrument Svelte document navigation, key owner actions, fetches, and unhandled browser
  failures while keeping the added browser packages narrow.
- Replace application `console.*` use with one structured logger and preserve readable local
  development output.
- Document configuration and verify configured, unconfigured and disabled modes without a
  real collector.

## Non-goals

- Provisioning, hosting, tuning or operating an OpenTelemetry collector, backend, dashboard
  or alerting system.
- Changing run state, retry, effect-ledger, provider, response or UI behavior.
- Capturing prompts, transcripts, tokens, cookies, authorization headers, full URLs, issue
  bodies, custom instructions, repository content or personal data.
- Adding analytics tables, durable event fields or a general observability service.
- Instrumenting BYOC or Copilot child processes directly in this issue; their factory-side
  adapters and lifecycle remain observable.
- Sampling all production data by default; privacy, volume and cost take precedence.

## Approach

### Repository-wide shape

The implementation will use one small backend telemetry module and one small browser
telemetry module. Vendor-neutral OpenTelemetry APIs are the only API used by domain code; SDK
startup, exporters, processors, resource detectors and log export stay in bootstrap modules.
Official `@opentelemetry/*` packages will be exact-pinned with the repository's existing
dependency policy. In-memory exporters will be used by tests, so the test and build paths never
need a collector.

The backend executable gets a dedicated bootstrap entry point which starts telemetry before it
imports `main.ts`. That is the point where `service.name`, package `service.version` and
`deployment.environment` are set and where standard `OTEL_EXPORTER_OTLP_*`,
`OTEL_TRACES_SAMPLER*`, metric/log signal and `OTEL_SDK_DISABLED` settings are interpreted.
An absent endpoint selects no-op OTLP export plus readable local output; it is not an error.
Startup and shutdown flush processors and then close the app without introducing a second
process or queue.

The Fastify registration contributes server/request metrics and error recording around the
route lifecycle. The request span's existing trace context is the correlation source for the
structured logger. Direct application console use is moved behind that logger, including
background workers that have no request; those records carry domain ids when present and blank
or newly generated trace correlation otherwise. The logger must redact authorization, cookies,
secrets, prompt-like fields and exception causes whose contents are not safe for export.

### Domain vocabulary and metrics

Manual span names are fixed, for example `run.advance`, `run.phase`, `run.session`,
`job.schedule`, `job.execute`, `provider.github.request`, and `merge.resolve`. Attribute keys
are similarly fixed (`run.id`, `run.phase`, `run.runtime` only as the existing capability-facing
term, `session.id`, `job.id`, `work_item.key`, `pull.number`, `merge.attempt`, and bounded
outcome/status codes). Human text, URLs, branches, prompts, exception messages and arbitrary
provider labels are excluded. Numeric or opaque identifiers are accepted only in values with a
bounded source, and high-cardinality route paths are reduced to Fastify route templates.

Run, stage, session and job completion helpers record duration and outcome exactly once.
External-call instrumentation wraps the provider request boundary rather than putting a span in
every caller. Queue depth and in-flight up/down counters are drawn from the existing scheduler
and worker state and never from a new telemetry-owned storage table. HTTP metrics use route
template and method/status-class labels; domain metrics use bounded runtime capability, stage,
outcome or error-code labels.

```mermaid
flowchart LR
  browser["Svelte entry and key owner actions"] --> websdk["Browser OTel SDK"]
  websdk -->|"fetch + traceparent"| fastify["Fastify request span"]
  fastify --> routes["Routes and portals"]
  routes --> run["Run, session and phase spans"]
  routes --> jobs["Job schedule and execution spans"]
  routes --> github["GitHub/provider request spans"]
  run --> merge["Merge and conflict spans"]
  websdk --> collector["OTLP collector"]
  fastify --> collector
  subgraph backend["Factory process"]
    bootstrap["OTel-first bootstrap"] --> fastify
    structured["Correlated structured logger"] --> collector
    metrics["HTTP and domain meters"] --> collector
  end
```

### Browser and trust boundary

`src/web/main.ts` initializes the browser provider before mounting Svelte. Automatic document,
resource/user-interaction and fetch/XHR instrumentation covers common work; a small API helper
adds spans around explicit key actions where an automatic DOM event would not identify the
business operation. Navigation is observed through the portal's existing in-app navigation
state rather than introducing a router dependency.

The same-origin portal sends W3C propagation headers through the common `fetch` path. A
strictly public, non-secret telemetry configuration response derived from the server's standard
OTEL environment supplies the browser endpoint and sampling identity. Cross-origin collector
delivery is allowed only by the collector configuration; the factory itself remains same-origin
and does not add general-purpose CORS. If `traceparent` is accepted for a future non-identical
portal origin, only that header and the existing owner origin are added to the narrow CORS
policy; tokens and `X-CSRF-Token` remain unchanged.

Browser errors and rejections record safe exception type/status information and never send
event objects, URL query values, request bodies, response bodies, cookies or platform text.
Frontend metric attributes exclude owner/repository names and raw paths.

## Risks

- **Telemetry initialization can miss imports and turn provider instrumentation into
  no-ops.** Keep the executable bootstrap separate, prove import ordering with a subprocess or
  module-order test, and keep application code free of direct SDK startup.
- **Export can leak tokens, prompts or platform text.** Permit-list span/log/metric fields,
  redact known secret-shaped values, and add canary tests for auth headers, cookies, exception
  causes and prompt-bearing payloads.
- **Naive labels can create unbounded metric cardinality.** Use route templates, operation
  enums, phase/outcome/status classes and opaque ids only on traces where their source is
  inherently bounded.
- **Synchronous logging or export failures can change business behavior.** Use asynchronous
  processors/export and no-op fallback, catch exporter shutdown errors, and never wait for an
  observability backend on a route or effect.
- **Background work may lack a request context.** Use shared instrumentation boundaries to
  create root spans for scheduler/worker work and propagate correlation into child operations
  and logs without inventing request attributes.
- **Browser instrumentation can inflate the bundle.** Import only web tracing, fetch,
  document/user-interaction instrumentation and the required OTLP transports, then inspect the
  production asset size in the frontend piece.
- **Auto-instrumentation coverage for `better-sqlite3` can differ by package support.** Enable
  only a supported official instrumentation; if native synchronous SQLite calls are not
  instrumentable, add narrow manual duration spans around durable module ports without
  recording SQL or parameters.

## Pieces

1. **backend-observability-foundation** creates the OTel-first Node bootstrap, resource and
   configuration parsing, exporters/no-op behavior, Fastify correlation and HTTP metrics.
2. **backend-structured-logging** adds the correlated logger, safe exception normalization,
   request/process error recording and migrates every application `console.*` call.
3. **backend-domain-instrumentation** adds vendor-neutral trace/metric helpers at run, session,
   phase, scheduler/job and provider/merge boundaries with bounded attributes.
4. **frontend-observability** initializes the browser provider, instruments portal navigation,
   actions, fetch/XHR and browser failures, and proves trace propagation to Fastify.
5. **telemetry-operations-docs** documents runtime and browser configuration, adds the
   local-collector recipe, and performs final privacy, check, test, coverage and build
   verification across configured, absent and disabled modes.

## ADR

See [adr.md](adr.md).

```json
{
  "schemaVersion": 2,
  "issueNumber": 122,
  "summary": "Add vendor-neutral OpenTelemetry across the Svelte portal and Fastify factory, using an OTel-first backend bootstrap, a narrow correlated logger, bounded domain instrumentation, browser propagation, and no-op behavior when export is disabled or unconfigured. Verify the work with in-memory exporters and preserve business, trust and response contracts.",
  "goal": "Provide end-to-end traces, metrics and correlated structured logs from owner interaction through Fastify, runs, jobs, providers and merge work, without leaking sensitive data or requiring an observability backend.",
  "nonGoals": [
    "Do not provision a collector, observability backend, dashboard or alerting rules.",
    "Do not change the run state machine, effects, response contracts or owner-visible business behavior.",
    "Do not capture prompts, transcripts, tokens, cookies, authorization values, issue bodies or repository content.",
    "Do not add durable telemetry tables or instrument BYOC and Copilot child internals in this issue."
  ],
  "constraints": [
    "Keep the one-process Node 24 and Fastify 5 architecture and initialize backend telemetry before application imports.",
    "Use exact-pinned official OpenTelemetry packages and vendor-neutral APIs outside SDK bootstrap modules.",
    "Use bounded attribute allow-lists and Fastify route templates to prevent secret leakage and metric cardinality explosions.",
    "Preserve ADR 0023 no-secret/no-token logging rules and all existing owner, CSRF and same-origin trust boundaries.",
    "Use in-memory exporters in tests; no test or normal startup requires a collector.",
    "Maintain at least 95 percent coverage with clean TypeScript, Svelte and browser checks."
  ],
  "risks": [
    {
      "risk": "A static import can load Fastify or provider modules before telemetry instrumentation is registered.",
      "mitigation": "Introduce a dedicated executable bootstrap and prove initialization ordering with a subprocess/module-load test."
    },
    {
      "risk": "Exceptions, provider responses or structured fields can expose tokens, prompts or platform text.",
      "mitigation": "Permit-list attributes, strip sensitive fields and URLs, normalize exceptions, and test representative canary secrets and prompt text."
    },
    {
      "risk": "Identifiers or raw routes can create unbounded metrics and excessive export cost.",
      "mitigation": "Restrict metric labels to route templates, operation enums, phase, runtime capability, outcome and status classes."
    },
    {
      "risk": "A collector outage could slow requests or shutdown.",
      "mitigation": "Use asynchronous/no-op exporters, bounded batching, timeouts and best-effort shutdown without awaiting collector availability on business paths."
    },
    {
      "risk": "Browser auto-instrumentation can add too much client bundle weight or attach sensitive URLs.",
      "mitigation": "Install only required web instrumentations, sanitize URLs and inspect the final Vite asset size and browser tests."
    },
    {
      "risk": "Better-sqlite3 may not have supported synchronous auto-instrumentation.",
      "mitigation": "Use official instrumentation when available and narrow module-port timing spans otherwise, without recording SQL or parameters."
    }
  ],
  "pieces": [
    {
      "id": "backend-foundation",
      "title": "Initialize backend traces, metrics and Fastify instrumentation",
      "scope": "Add exact-pinned official Node OpenTelemetry dependencies; introduce an OTel-first executable/bootstrap entry point; parse standard OTEL variables and an explicit disabled mode; set service name, package version and deployment environment; configure OTLP/no-op exporters, sampling, batching and shutdown; register supported Node HTTP, Fastify, fetch/outbound HTTP and SQLite instrumentation; and add a Fastify HTTP hook/plugin for route-template request counts, duration, error counts and W3C extraction. Tests use in-memory exporters and must prove a request creates a server span with an outbound child and that missing or disabled configuration does not fail startup.",
      "targetPaths": [
        "package.json",
        "package-lock.json",
        "src/server/bootstrap.ts",
        "src/server/telemetry/config.ts",
        "src/server/telemetry/sdk.ts",
        "src/server/telemetry/fastify.ts",
        "src/server/main.ts",
        "src/server/main.test.ts",
        "src/server/build-app.ts",
        "src/server/build-app.test.ts",
        "scripts/build-artifacts.sh"
      ],
      "acceptanceChecks": [
        "Telemetry is initialized before main application imports in the production executable.",
        "Resource attributes include exact service name, package version and deployment environment.",
        "A Fastify request and nested outbound HTTP call share one trace, and HTTP metric labels are bounded.",
        "Absent endpoints and OTEL_SDK_DISABLED=true start and stop without collector or exporter errors.",
        "Sampling follows standard OTEL variables with a documented low-volume production default."
      ],
      "verification": [
        "npx vitest run src/server/telemetry/*.test.ts src/server/build-app.test.ts src/server/main.test.ts",
        "npm run check",
        "npm run build"
      ],
      "dependsOn": [],
      "visualEvidenceRequired": false
    },
    {
      "id": "backend-logging",
      "title": "Add correlated structured logging and error recording",
      "scope": "Create one backend structured logger backed by the OTel Logs API/SDK bridge (or the Fastify/Pino integration path), with readable local development output. Inject trace_id and span_id from active context; add safe exception/status recording for Fastify sendProblem/framework errors, process unhandledRejection and uncaughtException handling, and background worker catches. Replace all production server console.log/warn/error/info use with that logger or injected Fastify child logger, retaining stable reason codes and behavior. Add explicit redaction for tokens, cookies, authorization values, prompt/user text and unsafe exception properties; canary tests must prove none is emitted.",
      "targetPaths": [
        "src/server/telemetry/logger.ts",
        "src/server/telemetry/errors.ts",
        "src/server/telemetry",
        "src/server/http/problems.ts",
        "src/server/http/routes.ts",
        "src/server/main.ts",
        "src/server/management/runtime.ts",
        "src/server/identity",
        "src/server/repositories",
        "src/server/runs",
        "src/server/jobs",
        "src/server/capabilities",
        "src/server/tasks"
      ],
      "acceptanceChecks": [
        "Application server files have no remaining direct console diagnostics outside explicit local bootstrap/reporting fallbacks.",
        "Fastify, background and process failures set ERROR span status, record a safe exception, and emit a correlated log.",
        "Normal and error log records carry trace_id and span_id when an active context exists.",
        "Tests with secret and prompt canaries prove redaction before console and OTLP export.",
        "Local development output remains readable while OTLP is absent or disabled."
      ],
      "verification": [
        "npx vitest run src/server/telemetry src/server/http/problems.test.ts src/server/http/routes.test.ts",
        "rg 'console\\.(log|warn|error|info|debug)' src/server --glob '!**/*.test.ts'",
        "npm run check"
      ],
      "dependsOn": [
        "backend-foundation"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "backend-domain",
      "title": "Instrument runs, sessions, jobs, providers and merge flows",
      "scope": "Add a small vendor-neutral domain telemetry facade and place manual spans around run advance/lifecycle, phase transitions, Copilot/local session start-observe-finish, scheduled-job claim/schedule/execute, GitHub and other provider request boundaries, merge execution and conflict-resolution attempts. Add run started/succeeded/failed counters, phase and external latency histograms, job execution counters, and observable in-flight or queue-depth instruments wired to existing state. Use a fixed span/attribute vocabulary and allow-listed bounded values; never record prompts, transcripts, URLs, branch names, response bodies or secret-bearing errors. Preserve the effect ledger and runtime contract, and test representative GitHub-managed, factory-managed and scheduled-job paths plus error status.",
      "targetPaths": [
        "src/server/telemetry/domain.ts",
        "src/server/telemetry/domain.test.ts",
        "src/server/runs/engine.ts",
        "src/server/runs/github",
        "src/server/runs/factory-managed",
        "src/server/runs/github-managed",
        "src/server/runs/effects-runner.ts",
        "src/server/jobs/scheduler.ts",
        "src/server/jobs/github-managed.ts",
        "src/server/jobs/factory-managed.ts",
        "src/server/repositories/github.ts",
        "src/server/repositories/azure-devops.ts",
        "src/server/provider-http.ts",
        "src/server/runs/*.test.ts",
        "src/server/jobs/*.test.ts"
      ],
      "acceptanceChecks": [
        "One run flow contains run, phase and session spans with documented bounded identifiers and outcomes.",
        "Job scheduling/execution and merge/conflict handling emit duration and success/failure telemetry exactly once.",
        "Provider calls create external spans and latency/error metrics without recording URLs, tokens or response content.",
        "Queue depth/in-flight instruments report existing scheduler state without creating business state or persistence.",
        "Instrumented failures set ERROR status and share the correlated logger behavior."
      ],
      "verification": [
        "npx vitest run src/server/telemetry/domain.test.ts src/server/runs/engine.test.ts src/server/jobs/scheduler.test.ts",
        "npx vitest run src/server/runs/github-managed src/server/runs/factory-managed",
        "npm run check",
        "npm run coverage"
      ],
      "dependsOn": [
        "backend-logging"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "frontend-otel",
      "title": "Instrument the Svelte portal and propagate browser trace context",
      "scope": "Add exact-pinned browser OpenTelemetry packages and initialize a web provider before Svelte mounting. Instrument document load, resource and key owner interactions, fetch/XHR calls, in-app navigation, safe unhandled errors/rejections, page latency, API latency/errors and client error counters. Use a public non-secret runtime telemetry configuration derived from standard server OTEL settings; default to no-op when absent or disabled. Propagate W3C traceparent through the common portal fetch path to Fastify, permit only that propagation header if a future origin configuration requires CORS, and verify a UI action remains in one trace through the backend. Do not capture URLs/query/body fields, cookies, tokens, form values, issue text or owner/repository names.",
      "targetPaths": [
        "package.json",
        "package-lock.json",
        "src/web/telemetry/bootstrap.ts",
        "src/web/telemetry/navigation.ts",
        "src/web/telemetry/errors.ts",
        "src/web/telemetry/telemetry.test.ts",
        "src/web/main.ts",
        "src/web/main.test.ts",
        "src/web/portal-read.ts",
        "src/web/shell/navigation.svelte.ts",
        "src/web/runs/run-api.ts",
        "src/web",
        "src/server/http/routes.ts",
        "src/shared/api/schemas.ts",
        "vite.config.ts"
      ],
      "acceptanceChecks": [
        "Svelte mounts only after browser telemetry initialization completes or selects a no-op configuration.",
        "Page load, in-app navigation, key actions, fetch and browser errors/rejections produce safe telemetry.",
        "A browser fetch carries traceparent and Fastify recognizes its span as the same trace.",
        "Absent, invalid and disabled public browser configuration falls back to a no-op provider without UI breakage.",
        "Browser telemetry attributes and tests contain no query/body/cookie/token/PII canaries, and bundle impact is reported."
      ],
      "verification": [
        "npx vitest run --config vitest.ui.config.ts src/web/telemetry src/web/main.test.ts src/web/shell/navigation.test.ts",
        "npx playwright test",
        "npm run check",
        "npm run build"
      ],
      "dependsOn": [
        "backend-foundation"
      ],
      "visualEvidenceRequired": false
    },
    {
      "id": "telemetry-docs",
      "title": "Document configuration and complete end-to-end verification",
      "scope": "Document every supported standard OTEL environment variable, FACTORY browser/public configuration behavior, service/resource overrides, sampling defaults, signal endpoints, explicit disable flag, no-endpoint fallback and TLS/CORS expectations. Add a local collector recipe that requires no checked-in backend or collector image, update operator startup and security notes, and add a final integration test using in-memory providers to join browser context, Fastify, outbound and domain spans while checking sanitized logs and metrics. Review architecture and trust-model deltas, package size and shutdown behavior; update directly affected docs only and do not add observability infrastructure.",
      "targetPaths": [
        "README.md",
        ".env.example",
        "docs/architecture/README.md",
        "docs/architecture/threat-model.md",
        "src/server/telemetry",
        "src/web/telemetry",
        "src/server/build-app.test.ts",
        "src/web/main.test.ts",
        "package-lock.json"
      ],
      "acceptanceChecks": [
        "README and example configuration list endpoint, service, sampler, exporter, deployment environment and disable settings.",
        "Instructions run the factory without OTel and against a local OTLP collector without changing product behavior.",
        "An integration test proves browser-to-Fastify-to-outbound context continuity plus correlated logs and bounded metrics.",
        "Final secret/canary review covers traces, metrics, logs, browser events and shutdown failures.",
        "Only directly affected architecture/trust documentation changes, and no collector/backend is introduced."
      ],
      "verification": [
        "npm run check",
        "npm test",
        "npm run coverage",
        "npm run build",
        "npm run test:browser"
      ],
      "dependsOn": [
        "backend-domain",
        "frontend-otel"
      ],
      "visualEvidenceRequired": false
    }
  ]
}
```
