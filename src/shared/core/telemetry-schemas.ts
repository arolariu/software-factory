import Type, { type Static } from 'typebox';
import {
  MAX_BROWSER_ATTR_KEY_LENGTH,
  MAX_BROWSER_ATTR_VALUE_LENGTH,
  MAX_LOG_EVENT_OR_PREFIX_LENGTH,
  MAX_METRIC_BUCKET_BOUNDARIES,
  MAX_METRIC_BUCKET_COUNTS,
  MAX_METRIC_UNIT_LENGTH,
  MAX_SAFE_ERROR_FRAME_LENGTH,
  MAX_SAFE_ERROR_FRAMES,
  MAX_TELEMETRY_ATTR_KEY_LENGTH,
  MAX_TELEMETRY_ATTR_VALUE_LENGTH,
  MAX_TELEMETRY_ENV_OR_VERSION_LENGTH,
  MAX_TELEMETRY_FLUSH_INTERVAL_MS,
  MAX_TELEMETRY_INGEST_PATH_LENGTH,
  MAX_TELEMETRY_INGEST_RECORDS,
  MAX_TELEMETRY_SERVICE_OR_EVENT_LENGTH,
  MAX_TELEMETRY_SIGNAL_NAME_LENGTH,
  MAX_TRACE_EVENTS,
  MAX_TRACE_LINKS,
  MIN_TELEMETRY_FLUSH_INTERVAL_MS,
  SAFE_ERROR_CODE_PATTERN,
  SAFE_ERROR_TYPE_PATTERN,
  SPAN_ID_PATTERN,
  TELEMETRY_AFTER_SEQ_PATTERN,
  TELEMETRY_LIMIT_PATTERN,
  TRACE_ID_PATTERN,
  UNIX_NANO_PATTERN,
} from './constants.js';
import { at, strictObject } from './schemas.js';

const traceIdSchema = Type.String({ pattern: TRACE_ID_PATTERN });
const spanIdSchema = Type.String({ pattern: SPAN_ID_PATTERN });
const unixNanoSchema = Type.String({ pattern: UNIX_NANO_PATTERN });

const TelemetryAttrValueSchema = Type.Union([
  Type.String({ maxLength: MAX_TELEMETRY_ATTR_VALUE_LENGTH }),
  Type.Number(),
  Type.Boolean(),
]);

/** Sanitized scalar attribute map stored on canonical telemetry sink records. */
export const TelemetryAttrsSchema = Type.Record(
  Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_ATTR_KEY_LENGTH }),
  TelemetryAttrValueSchema,
);

const BrowserAttrValueSchema = Type.Union([
  Type.String({ maxLength: MAX_BROWSER_ATTR_VALUE_LENGTH }),
  Type.Number(),
  Type.Boolean(),
]);
const BrowserAttrsSchema = Type.Record(
  Type.String({ minLength: 1, maxLength: MAX_BROWSER_ATTR_KEY_LENGTH }),
  BrowserAttrValueSchema,
);

/** Schema for redacted, secret-free error metadata attached to trace or log records. */
export const SafeErrorInfoSchema = strictObject({
  type: Type.String({ pattern: SAFE_ERROR_TYPE_PATTERN }),
  code: Type.String({ pattern: SAFE_ERROR_CODE_PATTERN }),
  frames: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: MAX_SAFE_ERROR_FRAME_LENGTH }), {
      maxItems: MAX_SAFE_ERROR_FRAMES,
    }),
  ),
});

/** Redacted error summary carried on telemetry records. */
export type SafeErrorInfo = Static<typeof SafeErrorInfoSchema>;

const SpanKindSchema = Type.Enum(['server', 'client', 'internal', 'producer', 'consumer']);
const SpanStatusSchema = Type.Enum(['ok', 'error', 'unset']);
const MetricKindSchema = Type.Enum(['counter', 'up_down_counter', 'gauge', 'histogram']);
const MetricTemporalitySchema = Type.Enum(['delta', 'cumulative']);
const LogLevelSchema = Type.Enum(['debug', 'info', 'warn', 'error']);
const TelemetrySourceSchema = Type.Enum(['server', 'browser']);
const TelemetrySignalSchema = Type.Enum(['trace', 'metric', 'log']);

/** Schema for an OpenTelemetry causal span link (`{ traceId, spanId }`). */
export const TraceLinkSchema = strictObject({
  traceId: traceIdSchema,
  spanId: spanIdSchema,
});

/** Causal link to another OpenTelemetry span. */
export type TraceLink = Static<typeof TraceLinkSchema>;

/** Schema for explicit histogram bucket boundaries and non-negative bucket counts. */
export const MetricBucketsSchema = strictObject({
  boundaries: Type.Array(Type.Number(), { maxItems: MAX_METRIC_BUCKET_BOUNDARIES }),
  counts: Type.Array(Type.Integer({ minimum: 0 }), { maxItems: MAX_METRIC_BUCKET_COUNTS }),
});

/** Explicit histogram bucket boundaries and counts for a metric data point. */
export type MetricBuckets = Static<typeof MetricBucketsSchema>;

