# Inspecting telemetry

For a run's history, use its **Activity** tab. For a slow request or a service
failure, use telemetry. The portal and server emit OpenTelemetry traces, metrics
and logs; W3C trace context connects browser requests to server activity.
No collector is required. See [T2](architecture/diagrams/t2-telemetry-flow.md)
and [ADR 0031](adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md).

## Follow a request

The CLI server writes newline-delimited JSON to standard output. A rolling file
in the data directory also works on desktop, where stdout is reserved for the
sidecar protocol. With the default local directory:

```bash
tail -f data/telemetry/otel.ndjson
rg '"status":"error"|"level":"error"|"level":"warn"' data/telemetry/otel.ndjson
```

Find a record near the failure, then search for its `traceId` to follow the
request across `browser` and `server`. `spanId` and `parentSpanId` identify
individual operations. Each [record](../src/shared/core/telemetry-schemas.ts)
has `seq`, `ts`, `signal`, `source` and `service`. Traces include duration and
status, metrics carry values or histogram summaries, and logs carry event codes.

The [sink](../src/server/core/telemetry/sink.ts) rotates `otel.ndjson` at 10 MiB
and keeps `otel.1.ndjson`. Output queues are bounded and can drop records under
pressure. This is not an audit log. The [sanitizer](../src/server/core/telemetry/sanitize.ts)
filters sensitive fields, but files can still contain operational identifiers.
Protect them and review excerpts before sharing.

## Record everything in development

`bash scripts/dev-instance.sh start web` builds and serves the portal, and `start desktop`
builds and opens the development app. Both record every trace and log, and metrics
each second. They also keep the files that the server rotates out, in
`telemetry/history/`, up to 2 GB. In a debug build of the desktop app, `desktop.log`
includes debug messages too. To read a recording:

```bash
node .github/skills/investigate-factory-telemetry/telemetry.mjs overview data
```

Copilot's own SDK log stays off, because it could write prompts and answers.
A run's sessions are in its **Activity** tab instead.

## Inspect recent events in the browser

These [endpoints](../src/server/core/telemetry/routes.ts) require an owner
session. Use the signed-in browser; do not export cookies for a bug report.

- `GET /api/telemetry/recent?signal=trace&limit=100` reads the in-memory ring
  (2,000 records across signals).
- `GET /api/telemetry/stream` sends `telemetry` server-sent events with sequence
  IDs and 15-second keepalives. Resume with `Last-Event-ID` within the available
  history. Sequences are local to the process, not durable across restarts.

The query schema supports `signal`, `source`, `traceId`, `level`, `namePrefix`,
`afterSeq` and `limit` (1–500). The portal discovers its settings at
`GET /api/telemetry/config` and submits browser batches to
`POST /api/telemetry/ingest`. The browser never needs collector credentials.

## Repository indexing

`REPOSITORY_CACHE_READY` reports elapsed time (`duration_ms`) and whether
the default branch was already at the advertised tip (`cache.hit`).
`REPOSITORY_CACHE_FAILED` and `INFORMATION_FETCH_FAILED` distinguish a
cache failure from a failed optional information-branch fetch.
`INFORMATION_STAGED` reports `files.count`, `files.reused` and `bytes.count`.
`INFORMATION_STAGE_REUSED` indicates an explicit retry reused staged files.
`INFORMATION_PHASE` aggregates `duration_ms` by `index.phase` across files,
not one event per file. Index failures include `index.phase` and, for measured
limits, `limit.resource`, `limit.actual` and `limit.maximum`. Active progress
reads use local authorization only.
`INFORMATION_OPERATION` reports elapsed milliseconds and the outcome.
`INFORMATION_SEARCH` reports elapsed time, candidate and selection counts,
maximum score and outcome. Scores are channel-specific, not probabilities:
cosine for prose, normalized BM25 for symbols and 1 for exact symbols.
These scores exclude reranking bonuses. Both direct and related results
count as successful searches; success does not establish support. The
reader does not log missing names or query offsets.
Look for `INFORMATION_OPERATION_FAILED`,
`INFORMATION_INSPECTION_FAILED` and `INFORMATION_SEARCH_STOPPED` when a check
fails. Do not attach queries, paths, Git authors, excerpts or vectors to logs.
The [synthetic evaluation](../src/server/slices/repository-information/evaluation.test.ts)
measures cold and warm queries separately; its scores are not rollout gates.
The [v3 evaluation](../src/server/slices/repository-information/evaluation-v3.test.ts)
compares resolved answers with a frozen baseline. Run `npm test -- evaluation-v3 --silent=false`
for aggregate first, top-three, top-eight and mean reciprocal rank (misses
score zero). The held-out groups each retained six of six answers in eight.
First-place code answers rose from zero to six; first-place prose answers
fell from six to four, with all six still in three. The suite also checks
abstentions and partial results independently of answer rank. It measures
retrieval, not the quality of generated issues.

