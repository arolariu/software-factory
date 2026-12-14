import {
  context,
  logs,
  metrics,
  propagation,
  SeverityNumber,
  SpanKind,
  SpanStatusCode,
  trace,
  ValueType,
} from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
  type LogRecordExporter,
  type ReadableLogRecord,
} from '@opentelemetry/sdk-logs';
import {
  AggregationTemporality,
  DataPointType,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import {
  SimpleSpanProcessor,
  StackContextManager,
  TracerProvider,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => [] as { type: string; url: string }[]);
const exporter = vi.hoisted(() => (type: string) => class {
  constructor(options: { url: string }) { calls.push({ type, url: options.url }); }
  export(_data: unknown, callback: (result: { code: number }) => void) { callback({ code: 0 }); }
  shutdown() { return Promise.resolve(); }
  forceFlush() { return Promise.resolve(); }
  selectAggregationTemporality() { return 1; }
});

vi.mock('@opentelemetry/exporter-trace-otlp-grpc', () => ({ OTLPTraceExporter: exporter('trace-grpc') }));
vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({ OTLPTraceExporter: exporter('trace-json') }));
vi.mock('@opentelemetry/exporter-trace-otlp-proto', () => ({ OTLPTraceExporter: exporter('trace-proto') }));
vi.mock('@opentelemetry/exporter-metrics-otlp-grpc', () => ({ OTLPMetricExporter: exporter('metric-grpc') }));
vi.mock('@opentelemetry/exporter-metrics-otlp-http', () => ({ OTLPMetricExporter: exporter('metric-json') }));
vi.mock('@opentelemetry/exporter-metrics-otlp-proto', () => ({ OTLPMetricExporter: exporter('metric-proto') }));

import {
  TelemetryRecordSchema,
  type BrowserIngestRecord,
} from '../../shared/api/telemetry-schemas.js';
import { recordSafeFailure } from './errors.js';
import {
  createBrowserMetricAggregator,
  forwardBrowserRecordsToOtlp,
  NdjsonLogRecordExporter,
  NdjsonMetricExporter,
  NdjsonSpanExporter,
  sanitizeBrowserIngestRecord,
  sanitizeSafeErrorInfo,
} from './exporters.js';
import { logEvent } from './logger.js';
import { startBackendTelemetry } from './sdk.js';
import { createTelemetrySink } from './sink.js';

afterEach(() => {
  calls.length = 0;
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
});

it.each([
  ['grpc', 'grpc'],
  ['http/json', 'json'],
  ['http/protobuf', 'proto'],
] as const)('selects %s exporters for both signals', async (protocol, type) => {
  const telemetry = startBackendTelemetry({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318/base',
    OTEL_EXPORTER_OTLP_PROTOCOL: protocol,
  }, { instrumentations: [] });
  expect(calls).toEqual([
    { type: `trace-${type}`, url: `http://collector:4318/base${protocol === 'grpc' ? '' : '/v1/traces'}` },
    { type: `metric-${type}`, url: `http://collector:4318/base${protocol === 'grpc' ? '' : '/v1/metrics'}` },
  ]);
  await telemetry.shutdown();
});

it('honors per-signal protocols and blank endpoint fallback', async () => {
  const telemetry = startBackendTelemetry({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318/base/',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: ' ',
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://collector:4318/custom',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/protobuf',
  }, { instrumentations: [] });
  expect(calls).toEqual([
    { type: 'trace-json', url: 'http://collector:4318/base/v1/traces' },
    { type: 'metric-proto', url: 'http://collector:4318/custom' },
  ]);
  await telemetry.shutdown();
});

it('falls back for a blank metric endpoint and an unsupported protocol', async () => {
  const telemetry = startBackendTelemetry({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector:4318/custom',
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: ' ',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'unsupported',
  }, { instrumentations: [] });
  expect(calls).toEqual([
    { type: 'trace-proto', url: 'http://collector:4318/custom' },
    { type: 'metric-proto', url: 'http://collector:4318/v1/metrics' },
  ]);
  await telemetry.shutdown();
});

it('disables invalid endpoints without revealing their values or failing startup', async () => {
  const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const logExporter = new InMemoryLogRecordExporter();
  const provider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
  });
  logs.setGlobalLoggerProvider(provider);
  try {
    const telemetry = startBackendTelemetry({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'not a valid endpoint',
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'file:///sensitive',
    }, { instrumentations: [] });
    expect(calls).toEqual([]);
    expect(diagnostic).not.toHaveBeenCalled();
    const records = logExporter.getFinishedLogRecords();
    expect(records).toHaveLength(2);
    expect(records.every((record) => record.body === 'TELEMETRY_ENDPOINT_INVALID')).toBe(true);
    expect(JSON.stringify(records)).not.toContain('not a valid endpoint');
    expect(JSON.stringify(records)).not.toContain('file:///sensitive');
    await telemetry.shutdown();
  } finally {
    await provider.shutdown();
    diagnostic.mockRestore();
  }
});

