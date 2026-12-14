import Type, { type Static, type TSchema } from 'typebox';

const strictObject = <P extends Record<string, TSchema>>(properties: P) =>
  Type.Object(properties, { additionalProperties: false });

const isoTimestamp = Type.String({
  format: 'date-time',
  pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z$',
});
const traceIdSchema = Type.String({ pattern: '^[0-9a-f]{32}$' });
const spanIdSchema = Type.String({ pattern: '^[0-9a-f]{16}$' });
const unixNanoSchema = Type.String({ pattern: '^\\d{1,22}$' });

const TelemetryAttrValueSchema = Type.Union([
  Type.String({ maxLength: 160 }),
  Type.Number(),
  Type.Boolean(),
]);
export const TelemetryAttrsSchema = Type.Record(
  Type.String({ minLength: 1, maxLength: 80 }),
  TelemetryAttrValueSchema,
);

const BrowserAttrValueSchema = Type.Union([
  Type.String({ maxLength: 512 }),
  Type.Number(),
  Type.Boolean(),
]);
const BrowserAttrsSchema = Type.Record(
  Type.String({ minLength: 1, maxLength: 128 }),
  BrowserAttrValueSchema,
);

export const SafeErrorInfoSchema = strictObject({
  type: Type.String({ pattern: '^[A-Za-z][A-Za-z0-9_]{0,47}$' }),
  code: Type.String({ pattern: '^[A-Z0-9_:-]{1,64}$' }),
  frames: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 6 })),
});
export type SafeErrorInfo = Static<typeof SafeErrorInfoSchema>;

const SpanKindSchema = Type.Enum(['server', 'client', 'internal', 'producer', 'consumer']);
const SpanStatusSchema = Type.Enum(['ok', 'error', 'unset']);
const MetricKindSchema = Type.Enum(['counter', 'up_down_counter', 'gauge', 'histogram']);
const MetricTemporalitySchema = Type.Enum(['delta', 'cumulative']);
const LogLevelSchema = Type.Enum(['debug', 'info', 'warn', 'error']);
const TelemetrySourceSchema = Type.Enum(['server', 'browser']);
const TelemetrySignalSchema = Type.Enum(['trace', 'metric', 'log']);

export const TraceLinkSchema = strictObject({
  traceId: traceIdSchema,
  spanId: spanIdSchema,
});
export type TraceLink = Static<typeof TraceLinkSchema>;

export const MetricBucketsSchema = strictObject({
  boundaries: Type.Array(Type.Number(), { maxItems: 64 }),
  counts: Type.Array(Type.Integer({ minimum: 0 }), { maxItems: 65 }),
});
export type MetricBuckets = Static<typeof MetricBucketsSchema>;

const TraceEventSchema = strictObject({
  ts: isoTimestamp,
  name: Type.String({ minLength: 1, maxLength: 120 }),
  attrs: Type.Optional(TelemetryAttrsSchema),
});

const BrowserTraceEventSchema = strictObject({
  ts: isoTimestamp,
  name: Type.String({ minLength: 1, maxLength: 120 }),
  attrs: Type.Optional(BrowserAttrsSchema),
});

const telemetryRecordBaseProperties = {
  seq: Type.Integer({ minimum: 0 }),
  ts: isoTimestamp,
  source: TelemetrySourceSchema,
  service: Type.String({ minLength: 1, maxLength: 120 }),
  traceId: Type.Optional(traceIdSchema),
  spanId: Type.Optional(spanIdSchema),
  parentSpanId: Type.Optional(spanIdSchema),
};

export const TraceTelemetryRecordSchema = strictObject({
  ...telemetryRecordBaseProperties,
  signal: Type.Literal('trace'),
  name: Type.String({ minLength: 1, maxLength: 160 }),
  kind: SpanKindSchema,
  status: SpanStatusSchema,
  durationMs: Type.Number({ minimum: 0 }),
  attrs: TelemetryAttrsSchema,
  events: Type.Optional(Type.Array(TraceEventSchema, { maxItems: 64 })),
  links: Type.Optional(Type.Array(TraceLinkSchema, { maxItems: 32 })),
  error: Type.Optional(SafeErrorInfoSchema),
});
export type TraceTelemetryRecord = Static<typeof TraceTelemetryRecordSchema>;

export const MetricTelemetryRecordSchema = strictObject({
  ...telemetryRecordBaseProperties,
  signal: Type.Literal('metric'),
  name: Type.String({ minLength: 1, maxLength: 160 }),
  kind: MetricKindSchema,
  unit: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
  temporality: Type.Optional(MetricTemporalitySchema),
  startTs: Type.Optional(isoTimestamp),
  attrs: TelemetryAttrsSchema,
  value: Type.Optional(Type.Number()),
  count: Type.Optional(Type.Integer({ minimum: 0 })),
  sum: Type.Optional(Type.Number()),
  min: Type.Optional(Type.Number()),
  max: Type.Optional(Type.Number()),
  buckets: Type.Optional(MetricBucketsSchema),
});
export type MetricTelemetryRecord = Static<typeof MetricTelemetryRecordSchema>;

