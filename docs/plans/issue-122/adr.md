---
status: proposed
date: 2026-12-12
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# Add vendor-neutral OpenTelemetry to the portal and factory

Issue #122 adds observability across the Svelte portal and the Node/Fastify factory. This
decision defines where telemetry starts, which data may cross the telemetry boundary and how
disabled or unconfigured operation behaves. It does not choose a collector or backend.

## Context

Software Factory is one Node 24 process and one same-origin Svelte SPA (ADRs 0002 and 0003).
`src/server/main.ts` currently imports application modules and starts `buildApp`; there is no
module imported early enough to register Node auto-instrumentation. `src/server/build-app.ts`
creates Fastify with optional Pino logging and explicitly disables request logging. Server
background workers, jobs, repository recovery and a few portal components still use
`console.*` directly.

The factory's meaningful execution boundaries are represented in existing ports and modules:
the run engine in `src/server/runs/engine.ts`; GitHub and local session adapters under
`src/server/runs/`; scheduled work in `src/server/jobs/scheduler.ts`; provider reads and writes
through the repository and GitHub clients; merge/conflict work in the run adapters; and
same-origin browser requests through `src/web/portal-read.ts` and `src/web/runs/run-api.ts`.
Instrumentation can therefore observe these boundaries without changing the run state machine,
the effect ledger or a runtime contract.

OpenTelemetry changes the trust boundary. Traces, metrics and logs may leave the host and are
not protected by the repository's event/DTO schemas. ADR 0023 and the threat model forbid
tokens, MCP secrets and other sensitive data in logs and require untrusted agent/platform text
to be treated as data. Prompts, transcripts, cookies, authorization headers, URLs containing
query values, work-item bodies and exception contents must not be assumed safe.

The implementation also has to keep the product simple to run. An operator without an OTLP
endpoint must be able to start, test and stop Factory normally. Browser configuration cannot
read the server's process environment, so the server must publish only an allow-listed,
non-secret subset if browser telemetry is enabled.

## Decision

1. The production server executable MUST load a dedicated backend bootstrap before any
   application module import. The bootstrap owns all OpenTelemetry SDK setup and exact-pinned
   official Node packages; domain and route code uses vendor-neutral `@opentelemetry/api` and
   the Logs API only.
2. The resource MUST identify `service.name`, the exact package `service.version` and
   `deployment.environment`. Standard `OTEL_*` exporter, sampler and signal variables are the
   primary configuration. `OTEL_SDK_DISABLED=true` disables SDK instrumentation and export.
   When no endpoint is configured, exporters are no-op and local structured console remains
   available without an error.
3. The backend MUST register supported official HTTP, Fastify, outbound HTTP/`fetch` and
   synchronous SQLite instrumentation. A supported library instrumentation takes precedence;
   narrowly placed manual spans MAY cover a missing synchronous database boundary.
4. W3C Trace Context is the propagation format. Fastify extracts incoming `traceparent`, and
   browser `fetch` instrumentation injects it for the factory's same origin. The factory is
   not given a permissive general CORS policy. A future cross-origin collector is CORS-enabled
   at the collector, while a future distinct portal origin may allow only the trace propagation
   header in addition to the existing credential/CSRF headers.
5. Manual instrumentation MUST sit at stable existing boundaries: run advance/lifecycle,
   phase, session, scheduled-job claim/execute, external platform call, merge and
   conflict-resolution work. Span names and attribute keys are a documented fixed vocabulary.
   Runtime labels use glossary terminology and do not make the domain code branch on runtime
   names.
6. Telemetry data is allow-listed. Identifiers permitted on traces are limited to bounded
   factory/product ids needed for correlation. Metrics use route templates or bounded enums
   for method, status class, phase, capability, outcome and reason code. Prompts, transcripts,
   tokens, cookies, authorization headers, full URLs/query strings, request/response bodies,
   platform text, branch names, issue bodies, owner names and repository names MUST NOT be
   recorded.
7. Exceptions are normalized before telemetry. The active span MUST receive a safe exception
   with `recordException` and `ERROR` status at Fastify, domain and process error boundaries.
   A correlated structured log records the same safe error code; no raw exception property,
   cause chain or arbitrary diagnostic object is emitted by default.
8. One backend logger wraps the OTel Logs bridge or equivalent Fastify/Pino integration.
   Application diagnostics use it instead of direct `console.*`. It injects `trace_id` and
   `span_id` when active, preserves readable output locally, and exports structured records
   when configured. Export is asynchronous and MUST NOT become a business-path dependency.