const TraceEventSchema = strictObject({
  ts: at,
  name: Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_SERVICE_OR_EVENT_LENGTH }),
  attrs: Type.Optional(TelemetryAttrsSchema),
});

const BrowserTraceEventSchema = strictObject({
  ts: at,
  name: Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_SERVICE_OR_EVENT_LENGTH }),
  attrs: Type.Optional(BrowserAttrsSchema),
});

const telemetryRecordBaseProperties = {
  seq: Type.Integer({ minimum: 0 }),
  ts: at,
  source: TelemetrySourceSchema,
  service: Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_SERVICE_OR_EVENT_LENGTH }),
  traceId: Type.Optional(traceIdSchema),
  spanId: Type.Optional(spanIdSchema),
  parentSpanId: Type.Optional(spanIdSchema),
};

/** Canonical sink schema for a completed span (`signal: 'trace'`). */
export const TraceTelemetryRecordSchema = strictObject({
  ...telemetryRecordBaseProperties,
  signal: Type.Literal('trace'),
  name: Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_SIGNAL_NAME_LENGTH }),
  kind: SpanKindSchema,
  status: SpanStatusSchema,
  durationMs: Type.Number({ minimum: 0 }),
  attrs: TelemetryAttrsSchema,
  events: Type.Optional(Type.Array(TraceEventSchema, { maxItems: MAX_TRACE_EVENTS })),
  links: Type.Optional(Type.Array(TraceLinkSchema, { maxItems: MAX_TRACE_LINKS })),
  error: Type.Optional(SafeErrorInfoSchema),
});

/** Canonical sink record for a completed trace span. */
export type TraceTelemetryRecord = Static<typeof TraceTelemetryRecordSchema>;

/** Canonical sink schema for an aggregated metric data point (`signal: 'metric'`). */
export const MetricTelemetryRecordSchema = strictObject({
  ...telemetryRecordBaseProperties,
  signal: Type.Literal('metric'),
  name: Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_SIGNAL_NAME_LENGTH }),
  kind: MetricKindSchema,
  unit: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_METRIC_UNIT_LENGTH })),
  temporality: Type.Optional(MetricTemporalitySchema),
  startTs: Type.Optional(at),
  attrs: TelemetryAttrsSchema,
  value: Type.Optional(Type.Number()),
  count: Type.Optional(Type.Integer({ minimum: 0 })),
  sum: Type.Optional(Type.Number()),
  min: Type.Optional(Type.Number()),
  max: Type.Optional(Type.Number()),
  buckets: Type.Optional(MetricBucketsSchema),
});

/** Canonical sink record for an aggregated metric data point. */
export type MetricTelemetryRecord = Static<typeof MetricTelemetryRecordSchema>;

/** Canonical sink schema for a structured log event (`signal: 'log'`). */
export const LogTelemetryRecordSchema = strictObject({
  ...telemetryRecordBaseProperties,
  signal: Type.Literal('log'),
  level: LogLevelSchema,
  event: Type.String({ minLength: 1, maxLength: MAX_LOG_EVENT_OR_PREFIX_LENGTH }),
  attrs: TelemetryAttrsSchema,
  error: Type.Optional(SafeErrorInfoSchema),
});

/** Canonical sink record for a structured log event. */
export type LogTelemetryRecord = Static<typeof LogTelemetryRecordSchema>;

/** Discriminated union schema covering all canonical `TelemetrySink` records (`trace | metric | log`). */
export const TelemetryRecordSchema = Type.Union([
  TraceTelemetryRecordSchema,
  MetricTelemetryRecordSchema,
  LogTelemetryRecordSchema,
]);

/** Union of all canonical sink telemetry records. */
export type TelemetryRecord = Static<typeof TelemetryRecordSchema>;

/** Browser ingest schema for a client-side trace span before server-side sanitization. */
export const BrowserIngestTraceRecordSchema = strictObject({
  signal: Type.Literal('trace'),
  ts: Type.Optional(at),
  startTimeUnixNano: unixNanoSchema,
  endTimeUnixNano: unixNanoSchema,
  traceId: traceIdSchema,
  spanId: spanIdSchema,
  parentSpanId: Type.Optional(spanIdSchema),
  name: Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_SIGNAL_NAME_LENGTH }),
  kind: SpanKindSchema,
  status: SpanStatusSchema,
  durationMs: Type.Number({ minimum: 0 }),
  attrs: BrowserAttrsSchema,
  events: Type.Optional(Type.Array(BrowserTraceEventSchema, { maxItems: MAX_TRACE_EVENTS })),
  links: Type.Optional(Type.Array(TraceLinkSchema, { maxItems: MAX_TRACE_LINKS })),
  error: Type.Optional(SafeErrorInfoSchema),
});