export const LogTelemetryRecordSchema = strictObject({
  ...telemetryRecordBaseProperties,
  signal: Type.Literal('log'),
  level: LogLevelSchema,
  event: Type.String({ minLength: 1, maxLength: 80 }),
  attrs: TelemetryAttrsSchema,
  error: Type.Optional(SafeErrorInfoSchema),
});
export type LogTelemetryRecord = Static<typeof LogTelemetryRecordSchema>;

export const TelemetryRecordSchema = Type.Union([
  TraceTelemetryRecordSchema,
  MetricTelemetryRecordSchema,
  LogTelemetryRecordSchema,
]);
export type TelemetryRecord = Static<typeof TelemetryRecordSchema>;

export const BrowserIngestTraceRecordSchema = strictObject({
  signal: Type.Literal('trace'),
  ts: Type.Optional(isoTimestamp),
  startTimeUnixNano: unixNanoSchema,
  endTimeUnixNano: unixNanoSchema,
  traceId: traceIdSchema,
  spanId: spanIdSchema,
  parentSpanId: Type.Optional(spanIdSchema),
  name: Type.String({ minLength: 1, maxLength: 160 }),
  kind: SpanKindSchema,
  status: SpanStatusSchema,
  durationMs: Type.Number({ minimum: 0 }),
  attrs: BrowserAttrsSchema,
  events: Type.Optional(Type.Array(BrowserTraceEventSchema, { maxItems: 64 })),
  links: Type.Optional(Type.Array(TraceLinkSchema, { maxItems: 32 })),
  error: Type.Optional(SafeErrorInfoSchema),
});

export const BrowserIngestMetricRecordSchema = strictObject({
  signal: Type.Literal('metric'),
  ts: Type.Optional(isoTimestamp),
  timeUnixNano: Type.Optional(unixNanoSchema),
  traceId: Type.Optional(traceIdSchema),
  spanId: Type.Optional(spanIdSchema),
  name: Type.String({ minLength: 1, maxLength: 160 }),
  kind: MetricKindSchema,
  unit: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
  attrs: BrowserAttrsSchema,
  value: Type.Optional(Type.Number()),
  count: Type.Optional(Type.Integer({ minimum: 0 })),
  sum: Type.Optional(Type.Number()),
  min: Type.Optional(Type.Number()),
  max: Type.Optional(Type.Number()),
  buckets: Type.Optional(MetricBucketsSchema),
});

export const BrowserIngestLogRecordSchema = strictObject({
  signal: Type.Literal('log'),
  ts: Type.Optional(isoTimestamp),
  timeUnixNano: Type.Optional(unixNanoSchema),
  traceId: Type.Optional(traceIdSchema),
  spanId: Type.Optional(spanIdSchema),
  level: LogLevelSchema,
  event: Type.String({ minLength: 1, maxLength: 80 }),
  attrs: BrowserAttrsSchema,
  error: Type.Optional(SafeErrorInfoSchema),
});

export const BrowserIngestRecordSchema = Type.Union([
  BrowserIngestTraceRecordSchema,
  BrowserIngestMetricRecordSchema,
  BrowserIngestLogRecordSchema,
]);
export type BrowserIngestRecord = Static<typeof BrowserIngestRecordSchema>;

export const TelemetryConfigResponseSchema = strictObject({
  enabled: Type.Boolean(),
  serviceName: Type.String({ minLength: 1, maxLength: 120 }),
  serviceVersion: Type.String({ minLength: 1, maxLength: 64 }),
  deploymentEnvironment: Type.String({ minLength: 1, maxLength: 64 }),
  samplingRatio: Type.Number({ minimum: 0, maximum: 1 }),
  ingestPath: Type.String({ minLength: 1, maxLength: 128 }),
  flushIntervalMs: Type.Integer({ minimum: 100, maximum: 60_000 }),
});
export type TelemetryConfigResponse = Static<typeof TelemetryConfigResponseSchema>;

export const TelemetryIngestRequestSchema = strictObject({
  records: Type.Array(BrowserIngestRecordSchema, { minItems: 1, maxItems: 50 }),
});
export type TelemetryIngestRequest = Static<typeof TelemetryIngestRequestSchema>;

export const TelemetryRecentResponseSchema = strictObject({
  records: Type.Array(TelemetryRecordSchema),
  lastSeq: Type.Integer({ minimum: 0 }),
  dropped: Type.Integer({ minimum: 0 }),
});
export type TelemetryRecentResponse = Static<typeof TelemetryRecentResponseSchema>;

export const TelemetryQuerySchema = strictObject({
  signal: Type.Optional(TelemetrySignalSchema),
  source: Type.Optional(TelemetrySourceSchema),
  traceId: Type.Optional(traceIdSchema),
  level: Type.Optional(LogLevelSchema),
  namePrefix: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  afterSeq: Type.Optional(Type.String({ pattern: '^(?:0|[1-9][0-9]{0,14})$' })),
  limit: Type.Optional(Type.String({ pattern: '^(?:[1-9]|[1-9][0-9]|[1-4][0-9]{2}|500)$' })),
});
export type TelemetryQuery = Static<typeof TelemetryQuerySchema>;