9. Backend metrics include request count/duration/error class and domain run, phase/session,
   job, queue/in-flight and external-call counters or histograms. Instrumentation reports from
   existing module state and does not add a telemetry-owned database, worker or durable event.
10. `src/web/main.ts` MUST initialize only the required browser document/resource, interaction
    and fetch/XHR instrumentations before mounting Svelte. Navigation spans use the existing
    portal navigation state; explicit spans cover owner actions that are ambiguous as DOM
    events. Browser errors use the same redaction rules.
11. The server publishes a bounded, unauthenticated telemetry configuration snapshot only for
    browser endpoint, signal, resource and sampling needs. It MUST contain no token, secret,
    authorization material or collector credential. A missing, invalid or disabled snapshot
    selects a no-op browser provider.
12. Sampling is configurable through standard OTEL sampler settings. The production default
    is parent-based `traceidratio` with a low-volume ratio; development may use all sampled
    traces, but only when that is explicitly resolved by the environment. Errors and metrics
    still remain bounded rather than bypassing the sampling decision.
13. Tests use in-memory span, metric and log exporters. They MUST prove import order, child
    context propagation, correlated logs, error status, HTTP/domain metrics, bounded labels,
    redaction canaries, and configured/unconfigured/disabled startup without a collector.
14. This decision does not provision observability infrastructure, dashboards or alerts, and it
    does not alter business behavior, durable run events, effect-ledger semantics, API schemas
    used by business data, or the one-process architecture.

## Alternatives

- **Initialize the SDK directly in `main.ts`.** Rejected because ESM evaluates static imports
  before the module body, so Fastify and HTTP/client modules could already be loaded.
- **Instrument every flow ad hoc in its call site.** Rejected because duplicated SDK setup and
  inconsistent names, error handling and attribute redaction are difficult to review and test.
- **Use only Fastify logging and omit the Logs API.** Rejected because background workers,
  scheduled jobs and local sessions need structured correlation outside a request logger.
- **Use proprietary SDKs or an observability-specific backend API.** Rejected because the
  factory is self-hosted and the requirement is vendor-neutral traces, metrics and logs over
  OTLP.
- **Embed collector endpoints and settings in the Vite build.** Rejected because runtime
  operators would need a rebuild to change standard OTEL configuration, and build-time
  `VITE_*` variables diverge from backend OTEL settings.
- **Always export and sample 100 percent.** Rejected because self-hosted operators would incur
  storage/cost unexpectedly, while prompts and failures still require explicit redaction.
- **Reject startup when export is configured incorrectly.** Rejected for product availability.
  Configuration remains validated and diagnostics are safe, but an observability backend is
  not a prerequisite for serving the owner.

## Consequences

- **Good:** One browser action can be followed through Fastify, a provider/session/job call and
  back to a correlated log without changing domain persistence.
- **Good:** The common bootstrap and helpers make import ordering, sampling, shutdown and
  redaction testable at one boundary.
- **Good:** Operators can choose OTLP-compatible backends and run the factory without one.
- **Good:** Structured metrics provide bounded operational views of requests, runs, jobs and
  external work without creating another analytics store.
- **Cost:** Exact-pinned backend and browser OpenTelemetry packages add dependencies and
  maintenance, including the browser bundle and startup/shutdown tests.
- **Cost:** Manual instrumentation must remain aligned as run, job and provider ports evolve;
  the contract and canary tests become part of those modules' review.
- **Risk:** A supported auto-instrumentation or its package version may not cover every
  synchronous SQLite or provider call; narrow manual duration spans are the fallback.
- **Risk:** An exception's message, request object or provider response is still untrusted.
  Reviewers must keep raw values out of attributes and exception normalization.
- **Follow-up:** If an implementation needs new persisted telemetry data, broad CORS, a
  proprietary transport or BYOC/child-process instrumentation, it requires a separate owner
  decision rather than silently expanding this ADR.

## Amendments

- 2026-12-12: Initial proposed decision for issue #122.

## References

- Issue #122: Add OpenTelemetry traces, metrics, and logs to the Svelte frontend and Fastify backend.
- [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md)
- [ADR 0003](../../adr/0003-backend-one-node-process-fastify-modular-monolith.md)
- [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
- [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md)
- [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md)
- [ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
- [ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md)
- [Threat model](../../architecture/threat-model.md)
- [Runtime contract specification](../../superpowers/specs/2026-11-29-runtime-contract-design.md)