describe('NDJSON OTel exporters & browser OTLP forwarding', () => {
  it('NdjsonSpanExporter writes sanitized TraceTelemetryRecord preserving ids, events, and SafeErrorInfo', async () => {
    const sink = createTelemetrySink();
    const spanExporter = new NdjsonSpanExporter(sink);
    const provider = new TracerProvider({
      resource: resourceFromAttributes({ 'service.name': 'software-factory' }),
      spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
    });
    context.setGlobalContextManager(new StackContextManager().enable());
    trace.setGlobalTracerProvider(provider);

    try {
      const tracer = trace.getTracer('software-factory');
      tracer.startActiveSpan('POST /api/connections/:id/runs', { kind: SpanKind.SERVER }, (parentSpan) => {
        parentSpan.setAttribute('http.request.method', 'POST');
        parentSpan.setAttribute('http.route', '/api/connections/:id/runs');
        parentSpan.setAttribute('run.id', 'run-42');
        parentSpan.setAttribute('authorization', 'Bearer super-secret-token');
        parentSpan.setAttribute('unknown.attr', 'dropped');
        parentSpan.addEvent('attempt.start', {
          'session.attempt': 1,
          token: 'ghp_1234567890abcdefghij',
        });

        tracer.startActiveSpan('sqlite.insert.runs', { kind: SpanKind.INTERNAL }, (childSpan) => {
          childSpan.setAttribute('db.system', 'sqlite');
          childSpan.setAttribute('db.table', 'runs');
          const failure = Object.assign(new Error('secret db password in raw msg'), { code: 'SQLITE_BUSY' });
          recordSafeFailure(failure, 'error', { 'run.id': 'run-42' });
          childSpan.end();
        });

        parentSpan.setStatus({ code: SpanStatusCode.OK });
        parentSpan.end();
      });

      await spanExporter.forceFlush();
      await spanExporter.shutdown();
    } finally {
      await provider.shutdown();
    }

    const records = sink.query({ signal: 'trace' });
    expect(records).toHaveLength(2);
    expect(records.every((r) => Value.Check(TelemetryRecordSchema, r))).toBe(true);

    const child = records[0]!;
    const parent = records[1]!;
    expect(child.signal).toBe('trace');
    expect(parent.signal).toBe('trace');
    if (child.signal !== 'trace' || parent.signal !== 'trace') throw new Error('expected traces');

    expect(child.traceId).toBe(parent.traceId);
    expect(child.parentSpanId).toBe(parent.spanId);
    expect(child.name).toBe('sqlite.insert.runs');
    expect(child.kind).toBe('internal');
    expect(child.status).toBe('error');
    expect(child.error?.code).toBe('SQLITE_BUSY');
    expect(JSON.stringify(child)).not.toContain('secret db password');

    expect(parent.name).toBe('POST /api/connections/:id/runs');
    expect(parent.kind).toBe('server');
    expect(parent.status).toBe('ok');
    expect(parent.attrs).toEqual({
      'http.request.method': 'POST',
      'http.route': '/api/connections/:id/runs',
      'run.id': 'run-42',
    });
    expect(parent.events).toHaveLength(1);
    expect(parent.events![0]!.name).toBe('attempt.start');
    expect(parent.events![0]!.attrs).toEqual({ 'session.attempt': 1 });
    expect(JSON.stringify(parent)).not.toContain('super-secret-token');
    expect(JSON.stringify(parent)).not.toContain('ghp_1234567890');
  });

  it('NdjsonSpanExporter maps client/producer/consumer kinds, unsafe span names, and fallback errors', () => {
    const sink = createTelemetrySink();
    const spanExporter = new NdjsonSpanExporter(sink);
    const resource = resourceFromAttributes({});

    const makeSpan = (
      kind: SpanKind,
      name: string,
      statusCode: SpanStatusCode,
      events: ReadableSpan['events'] = [],
      attrs: ReadableSpan['attributes'] = {},
    ): ReadableSpan => ({
      name,
      kind,
      spanContext: () => ({ traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: 1 }),
      startTime: [1_700_000_000, 0],
      endTime: [1_700_000_000, 5_000_000],
      duration: [0, 5_000_000],
      status: { code: statusCode },
      attributes: attrs,
      links: [],
      events,
      ended: true,
      resource,
      instrumentationScope: { name: 'test' },
      droppedAttributesCount: 0,
      droppedEventsCount: 0,
      droppedLinksCount: 0,
    });

    const results: number[] = [];
    spanExporter.export(
      [
        makeSpan(SpanKind.CLIENT, 'https://api.github.com?token=ghp_1234567890abc', SpanStatusCode.ERROR, [
          {
            name: 'exception',
            time: [1_700_000_000, 2_000_000],
            attributes: { 'exception.type': 'TypeError', 'exception.message': 'RATE_LIMITED' },
          },
        ]),
        makeSpan(SpanKind.PRODUCER, 'run.advance', SpanStatusCode.UNSET),
        makeSpan(SpanKind.CONSUMER, 'job.execute', SpanStatusCode.ERROR, [], { 'error.code': 'JOB_TIMEOUT' }),
      ],
      (res) => results.push(res.code),
    );

    expect(results).toEqual([0]);
    const traces = sink.query({ signal: 'trace' });
    expect(traces).toHaveLength(3);
    expect(traces.every((r) => Value.Check(TelemetryRecordSchema, r))).toBe(true);

    const [client, producer, consumer] = traces;
    if (client?.signal !== 'trace' || producer?.signal !== 'trace' || consumer?.signal !== 'trace') {
      throw new Error('expected traces');
    }
    expect(client.kind).toBe('client');
    expect(client.name).toBe('http.client.request');
    expect(client.error).toEqual({ type: 'TypeError', code: 'RATE_LIMITED' });
    expect(producer.kind).toBe('producer');
    expect(producer.status).toBe('unset');
    expect(consumer.kind).toBe('consumer');
    expect(consumer.error).toEqual({ type: 'Error', code: 'JOB_TIMEOUT' });
  });

  it('NdjsonMetricExporter emits delta temporality, startTs, and histogram buckets while stripping correlation IDs', async () => {
    const sink = createTelemetrySink();
    const metricExporter = new NdjsonMetricExporter(sink);
    expect(metricExporter.selectAggregationTemporality()).toBe(AggregationTemporality.DELTA);

    const resourceMetrics: ResourceMetrics = {
      resource: resourceFromAttributes({ 'service.name': 'software-factory' }),
      scopeMetrics: [
        {
          scope: { name: 'software-factory' },
          metrics: [
            {
              descriptor: { name: 'factory.run.started', description: '', unit: '1', valueType: ValueType.INT },
              aggregationTemporality: AggregationTemporality.DELTA,
              dataPointType: DataPointType.SUM,
              isMonotonic: true,
              dataPoints: [
                {
                  startTime: [1_700_000_000, 0],
                  endTime: [1_700_000_010, 0],
                  attributes: { 'run.mode': 'factory_managed', 'run.id': 'run-999', secret: 'nope' },
                  value: 3,
                },
              ],
            },
            {
              descriptor: { name: 'http.server.request.active', description: '', unit: '', valueType: ValueType.INT },
              aggregationTemporality: AggregationTemporality.DELTA,
              dataPointType: DataPointType.SUM,
              isMonotonic: false,
              dataPoints: [
                {
                  startTime: [1_700_000_000, 0],
                  endTime: [1_700_000_010, 0],
                  attributes: { 'http.route': '/api/runs', 'request.id': 'req-1' },
                  value: 2,
                },
              ],
            },
            {
              descriptor: { name: 'factory.byoc.runners.connected', description: '', unit: '1', valueType: ValueType.INT },
              aggregationTemporality: AggregationTemporality.CUMULATIVE,
              dataPointType: DataPointType.GAUGE,
              dataPoints: [
                {
                  startTime: [1_700_000_000, 0],
                  endTime: [1_700_000_010, 0],
                  attributes: { 'runner.id': 'runner-7', 'byoc.state': 'connected' },
                  value: 1,
                },
              ],
            },
            {
              descriptor: { name: 'http.server.request.duration', description: '', unit: 'ms', valueType: ValueType.DOUBLE },
              aggregationTemporality: AggregationTemporality.DELTA,
              dataPointType: DataPointType.HISTOGRAM,
              dataPoints: [
                {
                  startTime: [1_700_000_000, 0],
                  endTime: [1_700_000_010, 0],
                  attributes: { 'http.route': '/api/runs', 'session.id': 'sess-1' },
                  value: {
                    buckets: { boundaries: [10, 50], counts: [1, 2, 0] },
                    count: 3,
                    sum: 75,
                    min: 5,
                    max: 45,
                  },
                },
              ],
            },
            {
              descriptor: { name: 'factory.db.query.duration', description: '', unit: 'ms', valueType: ValueType.DOUBLE },
              aggregationTemporality: AggregationTemporality.CUMULATIVE,
              dataPointType: DataPointType.EXPONENTIAL_HISTOGRAM,
              dataPoints: [
                {
                  startTime: [1_700_000_000, 0],
                  endTime: [1_700_000_010, 0],
                  attributes: { 'db.operation': 'select', 'connection.id': 'conn-1' },
                  value: {
                    count: 2,
                    sum: 14,
                    scale: 1,
                    zeroCount: 0,
                    positive: { offset: 0, bucketCounts: [2] },
                    negative: { offset: 0, bucketCounts: [] },
                    min: 4,
                    max: 10,
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    const codes: number[] = [];
    metricExporter.export(resourceMetrics, (res) => codes.push(res.code));
    await metricExporter.forceFlush();
    await metricExporter.shutdown();

    expect(codes).toEqual([0]);
    const records = sink.query({ signal: 'metric' });
    expect(records).toHaveLength(5);
    expect(records.every((r) => Value.Check(TelemetryRecordSchema, r))).toBe(true);

    const byName = new Map(records.map((r) => [r.signal === 'metric' ? r.name : '', r]));
    const counter = byName.get('factory.run.started');
    const upDown = byName.get('http.server.request.active');
    const gauge = byName.get('factory.byoc.runners.connected');
    const hist = byName.get('http.server.request.duration');
    const expHist = byName.get('factory.db.query.duration');

    if (
      counter?.signal !== 'metric'
      || upDown?.signal !== 'metric'
      || gauge?.signal !== 'metric'
      || hist?.signal !== 'metric'
      || expHist?.signal !== 'metric'
    ) {
      throw new Error('expected metrics');
    }

    const expectedStartTs = new Date(1_700_000_000 * 1_000).toISOString();
    expect(counter.kind).toBe('counter');
    expect(counter.temporality).toBe('delta');
    expect(counter.startTs).toBe(expectedStartTs);
    expect(counter.value).toBe(3);
    expect(counter.attrs).toEqual({ 'run.mode': 'factory_managed' });

    expect(upDown.kind).toBe('up_down_counter');
    expect(upDown.temporality).toBe('delta');
    expect(upDown.startTs).toBe(expectedStartTs);
    expect(upDown.value).toBe(2);
    expect(upDown.attrs).toEqual({ 'http.route': '/api/runs' });

    expect(gauge.kind).toBe('gauge');
    expect(gauge.temporality).toBe('cumulative');
    expect(gauge.startTs).toBe(expectedStartTs);
    expect(gauge.value).toBe(1);
    expect(gauge.attrs).toEqual({ 'byoc.state': 'connected' });

    expect(hist.kind).toBe('histogram');
    expect(hist.temporality).toBe('delta');
    expect(hist.startTs).toBe(expectedStartTs);
    expect(hist.unit).toBe('ms');
    expect(hist.count).toBe(3);
    expect(hist.sum).toBe(75);
    expect(hist.min).toBe(5);
    expect(hist.max).toBe(45);
    expect(hist.buckets).toEqual({ boundaries: [10, 50], counts: [1, 2, 0] });
    expect(hist.attrs).toEqual({ 'http.route': '/api/runs' });

    expect(expHist.kind).toBe('histogram');
    expect(expHist.temporality).toBe('cumulative');
    expect(expHist.buckets).toBeUndefined();
    expect(expHist.count).toBe(2);
    expect(expHist.attrs).toEqual({ 'db.operation': 'select' });
  });

  it('NdjsonMetricExporter emits non-cumulative delta increments and histogram buckets across two real MeterProvider exports', async () => {
    const sink = createTelemetrySink();
    const metricExporter = new NdjsonMetricExporter(sink);
    const reader = new PeriodicExportingMetricReader({
      exporter: metricExporter,
      exportIntervalMillis: 60_000,
    });
    const meterProvider = new MeterProvider({
      resource: resourceFromAttributes({ 'service.name': 'software-factory' }),
      readers: [reader],
    });
    try {
      const meter = meterProvider.getMeter('software-factory');
      const counter = meter.createCounter('factory.delta.count', { unit: '1' });
      const hist = meter.createHistogram('factory.delta.duration', { unit: 's' });

      counter.add(2, { 'operation.outcome': 'success' });
      hist.record(0.02, { 'operation.outcome': 'success' });
      await reader.forceFlush();

      counter.add(3, { 'operation.outcome': 'success' });
      hist.record(4, { 'operation.outcome': 'success' });
      await reader.forceFlush();

      const counterRecords = sink.query({ signal: 'metric' }).filter(
        (r) => r.signal === 'metric' && r.name === 'factory.delta.count',
      );
      expect(counterRecords).toHaveLength(2);
      expect(counterRecords.every((r) => Value.Check(TelemetryRecordSchema, r))).toBe(true);
      if (counterRecords[0]?.signal !== 'metric' || counterRecords[1]?.signal !== 'metric') {
        throw new Error('expected metrics');
      }
      expect(counterRecords[0].temporality).toBe('delta');
      expect(counterRecords[1].temporality).toBe('delta');
      expect(counterRecords[0].startTs).toBeDefined();
      expect(counterRecords[1].startTs).toBeDefined();
      // Delta values are interval increments (2 then 3), NOT cumulative (2 then 5)
      expect([counterRecords[0].value, counterRecords[1].value]).toEqual([2, 3]);

      const histRecords = sink.query({ signal: 'metric' }).filter(
        (r) => r.signal === 'metric' && r.name === 'factory.delta.duration',
      );
      expect(histRecords).toHaveLength(2);
      expect(histRecords.every((r) => Value.Check(TelemetryRecordSchema, r))).toBe(true);
      if (histRecords[0]?.signal !== 'metric' || histRecords[1]?.signal !== 'metric') {
        throw new Error('expected metrics');
      }
      expect(histRecords[0].temporality).toBe('delta');
      expect(histRecords[0].count).toBe(1);
      expect(histRecords[0].buckets?.boundaries.length).toBeGreaterThan(0);
      expect(histRecords[0].buckets?.counts.reduce((a, b) => a + b, 0)).toBe(1);
      expect(histRecords[1].temporality).toBe('delta');
      expect(histRecords[1].count).toBe(1);
      expect(histRecords[1].buckets?.counts.reduce((a, b) => a + b, 0)).toBe(1);
    } finally {
      await meterProvider.shutdown();
    }
  });

  it('preserves sanitized span links across NdjsonSpanExporter, sanitizeBrowserIngestRecord, and forwardBrowserRecordsToOtlp', () => {
    const sink = createTelemetrySink();
    const spanExporter = new NdjsonSpanExporter(sink);
    const validLinkA = { traceId: 'a'.repeat(32), spanId: '1'.repeat(16) };
    const validLinkB = { traceId: 'b'.repeat(32), spanId: '2'.repeat(16) };
    const rawLinks = [
      { context: { ...validLinkA, traceFlags: 1 } },
      { context: { traceId: 'invalid', spanId: '3'.repeat(16), traceFlags: 1 } },
      ...Array.from({ length: 40 }, () => ({ context: { ...validLinkB, traceFlags: 1 } })),
    ];

    spanExporter.export([
      {
        name: 'job.execute',
        kind: SpanKind.INTERNAL,
        spanContext: () => ({ traceId: 'c'.repeat(32), spanId: '4'.repeat(16), traceFlags: 1 }),
        startTime: [1_700_000_000, 0],
        endTime: [1_700_000_000, 5_000_000],
        duration: [0, 5_000_000],
        status: { code: SpanStatusCode.OK },
        attributes: {},
        links: rawLinks,
        events: [],
        ended: true,
        resource: resourceFromAttributes({ 'service.name': 'software-factory' }),
        instrumentationScope: { name: 'software-factory.domain' },
        droppedAttributesCount: 0,
        droppedEventsCount: 0,
        droppedLinksCount: 0,
      },
    ], () => undefined);

    const serverTrace = sink.query({ signal: 'trace' })[0]!;
    expect(Value.Check(TelemetryRecordSchema, serverTrace)).toBe(true);
    if (serverTrace.signal !== 'trace') throw new Error('expected trace');
    expect(serverTrace.links).toHaveLength(32);
    expect(serverTrace.links![0]).toEqual(validLinkA);
    expect(serverTrace.links![1]).toEqual(validLinkB);

    const browserTrace: BrowserIngestRecord = {
      signal: 'trace',
      ts: '2026-12-13T12:00:00.000Z',
      startTimeUnixNano: '1700000000000000000',
      endTimeUnixNano: '1700000000010000000',
      traceId: 'd'.repeat(32),
      spanId: '5'.repeat(16),
      name: 'ui.action.launch',
      kind: 'internal',
      status: 'ok',
      durationMs: 10,
      attrs: {},
      links: [validLinkA],
    };
    const sanitizedBrowserTrace = sink.write(sanitizeBrowserIngestRecord(browserTrace));
    expect(Value.Check(TelemetryRecordSchema, sanitizedBrowserTrace)).toBe(true);
    if (sanitizedBrowserTrace.signal !== 'trace') throw new Error('expected trace');
    expect(sanitizedBrowserTrace.links).toEqual([validLinkA]);

    const browserMetric: BrowserIngestRecord = {
      signal: 'metric',
      ts: '2026-12-13T12:00:00.000Z',
      name: 'ui.http.request.duration',
      kind: 'histogram',
      unit: 'ms',
      attrs: {},
      count: 1,
      sum: 15,
      buckets: { boundaries: [5, 10, 25], counts: [0, 0, 1, 0] },
    };
    const sanitizedBrowserMetric = sink.write(sanitizeBrowserIngestRecord(browserMetric));
    expect(Value.Check(TelemetryRecordSchema, sanitizedBrowserMetric)).toBe(true);
    if (sanitizedBrowserMetric.signal !== 'metric') throw new Error('expected metric');
    expect(sanitizedBrowserMetric.temporality).toBe('delta');
    expect(sanitizedBrowserMetric.buckets).toEqual({ boundaries: [5, 10, 25], counts: [0, 0, 1, 0] });

    const otlpSpans: ReadableSpan[] = [];
    forwardBrowserRecordsToOtlp(
      [browserTrace],
      { serviceName: 'software-factory', serviceVersion: '0.1.0', deploymentEnvironment: 'test' },
      { trace: { export: (s, cb) => { otlpSpans.push(...s); cb({ code: 0 }); }, shutdown: async () => undefined } },
    );
    expect(otlpSpans).toHaveLength(1);
    expect(otlpSpans[0]!.links).toEqual([
      { context: { traceId: validLinkA.traceId, spanId: validLinkA.spanId, traceFlags: 1 } },
    ]);
  });

  it('NdjsonLogRecordExporter writes sanitized LogTelemetryRecord with trace correlation and SafeErrorInfo', async () => {
    const sink = createTelemetrySink();
    const logExporter = new NdjsonLogRecordExporter(sink);
    const loggerProvider = new LoggerProvider({
      resource: resourceFromAttributes({ 'service.name': 'software-factory' }),
      processors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
    });
    logs.setGlobalLoggerProvider(loggerProvider);

    const tracerProvider = new TracerProvider();
    context.setGlobalContextManager(new StackContextManager().enable());
    trace.setGlobalTracerProvider(tracerProvider);

    try {
      trace.getTracer('test').startActiveSpan('run.phase', (span) => {
        const err = Object.assign(new Error('contains ghp_secret1234567890abcdef'), { code: 'RATE_LIMITED' });
        err.stack = [
          'Error: contains ghp_secret1234567890abcdef',
          '    at run (C:\\Users\\alice\\repo\\src\\server\\runs\\engine.ts:412:5)',
        ].join('\n');
        logEvent('error', 'PROVIDER_RATE_LIMITED', { 'run.id': 'run-77', password: 'secret' }, err);
        logEvent('debug', 'DEBUG_TICK', { count: 1 });
        logEvent('warn', 'DB_SLOW_QUERY', { 'db.table': 'runs', duration_ms: 82 });
        span.end();
      });

      // Also test direct export with severityText fallback and unsafe body/frames
      const rawRecord: ReadableLogRecord = {
        hrTime: [1_700_000_000, 0],
        hrTimeObserved: [1_700_000_000, 0],
        severityText: 'INFO',
        body: 'bad event with Bearer secret123',
        resource: resourceFromAttributes({ 'service.name': 'software-factory' }),
        instrumentationScope: { name: 'test' },
        attributes: {
          'error.type': 'ApiFailure',
          'error.code': 'HTTP_502',
          'error.frames': ['src/server/http/routes.ts:12', '/etc/passwd:1', 'src/a.ts:1?token=ghp_1234567890abcdef'],
        },
        droppedAttributesCount: 0,
      };
      const codes: number[] = [];
      logExporter.export([rawRecord], (res) => codes.push(res.code));
      expect(codes).toEqual([0]);

      await logExporter.forceFlush();
      await logExporter.shutdown();
    } finally {
      await loggerProvider.shutdown();
      await tracerProvider.shutdown();
    }

    const records = sink.query({ signal: 'log' });
    expect(records).toHaveLength(4);
    expect(records.every((r) => Value.Check(TelemetryRecordSchema, r))).toBe(true);

    const [errLog, debugLog, warnLog, rawLog] = records;
    if (
      errLog?.signal !== 'log'
      || debugLog?.signal !== 'log'
      || warnLog?.signal !== 'log'
      || rawLog?.signal !== 'log'
    ) {
      throw new Error('expected logs');
    }

    expect(errLog.level).toBe('error');
    expect(errLog.event).toBe('PROVIDER_RATE_LIMITED');
    expect(errLog.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(errLog.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(errLog.attrs).toEqual({
      'run.id': 'run-77',
      'error.type': 'Error',
      'error.code': 'RATE_LIMITED',
    });
    expect(errLog.error).toEqual({
      type: 'Error',
      code: 'RATE_LIMITED',
      frames: ['src/server/runs/engine.ts:412'],
    });
    expect(JSON.stringify(errLog)).not.toContain('ghp_secret');
    expect(JSON.stringify(errLog)).not.toContain('password');

    expect(debugLog.level).toBe('debug');
    expect(warnLog.level).toBe('warn');
    expect(rawLog.level).toBe('info');
    expect(rawLog.event).toBe('UNSAFE_LOG_EVENT');
    expect(rawLog.error).toEqual({
      type: 'ApiFailure',
      code: 'HTTP_502',
      frames: ['src/server/http/routes.ts:12'],
    });
  });

  it('forwardBrowserRecordsToOtlp preserves browser trace/span/parent ids, timestamps, service.name, and sanitizes untrusted inputs', () => {
    const exportedSpans: ReadableSpan[] = [];
    const exportedMetrics: ResourceMetrics[] = [];
    const exportedLogs: ReadableLogRecord[] = [];

    const mockTraceExporter: SpanExporter = {
      export: vi.fn((spans, cb) => {
        exportedSpans.push(...spans);
        cb({ code: 0 });
      }),
      shutdown: vi.fn(async () => undefined),
    };
    const mockMetricExporter: PushMetricExporter = {
      export: vi.fn((rm, cb) => {
        exportedMetrics.push(rm);
        cb({ code: 0 });
      }),
      forceFlush: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
    };
    const mockLogExporter: LogRecordExporter = {
      export: vi.fn((logRecords, cb) => {
        exportedLogs.push(...logRecords);
        cb({ code: 0 });
      }),
      forceFlush: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
    };

    const traceId = '0123456789abcdef0123456789abcdef';
    const parentSpanId = '1111222233334444';
    const spanId = '5555666677778888';

    const browserRecords: BrowserIngestRecord[] = [
      {
        signal: 'trace',
        startTimeUnixNano: '1700000000123000000',
        endTimeUnixNano: '1700000000623500000',
        traceId,
        spanId,
        parentSpanId,
        name: 'ui.action.run_launch',
        kind: 'client',
        status: 'error',
        durationMs: 500.5,
        attrs: {
          'ui.route': '/runs?token=ghp_1234567890abcdef',
          'ui.action': 'run_launch',
          'run.id': 'run-55',
          authorization: 'Bearer secret-browser-token',
          'unknown.key': 'drop-me',
        },
        events: [
          {
            ts: '2026-12-13T12:00:00.200Z',
            name: 'ui.retry Bearer secret-event',
            attrs: { 'ui.component': 'LaunchModal', cookie: 'sid=123' },
          },
        ],
        error: {
          type: 'PortalReadError',
          code: 'HTTP_502',
          frames: [
            'assets/index-abc123.js:14:9',
            'https://host/assets/a.js?token=ghp_1234567890abcdef:1:1',
            'C:\\Users\\alice\\secret.ts:99',
          ],
        },
      },
      {
        signal: 'trace',
        startTimeUnixNano: '1700000001000000000',
        endTimeUnixNano: '1700000001100000000',
        traceId,
        spanId: '9999aaaabbbbcccc',
        name: 'GET /api/runs?secret=ghp_1234567890abcdef',
        kind: 'client',
        status: 'ok',
        durationMs: 100,
        attrs: { 'ui.action': 'fetch' },
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000002000000000',
        name: 'ui.http.request.duration',
        kind: 'histogram',
        unit: 'ms',
        attrs: { 'ui.route': '/runs', 'run.id': 'run-55', secret: 'nope' },
        count: 1,
        sum: 42,
        min: 42,
        max: 42,
      },
      {
        signal: 'metric',
        ts: '2026-12-13T12:00:03.000Z',
        name: 'ui.navigation.count',
        kind: 'counter',
        unit: '1',
        attrs: { 'ui.route.to': '/runs' },
        value: 1,
      },
      {
        signal: 'metric',
        ts: '2026-12-13T12:00:03.500Z',
        name: 'ui.sse.active',
        kind: 'up_down_counter',
        attrs: { 'ui.sse.state': 'live' },
        value: 1,
      },
      {
        signal: 'metric',
        ts: '2026-12-13T12:00:04.000Z',
        name: 'ui.sse.reconnects',
        kind: 'gauge',
        attrs: { 'ui.sse.state': 'reconnecting' },
        value: 2,
      },
      {
        signal: 'log',
        timeUnixNano: '1700000005000000000',
        traceId,
        spanId,
        level: 'error',
        event: 'UI_UNHANDLED_REJECTION',
        attrs: {
          'ui.route': '/runs',
          'run.id': 'run-55',
          token: 'ghp_1234567890abcdef',
        },
        error: {
          type: 'TypeError',
          code: 'UI_RENDER_FAILED',
          frames: ['src/web/runs/Launch.svelte:42:7', '/home/user/private.ts:5'],
        },
      },
    ];

    forwardBrowserRecordsToOtlp(
      browserRecords,
      {
        serviceName: 'software-factory',
        serviceVersion: '0.1.0',
        deploymentEnvironment: 'production',
        resourceAttributes: { 'service.namespace': 'factory', 'service.instance.id': 'inst-1', 'auth.token': 'ghp_1234567890abcdef' },
      },
      {
        trace: mockTraceExporter,
        metric: mockMetricExporter,
        log: mockLogExporter,
      },
    );

    // Traces
    expect(exportedSpans).toHaveLength(2);
    const firstSpan = exportedSpans[0]!;
    expect(firstSpan.resource.attributes['service.name']).toBe('software-factory-web');
    expect(firstSpan.resource.attributes['service.version']).toBe('0.1.0');
    expect(firstSpan.resource.attributes['deployment.environment.name']).toBe('production');
    expect(firstSpan.resource.attributes['service.namespace']).toBe('factory');
    expect(firstSpan.resource.attributes['service.instance.id']).toBe('inst-1');
    expect(firstSpan.resource.attributes['auth.token']).toBeUndefined();
    expect(firstSpan.spanContext().traceId).toBe(traceId);
    expect(firstSpan.spanContext().spanId).toBe(spanId);
    expect(firstSpan.parentSpanContext?.spanId).toBe(parentSpanId);
    expect(firstSpan.startTime).toEqual([1_700_000_000, 123_000_000]);
    expect(firstSpan.endTime).toEqual([1_700_000_000, 623_500_000]);
    expect(firstSpan.duration).toEqual([0, 500_500_000]);
    expect(firstSpan.name).toBe('ui.action.run_launch');
    expect(firstSpan.attributes).toEqual({
      'ui.route': '[REDACTED]',
      'ui.action': 'run_launch',
      'run.id': 'run-55',
    });
    expect(firstSpan.events[0]!.name).toBe('[REDACTED]');
    expect(firstSpan.events[0]!.attributes).toEqual({ 'ui.component': 'LaunchModal' });
    const exceptionEvent = firstSpan.events.find((e) => e.name === 'exception');
    expect(exceptionEvent?.attributes).toEqual({
      'exception.type': 'PortalReadError',
      'exception.message': 'HTTP_502',
      'exception.stacktrace': 'assets/index-abc123.js:14:9',
    });
    expect(JSON.stringify(exportedSpans)).not.toContain('ghp_1234567890');
    expect(JSON.stringify(exportedSpans)).not.toContain('secret-browser-token');
    expect(JSON.stringify(exportedSpans)).not.toContain('Users\\alice');
    expect(exportedSpans[1]!.name).toBe('http.client.request');

    // Metrics
    expect(exportedMetrics).toHaveLength(1);
    const rm = exportedMetrics[0]!;
    expect(rm.resource.attributes['service.name']).toBe('software-factory-web');
    expect(rm.scopeMetrics[0]!.metrics).toHaveLength(4);
    const histMetric = rm.scopeMetrics[0]!.metrics[0]!;
    expect(histMetric.dataPointType).toBe(DataPointType.HISTOGRAM);
    expect(histMetric.dataPoints[0]!.endTime).toEqual([1_700_000_002, 0]);
    expect(histMetric.dataPoints[0]!.attributes).toEqual({ 'ui.route': '/runs' });
    expect(JSON.stringify(rm)).not.toContain('run-55');

    // Logs
    expect(exportedLogs).toHaveLength(1);
    const logRec = exportedLogs[0]!;
    expect(logRec.resource.attributes['service.name']).toBe('software-factory-web');
    expect(logRec.hrTime).toEqual([1_700_000_005, 0]);
    expect(logRec.spanContext?.traceId).toBe(traceId);
    expect(logRec.spanContext?.spanId).toBe(spanId);
    expect(logRec.severityNumber).toBe(SeverityNumber.ERROR);
    expect(logRec.body).toBe('UI_UNHANDLED_REJECTION');
    expect(logRec.attributes).toEqual({
      'ui.route': '/runs',
      'run.id': 'run-55',
      'error.type': 'TypeError',
      'error.code': 'UI_RENDER_FAILED',
      'error.frames': ['src/web/runs/Launch.svelte:42:7'],
    });
    expect(JSON.stringify(logRec)).not.toContain('ghp_1234567890');
    expect(JSON.stringify(logRec)).not.toContain('/home/user/private.ts');

    // Also verify sanitizeBrowserIngestRecord produces valid TelemetryRecords for sink
    const sink = createTelemetrySink();
    for (const rec of browserRecords) {
      const sanitized = sanitizeBrowserIngestRecord(rec, 'software-factory-web');
      const written = sink.write(sanitized);
      expect(written.source).toBe('browser');
      expect(written.service).toBe('software-factory-web');
      expect(Value.Check(TelemetryRecordSchema, written)).toBe(true);
    }

    // Throwing exporters must not throw out of forwardBrowserRecordsToOtlp
    expect(() => {
      forwardBrowserRecordsToOtlp(
        browserRecords,
        { serviceName: 'software-factory-web', serviceVersion: '0.1.0', deploymentEnvironment: 'test' },
        {
          trace: {
            export: () => { throw new Error('otlp trace fail'); },
            shutdown: async () => undefined,
          },
          metric: {
            export: () => { throw new Error('otlp metric fail'); },
            forceFlush: async () => undefined,
            shutdown: async () => undefined,
          },
          log: {
            export: () => { throw new Error('otlp log fail'); },
            forceFlush: async () => undefined,
            shutdown: async () => undefined,
          },
        },
      );
    }).not.toThrow();
  });

  it('handles edge cases in timestamps, empty optional fields, frame capping, and fallbacks', () => {
    const sink = createTelemetrySink();
    const spanExporter = new NdjsonSpanExporter(sink);
    const metricExporter = new NdjsonMetricExporter(sink);
    const logExporter = new NdjsonLogRecordExporter(sink);

    // Span with zero duration, event without attrs, and error status without error.code
    spanExporter.export([
      {
        name: 'run.advance',
        kind: SpanKind.INTERNAL,
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
        startTime: [1_700_000_000, 0],
        endTime: [1_700_000_000, 0],
        duration: [0, 0],
        status: { code: SpanStatusCode.ERROR },
        attributes: {},
        links: [],
        events: [
          { name: '   ', time: [1_700_000_000, 0] },
          ...Array.from({ length: 70 }, (_, i) => ({
            name: `ev.${i}`,
            time: [1_700_000_000, i * 1_000_000] as [number, number],
          })),
        ],
        ended: true,
        resource: resourceFromAttributes({}),
        instrumentationScope: { name: 'test' },
        droppedAttributesCount: 0,
        droppedEventsCount: 0,
        droppedLinksCount: 0,
      },
    ], () => undefined);

    const traceRec = sink.query({ signal: 'trace' })[0]!;
    if (traceRec.signal !== 'trace') throw new Error('expected trace');
    expect(traceRec.durationMs).toBe(0);
    expect(traceRec.events).toHaveLength(64);
    expect(traceRec.events![0]!.name).toBe('event');
    expect(traceRec.error).toEqual({ type: 'Error', code: 'INTERNAL_ERROR' });

    // Metric histogram without optional sum/min/max and empty name/unit
    metricExporter.export({
      resource: resourceFromAttributes({}),
      scopeMetrics: [{
        scope: { name: 'test' },
        metrics: [{
          descriptor: { name: '   ', description: '', unit: '   ', valueType: ValueType.INT },
          aggregationTemporality: AggregationTemporality.CUMULATIVE,
          dataPointType: DataPointType.HISTOGRAM,
          dataPoints: [{
            startTime: [1_700_000_000, 0],
            endTime: [1_700_000_000, 0],
            attributes: {},
            value: { buckets: { boundaries: [], counts: [1] }, count: 1 },
          }],
        }],
      }],
    }, () => undefined);

    const metricRec = sink.query({ signal: 'metric' })[0]!;
    if (metricRec.signal !== 'metric') throw new Error('expected metric');
    expect(metricRec.name).toBe('metric');
    expect(metricRec.unit).toBeUndefined();
    expect(metricRec.sum).toBeUndefined();

    // Log with spanContext, INFO severityNumber, unknown severityText, eventName fallback, >6 frames & non-string/invalid frames
    logExporter.export([
      {
        hrTime: [1_700_000_000, 0],
        hrTimeObserved: [1_700_000_000, 0],
        spanContext: { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), traceFlags: 1 },
        severityNumber: SeverityNumber.INFO,
        eventName: 'FALLBACK_EVENT',
        resource: resourceFromAttributes({}),
        instrumentationScope: { name: 'test' },
        attributes: {
          'error.type': 'bad type!',
          'error.code': 'bad code!',
          'error.frames': [
            123,
            'src/../secret.ts:1',
            'src/a.ts:1',
            'src/b.ts:2',
            'src/c.ts:3',
            'src/d.ts:4',
            'src/e.ts:5',
            'src/f.ts:6',
            'src/g.ts:7',
          ],
        },
        droppedAttributesCount: 0,
      },
      {
        hrTime: [1_700_000_001, 0],
        hrTimeObserved: [1_700_000_001, 0],
        severityText: 'CUSTOM_UNKNOWN',
        body: 'UNKNOWN_SEV_EVENT',
        resource: resourceFromAttributes({}),
        instrumentationScope: { name: 'test' },
        attributes: {},
        droppedAttributesCount: 0,
      },
    ], () => undefined);

    const logRecs = sink.query({ signal: 'log' });
    expect(logRecs).toHaveLength(2);
    if (logRecs[0]?.signal !== 'log' || logRecs[1]?.signal !== 'log') throw new Error('expected logs');
    expect(logRecs[0].traceId).toBe('c'.repeat(32));
    expect(logRecs[0].event).toBe('FALLBACK_EVENT');
    expect(logRecs[0].error).toEqual({
      type: 'Error',
      code: 'INTERNAL_ERROR',
      frames: ['src/a.ts:1', 'src/b.ts:2', 'src/c.ts:3', 'src/d.ts:4', 'src/e.ts:5', 'src/f.ts:6'],
    });
    expect(logRecs[1].level).toBe('info');

    // Browser OTLP forwarding edge cases: nano borrow, negative duration clamp, missing optional fields & no exporters
    const capturedSpans: ReadableSpan[] = [];
    const capturedMetrics: ResourceMetrics[] = [];
    const capturedLogs: ReadableLogRecord[] = [];
    const edgeRecords: BrowserIngestRecord[] = [
      {
        signal: 'trace',
        startTimeUnixNano: '1700000000900000000',
        endTimeUnixNano: '1700000001100000000',
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        name: 'ui.navigate',
        kind: 'internal',
        status: 'unset',
        durationMs: 200,
        attrs: {},
        events: [{ ts: '2026-12-13T12:00:00.000Z', name: '   ' }],
      },
      {
        signal: 'trace',
        startTimeUnixNano: '1700000002000000000',
        endTimeUnixNano: '1700000001000000000',
        traceId: 'a'.repeat(32),
        spanId: 'c'.repeat(16),
        name: 'ui.document.load',
        kind: 'internal',
        status: 'error',
        durationMs: 0,
        attrs: {},
        error: { type: 'Error', code: 'LOAD_FAIL' },
      },
      {
        signal: 'metric',
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        name: '   ',
        kind: 'histogram',
        attrs: {},
      },
      {
        signal: 'metric',
        name: 'ui.empty.gauge',
        kind: 'gauge',
        attrs: {},
      },
      {
        signal: 'metric',
        name: 'ui.empty.counter',
        kind: 'counter',
        attrs: {},
      },
      {
        signal: 'log',
        level: 'info',
        event: 'UI_BOOT',
        attrs: {},
      },
      {
        signal: 'log',
        level: 'warn',
        event: 'UI_WARN_NO_FRAMES',
        attrs: {},
        error: { type: 'Error', code: 'WARN_CODE' },
      },
    ];

    forwardBrowserRecordsToOtlp(
      edgeRecords,
      { serviceName: '   ', serviceVersion: '0.1.0', deploymentEnvironment: 'test' },
      {
        trace: { export: (s, cb) => { capturedSpans.push(...s); cb({ code: 0 }); }, shutdown: async () => undefined },
        metric: { export: (m, cb) => { capturedMetrics.push(m); cb({ code: 0 }); }, forceFlush: async () => undefined, shutdown: async () => undefined },
        log: { export: (l, cb) => { capturedLogs.push(...l); cb({ code: 0 }); }, forceFlush: async () => undefined, shutdown: async () => undefined },
      },
    );
    // Also verify no-op when exporters object is empty
    forwardBrowserRecordsToOtlp(
      edgeRecords,
      { serviceName: 'software-factory', serviceVersion: '0.1.0', deploymentEnvironment: 'test' },
      {},
    );

    expect(capturedSpans[0]!.duration).toEqual([0, 200_000_000]);
    expect(capturedSpans[0]!.events[0]!.name).toBe('event');
    expect(capturedSpans[1]!.duration).toEqual([0, 0]);
    expect(capturedSpans[1]!.resource.attributes['service.name']).toBe('software-factory-web');
    expect(capturedMetrics[0]!.scopeMetrics[0]!.metrics[0]!.descriptor.name).toBe('metric');
    expect(capturedLogs[0]!.spanContext).toBeUndefined();
    expect(capturedLogs[1]!.attributes['error.frames']).toBeUndefined();

    // Verify sanitizeBrowserIngestRecord on edgeRecords
    for (const rec of edgeRecords) {
      const sanitized = sanitizeBrowserIngestRecord(rec);
      const written = sink.write(sanitized);
      expect(Value.Check(TelemetryRecordSchema, written)).toBe(true);
    }
  });

  it('rejects relative URL query strings and fragments in metric names, span event names, and units', () => {
    const sink = createTelemetrySink();
    const spanExporter = new NdjsonSpanExporter(sink);
    const metricExporter = new NdjsonMetricExporter(sink);

    spanExporter.export([
      {
        name: 'run.advance',
        kind: SpanKind.INTERNAL,
        spanContext: () => ({ traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: 1 }),
        startTime: [1_700_000_000, 0],
        endTime: [1_700_000_000, 1_000_000],
        duration: [0, 1_000_000],
        status: { code: SpanStatusCode.OK },
        attributes: {},
        links: [],
        events: [
          { name: '/runs?state=abc', time: [1_700_000_000, 0] },
          { name: '/runs#secret-fragment', time: [1_700_000_000, 500_000] },
        ],
        ended: true,
        resource: resourceFromAttributes({ 'service.name': 'software-factory' }),
        instrumentationScope: { name: 'test' },
        droppedAttributesCount: 0,
        droppedEventsCount: 0,
        droppedLinksCount: 0,
      },
    ], () => undefined);

    metricExporter.export({
      resource: resourceFromAttributes({ 'service.name': 'software-factory' }),
      scopeMetrics: [{
        scope: { name: 'test' },
        metrics: [
          {
            descriptor: { name: '/api/runs?code=secret', description: '', unit: 'ms?leak=1', valueType: ValueType.INT },
            aggregationTemporality: AggregationTemporality.CUMULATIVE,
            dataPointType: DataPointType.SUM,
            isMonotonic: true,
            dataPoints: [{ startTime: [1_700_000_000, 0], endTime: [1_700_000_000, 0], attributes: {}, value: 1 }],
          },
          {
            descriptor: { name: '/api/runs#frag', description: '', unit: '', valueType: ValueType.INT },
            aggregationTemporality: AggregationTemporality.CUMULATIVE,
            dataPointType: DataPointType.GAUGE,
            dataPoints: [{ startTime: [1_700_000_000, 0], endTime: [1_700_000_000, 0], attributes: {}, value: 2 }],
          },
        ],
      }],
    }, () => undefined);

    const browserRecords: BrowserIngestRecord[] = [
      {
        signal: 'trace',
        startTimeUnixNano: '1700000000000000000',
        endTimeUnixNano: '1700000000100000000',
        traceId: '3'.repeat(32),
        spanId: '4'.repeat(16),
        name: 'ui.navigate',
        kind: 'client',
        status: 'ok',
        durationMs: 100,
        attrs: {},
        events: [
          { ts: '2026-12-13T12:00:00.000Z', name: '/runs?state=abc' },
          { ts: '2026-12-13T12:00:00.050Z', name: '/runs#secret-fragment' },
        ],
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000000000000000',
        name: '/api/runs?code=secret',
        kind: 'counter',
        unit: '1?x=y',
        attrs: {},
        value: 1,
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000000000000000',
        name: '/api/runs#frag',
        kind: 'gauge',
        attrs: {},
        value: 1,
      },
    ];

    for (const rec of browserRecords) {
      const written = sink.write(sanitizeBrowserIngestRecord(rec));
      expect(Value.Check(TelemetryRecordSchema, written)).toBe(true);
    }

    const exportedSpans: ReadableSpan[] = [];
    const exportedMetrics: ResourceMetrics[] = [];
    forwardBrowserRecordsToOtlp(
      browserRecords,
      { serviceName: 'software-factory', serviceVersion: '0.1.0', deploymentEnvironment: 'test' },
      {
        trace: { export: (s, cb) => { exportedSpans.push(...s); cb({ code: 0 }); }, shutdown: async () => undefined },
        metric: { export: (m, cb) => { exportedMetrics.push(m); cb({ code: 0 }); }, forceFlush: async () => undefined, shutdown: async () => undefined },
      },
    );

    const allSinkRecords = sink.query();
    const serializedAll = JSON.stringify({ allSinkRecords, exportedSpans, exportedMetrics });
    expect(serializedAll).not.toContain('?code=secret');
    expect(serializedAll).not.toContain('?state=abc');
    expect(serializedAll).not.toContain('#secret-fragment');
    expect(serializedAll).not.toContain('#frag');
    expect(serializedAll).not.toContain('?leak=1');
    expect(serializedAll).not.toContain('?x=y');

    const traceRecords = sink.query({ signal: 'trace' });
    expect(traceRecords).toHaveLength(2);
    for (const rec of traceRecords) {
      if (rec.signal !== 'trace') throw new Error('expected trace');
      expect(rec.events?.map((e) => e.name)).toEqual(['[REDACTED]', '[REDACTED]']);
    }

    const metricRecords = sink.query({ signal: 'metric' });
    expect(metricRecords).toHaveLength(4);
    for (const rec of metricRecords) {
      if (rec.signal !== 'metric') throw new Error('expected metric');
      expect(rec.name).toBe('metric');
      expect(rec.unit).toBeUndefined();
    }

    expect(exportedSpans[0]!.events.map((e) => e.name)).toEqual(['[REDACTED]', '[REDACTED]']);
    expect(exportedMetrics[0]!.scopeMetrics[0]!.metrics.map((m) => m.descriptor.name)).toEqual(['metric', 'metric']);
    expect(exportedMetrics[0]!.scopeMetrics[0]!.metrics[0]!.descriptor.unit).toBe('');
  });

  it('guards against out-of-range unixNano and unparseable ISO timestamps without throwing or aborting batches', () => {
    const sink = createTelemetrySink();
    const spanExporter = new NdjsonSpanExporter(sink);

    // Server span with out-of-range startTime and non-finite duration
    expect(() => {
      spanExporter.export([
        {
          name: 'run.advance',
          kind: SpanKind.INTERNAL,
          spanContext: () => ({ traceId: '5'.repeat(32), spanId: '6'.repeat(16), traceFlags: 1 }),
          startTime: [9_999_999_999_999, 0],
          endTime: [9_999_999_999_999, 0],
          duration: [Number.NaN, 0],
          status: { code: SpanStatusCode.OK },
          attributes: {},
          links: [],
          events: [{ name: 'attempt.start', time: [Number.POSITIVE_INFINITY, 0] }],
          ended: true,
          resource: resourceFromAttributes({ 'service.name': 'software-factory' }),
          instrumentationScope: { name: 'test' },
          droppedAttributesCount: 0,
          droppedEventsCount: 0,
          droppedLinksCount: 0,
        },
      ], () => undefined);
    }).not.toThrow();

    const serverTrace = sink.query({ signal: 'trace' })[0]!;
    expect(Value.Check(TelemetryRecordSchema, serverTrace)).toBe(true);
    if (serverTrace.signal !== 'trace') throw new Error('expected trace');
    expect(serverTrace.durationMs).toBe(0);

    // Schema-valid 22-digit / 21-digit unixNano & unparseable ISO timestamps in browser batch
    const browserRecords: BrowserIngestRecord[] = [
      {
        signal: 'trace',
        startTimeUnixNano: '9999999999999999999999',
        endTimeUnixNano: '9999999999999999999999',
        traceId: '7'.repeat(32),
        spanId: '8'.repeat(16),
        name: 'ui.navigate',
        kind: 'client',
        status: 'ok',
        durationMs: Number.NaN,
        attrs: {},
        events: [{ ts: '9999-99-99T99:99:99Z', name: 'ui.click' }],
      },
      {
        signal: 'trace',
        ts: '9999-99-99T99:99:99Z',
        startTimeUnixNano: 'not-numeric',
        endTimeUnixNano: '1700000000100000000',
        traceId: '7'.repeat(32),
        spanId: '9'.repeat(16),
        name: 'ui.action.submit',
        kind: 'internal',
        status: 'ok',
        durationMs: 12,
        attrs: {},
      },
      {
        signal: 'metric',
        timeUnixNano: '9999999999999999999999',
        name: 'ui.http.request.duration',
        kind: 'counter',
        attrs: {},
        value: 1,
      },
      {
        signal: 'metric',
        timeUnixNano: '999999999999999999999',
        name: 'ui.navigation.count',
        kind: 'counter',
        attrs: {},
        value: 1,
      },
      {
        signal: 'metric',
        ts: '9999-99-99T99:99:99Z',
        name: 'ui.sse.active',
        kind: 'gauge',
        attrs: {},
        value: 1,
      },
      {
        signal: 'log',
        ts: 'not-a-timestamp',
        level: 'info',
        event: 'UI_BOOT',
        attrs: {},
      },
      {
        signal: 'log',
        timeUnixNano: '9999999999999999999999',
        level: 'warn',
        event: 'UI_CLOCK_SKEW',
        attrs: {},
      },
    ];

    for (const rec of browserRecords) {
      const sanitized = sanitizeBrowserIngestRecord(rec);
      const written = sink.write(sanitized);
      expect(Value.Check(TelemetryRecordSchema, written)).toBe(true);
    }

    const exportedSpans: ReadableSpan[] = [];
    const exportedMetrics: ResourceMetrics[] = [];
    const exportedLogs: ReadableLogRecord[] = [];

    expect(() => {
      forwardBrowserRecordsToOtlp(
        browserRecords,
        { serviceName: 'software-factory', serviceVersion: '0.1.0', deploymentEnvironment: 'test' },
        {
          trace: { export: (s, cb) => { exportedSpans.push(...s); cb({ code: 0 }); }, shutdown: async () => undefined },
          metric: { export: (m, cb) => { exportedMetrics.push(m); cb({ code: 0 }); }, forceFlush: async () => undefined, shutdown: async () => undefined },
          log: { export: (l, cb) => { exportedLogs.push(...l); cb({ code: 0 }); }, forceFlush: async () => undefined, shutdown: async () => undefined },
        },
      );
    }).not.toThrow();

    expect(exportedSpans).toHaveLength(2);
    for (const span of exportedSpans) {
      expect(Number.isFinite(span.startTime[0])).toBe(true);
      expect(Number.isFinite(span.startTime[1])).toBe(true);
      expect(Number.isFinite(span.endTime[0])).toBe(true);
      expect(Number.isFinite(span.endTime[1])).toBe(true);
      for (const ev of span.events) {
        expect(Number.isFinite(ev.time[0])).toBe(true);
        expect(Number.isFinite(ev.time[1])).toBe(true);
      }
    }

    expect(exportedMetrics).toHaveLength(1);
    const metricsOut = exportedMetrics[0]!.scopeMetrics[0]!.metrics;
    expect(metricsOut).toHaveLength(3);
    for (const m of metricsOut) {
      expect(Number.isFinite(m.dataPoints[0]!.endTime[0])).toBe(true);
      expect(Number.isFinite(m.dataPoints[0]!.endTime[1])).toBe(true);
    }

    expect(exportedLogs).toHaveLength(2);
    for (const l of exportedLogs) {
      expect(Number.isFinite(l.hrTime[0])).toBe(true);
      expect(Number.isFinite(l.hrTime[1])).toBe(true);
    }
  });

  it('clamps oversized OTEL_SERVICE_NAME values to 120 chars for server and 116+4 chars for browser records', () => {
    const longBase = 'a'.repeat(140);
    const longWeb = `${'b'.repeat(140)}-web`;
    const sink = createTelemetrySink();
    const spanExporter = new NdjsonSpanExporter(sink, longBase);
    const metricExporter = new NdjsonMetricExporter(sink, longBase);
    const logExporter = new NdjsonLogRecordExporter(sink, longBase);

    spanExporter.export([
      {
        name: 'run.advance',
        kind: SpanKind.INTERNAL,
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
        startTime: [1_700_000_000, 0],
        endTime: [1_700_000_000, 1_000_000],
        duration: [0, 1_000_000],
        status: { code: SpanStatusCode.OK },
        attributes: {},
        links: [],
        events: [],
        ended: true,
        resource: resourceFromAttributes({ 'service.name': longBase }),
        instrumentationScope: { name: 'test' },
        droppedAttributesCount: 0,
        droppedEventsCount: 0,
        droppedLinksCount: 0,
      },
    ], () => undefined);

    metricExporter.export({
      resource: resourceFromAttributes({ 'service.name': longBase }),
      scopeMetrics: [{
        scope: { name: 'test' },
        metrics: [{
          descriptor: { name: 'factory.test.count', description: '', unit: '1', valueType: ValueType.INT },
          aggregationTemporality: AggregationTemporality.CUMULATIVE,
          dataPointType: DataPointType.SUM,
          isMonotonic: true,
          dataPoints: [{ startTime: [1_700_000_000, 0], endTime: [1_700_000_000, 0], attributes: {}, value: 1 }],
        }],
      }],
    }, () => undefined);

    logExporter.export([
      {
        hrTime: [1_700_000_000, 0],
        hrTimeObserved: [1_700_000_000, 0],
        severityNumber: SeverityNumber.INFO,
        body: 'SERVICE_CLAMP_TEST',
        resource: resourceFromAttributes({}),
        instrumentationScope: { name: 'test' },
        attributes: {},
        droppedAttributesCount: 0,
      },
    ], () => undefined);

    const browserFromBase = sink.write(sanitizeBrowserIngestRecord({
      signal: 'log',
      ts: '2026-12-13T12:00:00.000Z',
      level: 'info',
      event: 'UI_CLAMP_BASE',
      attrs: {},
    }, longBase));
    const browserFromWeb = sink.write(sanitizeBrowserIngestRecord({
      signal: 'log',
      ts: '2026-12-13T12:00:00.000Z',
      level: 'info',
      event: 'UI_CLAMP_WEB',
      attrs: {},
    }, longWeb));

    const all = sink.query();
    expect(all).toHaveLength(5);
    for (const record of all) {
      expect(record.service.length).toBeLessThanOrEqual(120);
      expect(Value.Check(TelemetryRecordSchema, record)).toBe(true);
    }
    expect(all[0]!.service).toBe('a'.repeat(120));
    expect(all[1]!.service).toBe('a'.repeat(120));
    expect(all[2]!.service).toBe('a'.repeat(120));
    expect(browserFromBase.service).toBe(`${'a'.repeat(116)}-web`);
    expect(browserFromWeb.service).toBe(`${'b'.repeat(116)}-web`);
  });

  it('rejects secret-shaped raw.type in sanitizeSafeErrorInfo and browser ingest', () => {
    for (const token of ['ghp_abcdefghij1234', 'github_pat_abcdefghij1234']) {
      const sanitized = sanitizeSafeErrorInfo({ type: token, code: 'RATE_LIMITED' });
      expect(sanitized).toEqual({ type: 'Error', code: 'RATE_LIMITED' });
      expect(JSON.stringify(sanitized)).not.toContain(token);

      const logRecord = sanitizeBrowserIngestRecord({
        signal: 'log',
        ts: '2026-12-13T12:00:00.000Z',
        level: 'error',
        event: 'UI_RENDER_FAILED',
        attrs: {},
        error: { type: token, code: 'UI_RENDER_FAILED' },
      });
      expect(logRecord.signal).toBe('log');
      if (logRecord.signal === 'log') {
        expect(logRecord.error).toEqual({ type: 'Error', code: 'UI_RENDER_FAILED' });
      }
      expect(JSON.stringify(logRecord)).not.toContain(token);
    }
  });

  it('aggregates cumulative browser counters, up_down_counters, gauges, and histograms with stable startTime and bounded series', () => {
    const aggregator = createBrowserMetricAggregator(3);
    const exportedMetrics: ResourceMetrics[] = [];
    const metricExporter: PushMetricExporter = {
      export: (rm, cb) => {
        exportedMetrics.push(rm);
        cb({ code: 0 });
      },
      forceFlush: async () => undefined,
      shutdown: async () => undefined,
    };
    const cfg = {
      serviceName: 'software-factory',
      serviceVersion: '0.1.0',
      deploymentEnvironment: 'test',
    };

    // Counter increments across 3 batches: 1 -> 3 -> 4 with stable startTime
    forwardBrowserRecordsToOtlp([
      {
        signal: 'metric',
        timeUnixNano: '1700000010000000000',
        name: 'ui.navigation.count',
        kind: 'counter',
        unit: '1',
        attrs: { 'ui.route.to': '/runs', 'ui.nav.trigger': 'click' },
        value: 1,
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000010000000000',
        name: 'ui.http.request.duration',
        kind: 'histogram',
        unit: 'ms',
        attrs: { 'ui.route': '/runs' },
        count: 1,
        sum: 40,
        min: 40,
        max: 40,
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000010000000000',
        name: 'ui.sse.active',
        kind: 'up_down_counter',
        attrs: { 'ui.sse.state': 'live' },
        value: 2,
      },
    ], cfg, { metric: metricExporter }, aggregator);

    forwardBrowserRecordsToOtlp([
      {
        signal: 'metric',
        timeUnixNano: '1700000020000000000',
        name: 'ui.navigation.count',
        kind: 'counter',
        unit: '1',
        // Reversed key order should hit the exact same series!
        attrs: { 'ui.nav.trigger': 'click', 'ui.route.to': '/runs' },
        value: 2,
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000020000000000',
        name: 'ui.http.request.duration',
        kind: 'histogram',
        unit: 'ms',
        attrs: { 'ui.route': '/runs' },
        count: 2,
        sum: 35,
        min: 10,
        max: 25,
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000020000000000',
        name: 'ui.sse.active',
        kind: 'up_down_counter',
        attrs: { 'ui.sse.state': 'live' },
        value: -1,
      },
    ], cfg, { metric: metricExporter }, aggregator);

    forwardBrowserRecordsToOtlp([
      {
        signal: 'metric',
        timeUnixNano: '1700000030000000000',
        name: 'ui.navigation.count',
        kind: 'counter',
        unit: '1',
        attrs: { 'ui.route.to': '/runs', 'ui.nav.trigger': 'click' },
        value: 1,
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000030000000000',
        name: 'ui.http.request.duration',
        kind: 'histogram',
        unit: 'ms',
        attrs: { 'ui.route': '/runs' },
        count: 1,
        sum: 100,
        min: 100,
        max: 100,
      },
    ], cfg, { metric: metricExporter }, aggregator);

    expect(exportedMetrics).toHaveLength(3);
    const counters = exportedMetrics.map((rm) =>
      rm.scopeMetrics[0]!.metrics.find((m) => m.descriptor.name === 'ui.navigation.count')!,
    );
    expect(counters.map((m) => m.dataPoints[0]!.value)).toEqual([1, 3, 4]);
    expect(counters[0]!.dataPoints[0]!.startTime).toEqual([1_700_000_010, 0]);
    expect(counters[1]!.dataPoints[0]!.startTime).toEqual([1_700_000_010, 0]);
    expect(counters[2]!.dataPoints[0]!.startTime).toEqual([1_700_000_010, 0]);
    expect(counters[2]!.dataPoints[0]!.endTime).toEqual([1_700_000_030, 0]);

    const upDown = exportedMetrics[1]!.scopeMetrics[0]!.metrics.find((m) => m.descriptor.name === 'ui.sse.active')!;
    expect(upDown.dataPoints[0]!.value).toBe(1);
    expect(upDown.dataPoints[0]!.startTime).toEqual([1_700_000_010, 0]);
    expect(upDown.dataPoints[0]!.endTime).toEqual([1_700_000_020, 0]);

    const finalHist = exportedMetrics[2]!.scopeMetrics[0]!.metrics.find(
      (m) => m.descriptor.name === 'ui.http.request.duration',
    )!;
    expect(finalHist.dataPointType).toBe(DataPointType.HISTOGRAM);
    expect(finalHist.dataPoints[0]!.startTime).toEqual([1_700_000_010, 0]);
    expect(finalHist.dataPoints[0]!.endTime).toEqual([1_700_000_030, 0]);
    expect(finalHist.dataPoints[0]!.value).toEqual({
      buckets: {
        boundaries: [5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000],
        counts: [0, 0, 2, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      },
      count: 4,
      sum: 175,
      min: 10,
      max: 100,
    });

    // Adding a 4th distinct series enforces maxSeries = 3 (evicts oldest) and updates gauge latest value
    forwardBrowserRecordsToOtlp([
      {
        signal: 'metric',
        timeUnixNano: '1700000040000000000',
        name: 'ui.sse.reconnects',
        kind: 'gauge',
        attrs: { 'ui.sse.state': 'reconnecting' },
        value: 2,
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000050000000000',
        name: 'ui.sse.reconnects',
        kind: 'gauge',
        attrs: { 'ui.sse.state': 'reconnecting' },
        value: 5,
      },
    ], cfg, { metric: metricExporter }, aggregator);

    expect(aggregator.size()).toBe(3);
    const gauge = exportedMetrics[3]!.scopeMetrics[0]!.metrics[0]!;
    expect(gauge.dataPointType).toBe(DataPointType.GAUGE);
    expect(gauge.dataPoints[0]!.value).toBe(5);
    expect(gauge.dataPoints[0]!.startTime).toEqual([1_700_000_040, 0]);
    expect(gauge.dataPoints[0]!.endTime).toEqual([1_700_000_050, 0]);
  });

  it('accumulates finite latency bucket boundaries for ms/default and s-unit browser histograms', () => {
    const aggregator = createBrowserMetricAggregator();

    const msBatch1 = aggregator.ingest([
      {
        signal: 'metric',
        timeUnixNano: '1700000010000000000',
        name: 'ui.sse.console.duration',
        kind: 'histogram',
        unit: 'ms',
        attrs: { outcome: 'done' },
        count: 1,
        value: 5,
        sum: 5,
        min: 5,
        max: 5,
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000011000000000',
        name: 'ui.sse.console.duration',
        kind: 'histogram',
        unit: 'ms',
        attrs: { outcome: 'done' },
        count: 1,
        sum: 25000,
        min: 25000,
        max: 25000,
      },
    ]);

    const msBatch2 = aggregator.ingest([
      {
        signal: 'metric',
        timeUnixNano: '1700000012000000000',
        name: 'ui.sse.console.duration',
        kind: 'histogram',
        unit: 'ms',
        attrs: { outcome: 'done' },
        count: 3,
        sum: 180, // avg 60 -> bucket <= 75 (index 4)
        min: 50,
        max: 70,
      },
    ]);

    expect(msBatch1).toHaveLength(1);
    expect(msBatch2).toHaveLength(1);
    const msMetric = msBatch2[0]!;
    expect(msMetric.dataPointType).toBe(DataPointType.HISTOGRAM);
    expect(msMetric.dataPoints[0]!.attributes).toEqual({ outcome: 'done' });
    expect(msMetric.dataPoints[0]!.value).toEqual({
      buckets: {
        boundaries: [5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000],
        counts: [1, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      },
      count: 5,
      sum: 25185,
      min: 5,
      max: 25000,
    });

    const secBatch = aggregator.ingest([
      {
        signal: 'metric',
        timeUnixNano: '1700000020000000000',
        name: 'ui.action.duration',
        kind: 'histogram',
        unit: 's',
        attrs: { outcome: 'aborted' },
        count: 1,
        value: 0.004, // <= 0.005 (index 0)
        sum: 0.004,
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000021000000000',
        name: 'ui.action.duration',
        kind: 'histogram',
        unit: 's',
        attrs: { outcome: 'aborted' },
        count: 2,
        sum: 1.5, // avg 0.75 -> <= 0.75 (index 8)
      },
      {
        signal: 'metric',
        timeUnixNano: '1700000022000000000',
        name: 'ui.action.duration',
        kind: 'histogram',
        unit: 's',
        attrs: { outcome: 'aborted' },
        count: 1,
        value: 12.5, // overflow > 10 (index 14)
        sum: 12.5,
      },
    ]);

    expect(secBatch).toHaveLength(1);
    const secMetric = secBatch[0]!;
    expect(secMetric.dataPointType).toBe(DataPointType.HISTOGRAM);
    expect(secMetric.dataPoints[0]!.attributes).toEqual({ outcome: 'aborted' });
    expect(secMetric.dataPoints[0]!.value).toEqual({
      buckets: {
        boundaries: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10],
        counts: [1, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 1],
      },
      count: 4,
      sum: 14.004,
    });
  });
});