/** Browser ingest schema for a client-side metric data point before server-side sanitization. */
export const BrowserIngestMetricRecordSchema = strictObject({
  signal: Type.Literal('metric'),
  ts: Type.Optional(at),
  timeUnixNano: Type.Optional(unixNanoSchema),
  traceId: Type.Optional(traceIdSchema),
  spanId: Type.Optional(spanIdSchema),
  name: Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_SIGNAL_NAME_LENGTH }),
  kind: MetricKindSchema,
  unit: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_METRIC_UNIT_LENGTH })),
  attrs: BrowserAttrsSchema,
  value: Type.Optional(Type.Number()),
  count: Type.Optional(Type.Integer({ minimum: 0 })),
  sum: Type.Optional(Type.Number()),
  min: Type.Optional(Type.Number()),
  max: Type.Optional(Type.Number()),
  buckets: Type.Optional(MetricBucketsSchema),
});

/** Browser ingest schema for a client-side structured log event before server-side sanitization. */
export const BrowserIngestLogRecordSchema = strictObject({
  signal: Type.Literal('log'),
  ts: Type.Optional(at),
  timeUnixNano: Type.Optional(unixNanoSchema),
  traceId: Type.Optional(traceIdSchema),
  spanId: Type.Optional(spanIdSchema),
  level: LogLevelSchema,
  event: Type.String({ minLength: 1, maxLength: MAX_LOG_EVENT_OR_PREFIX_LENGTH }),
  attrs: BrowserAttrsSchema,
  error: Type.Optional(SafeErrorInfoSchema),
});

/** Union schema for browser telemetry records submitted to `/api/telemetry/ingest`. */
export const BrowserIngestRecordSchema = Type.Union([
  BrowserIngestTraceRecordSchema,
  BrowserIngestMetricRecordSchema,
  BrowserIngestLogRecordSchema,
]);

/** Browser telemetry record payload submitted to `/api/telemetry/ingest`. */
export type BrowserIngestRecord = Static<typeof BrowserIngestRecordSchema>;

/** Response schema for `GET /api/telemetry/config` bootstrapping browser telemetry. */
export const TelemetryConfigResponseSchema = strictObject({
  enabled: Type.Boolean(),
  serviceName: Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_SERVICE_OR_EVENT_LENGTH }),
  serviceVersion: Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_ENV_OR_VERSION_LENGTH }),
  deploymentEnvironment: Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_ENV_OR_VERSION_LENGTH }),
  samplingRatio: Type.Number({ minimum: 0, maximum: 1 }),
  ingestPath: Type.String({ minLength: 1, maxLength: MAX_TELEMETRY_INGEST_PATH_LENGTH }),
  flushIntervalMs: Type.Integer({
    minimum: MIN_TELEMETRY_FLUSH_INTERVAL_MS,
    maximum: MAX_TELEMETRY_FLUSH_INTERVAL_MS,
  }),
});

/** Wire payload returned by `GET /api/telemetry/config`. */
export type TelemetryConfigResponse = Static<typeof TelemetryConfigResponseSchema>;

/** Request body schema for `POST /api/telemetry/ingest` (`1..50` browser records). */
export const TelemetryIngestRequestSchema = strictObject({
  records: Type.Array(BrowserIngestRecordSchema, { minItems: 1, maxItems: MAX_TELEMETRY_INGEST_RECORDS }),
});

/** Wire request payload accepted by `POST /api/telemetry/ingest`. */
export type TelemetryIngestRequest = Static<typeof TelemetryIngestRequestSchema>;

/** Response schema for `GET /api/telemetry/recent` returning buffered ring-sink records. */
export const TelemetryRecentResponseSchema = strictObject({
  records: Type.Array(TelemetryRecordSchema),
  lastSeq: Type.Integer({ minimum: 0 }),
  dropped: Type.Integer({ minimum: 0 }),
});

/** Wire response payload returned by `GET /api/telemetry/recent`. */
export type TelemetryRecentResponse = Static<typeof TelemetryRecentResponseSchema>;

/** Query-string filter schema shared by `GET /api/telemetry/recent` and `GET /api/telemetry/stream`. */
export const TelemetryQuerySchema = strictObject({
  signal: Type.Optional(TelemetrySignalSchema),
  source: Type.Optional(TelemetrySourceSchema),
  traceId: Type.Optional(traceIdSchema),
  level: Type.Optional(LogLevelSchema),
  namePrefix: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_LOG_EVENT_OR_PREFIX_LENGTH })),
  afterSeq: Type.Optional(Type.String({ pattern: TELEMETRY_AFTER_SEQ_PATTERN })),
  limit: Type.Optional(Type.String({ pattern: TELEMETRY_LIMIT_PATTERN })),
});

/** Parsed query parameters for telemetry read and SSE stream routes. */
export type TelemetryQuery = Static<typeof TelemetryQuerySchema>;

/** Grouped telemetry route and record schemas for HTTP route registration. */
export const TelemetrySchemas = {
  configResponse: TelemetryConfigResponseSchema,
  ingestRequest: TelemetryIngestRequestSchema,
  recentResponse: TelemetryRecentResponseSchema,
  query: TelemetryQuerySchema,
  record: TelemetryRecordSchema,
  browserIngestRecord: BrowserIngestRecordSchema,
} as const;