The following two measurements used the **previous encoder**, not BGE.
One Windows x64 run on an AMD EPYC 7763 with 64 GiB RAM and four synthetic
files took 693 ms to index, 31 ms for the first query and 6.5 ms for the
second. The initial tree was 15,689 bytes; changing one file changed 3,534
bytes of uncompressed content including the manifest. Process RSS increased
by about 37 MiB over the exercise. These are in-process fixture observations,
not Git storage sizes, provider latencies or production targets.

An offline Windows x64 replay of `e66ae9d923` used a disposable Git remote,
scripted provider checks and the packaged encoder. The initial transfer took
7.8 s locally. With that copy ready, indexing 994 eligible files took 45.4 s
and published 798 paths (22,024,854 bytes) using Git. An unchanged check took
3.1 s; a one-file update forced through the same Git transport took 9.6 s.
There were two source batches, no per-file REST reads and no provider calls
for active progress. These timings exclude real GitHub latency. A trial
Int8 conversion changed ranked results on two of ten queries and candidate
counts on all ten, so the index keeps Float32 vectors.

## Configure export

Supply settings to the server at startup. For a trusted local HTTP receiver:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 npm start
```

To disable the telemetry SDK and browser collection instead, use
`OTEL_SDK_DISABLED=true npm start`.

| [Setting](../src/server/core/telemetry/config.ts) | Behavior |
|---|---|
| `OTEL_SDK_DISABLED` | `true` or `1` disables telemetry. Default: enabled. |
| `OTEL_SERVICE_NAME` | Defaults to `software-factory`; the browser adds `-web`. |
| `OTEL_RESOURCE_ATTRIBUTES` | Comma-separated `key=value` pairs. `deployment.environment.name` defaults to `NODE_ENV`, or `development` if that is unset. Never include secrets. |
| `OTEL_TRACES_SAMPLER` | `always_on`, `always_off`, `traceidratio` or their `parentbased_` forms. Default: `parentbased_always_on`. |
| `OTEL_TRACES_SAMPLER_ARG` | Ratio from 0 to 1 for ratio samplers. The [server sampler](../src/server/core/telemetry/sdk.ts) defaults to 1. |
| `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER` | `otlp` (default) writes locally and also exports when an endpoint is configured. `console` writes locally only. `none` drops that signal everywhere: local output, browser records and export. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | No remote endpoint by default. For HTTP, the SDK appends `/v1/traces`, `/v1/metrics` or `/v1/logs`. |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` (default), `http/json` or `grpc`. |
| `OTEL_METRIC_EXPORT_INTERVAL` | Milliseconds, default `10000`, minimum `1000`. |

Per-signal `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` and
`OTEL_EXPORTER_OTLP_<SIGNAL>_PROTOCOL` override the shared values. Replace
`<SIGNAL>` with `TRACES`, `METRICS` or `LOGS`. Use the **full** URL, including
the signal path, for an HTTP endpoint override.

The exporters also read the standard `OTEL_EXPORTER_OTLP_HEADERS`, `_TIMEOUT`, `_COMPRESSION`,
`_CERTIFICATE`, `_CLIENT_CERTIFICATE` and `_CLIENT_KEY` variables, shared or per signal, and
`_INSECURE` for gRPC. Put collector credentials in `OTEL_EXPORTER_OTLP_HEADERS`.
