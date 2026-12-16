import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  BrowserIngestRecordSchema,
  MetricBucketsSchema,
  SafeErrorInfoSchema,
  TelemetryConfigResponseSchema,
  TelemetryIngestRequestSchema,
  TelemetryQuerySchema,
  TelemetryRecentResponseSchema,
  TelemetryRecordSchema,
  TelemetrySchemas,
  TraceLinkSchema,
} from './telemetry-schemas.js';

describe('telemetry shared wire schemas', () => {
  const validTraceId = '0123456789abcdef0123456789abcdef';
  const validSpanId = '0123456789abcdef';
  const validTs = '2026-12-13T21:00:00.000Z';

  it('exposes grouped TelemetrySchemas references', () => {
    expect(TelemetrySchemas.configResponse).toBe(TelemetryConfigResponseSchema);
    expect(TelemetrySchemas.ingestRequest).toBe(TelemetryIngestRequestSchema);
    expect(TelemetrySchemas.recentResponse).toBe(TelemetryRecentResponseSchema);
    expect(TelemetrySchemas.query).toBe(TelemetryQuerySchema);
    expect(TelemetrySchemas.record).toBe(TelemetryRecordSchema);
    expect(TelemetrySchemas.browserIngestRecord).toBe(BrowserIngestRecordSchema);
  });

  it('validates SafeErrorInfoSchema and enforces frame count and code patterns', () => {
    expect(Value.Check(SafeErrorInfoSchema, {
      type: 'ApiFailure',
      code: 'RATE_LIMITED',
      frames: ['src/server/runs/engine.ts:412'],
    })).toBe(true);
    expect(Value.Check(SafeErrorInfoSchema, {
      type: 'Error',
      code: 'HTTP_502',
    })).toBe(true);
    expect(Value.Check(SafeErrorInfoSchema, {
      type: 'Error',
      code: 'has spaces',
    })).toBe(false);
    expect(Value.Check(SafeErrorInfoSchema, {
      type: 'Error',
      code: 'OK',
      frames: ['a:1', 'b:2', 'c:3', 'd:4', 'e:5', 'f:6', 'g:7'],
    })).toBe(false);
  });

  it('validates TelemetryIngestRequestSchema with 1..50 browser records and lossless timestamps', () => {
    const traceItem = {
      signal: 'trace',
      ts: validTs,
      startTimeUnixNano: '1797195600000000000',
      endTimeUnixNano: '1797195600025000000',
      traceId: validTraceId,
      spanId: validSpanId,
      parentSpanId: 'fedcba9876543210',
      name: 'ui.action.run_launch',
      kind: 'internal',
      status: 'ok',
      durationMs: 25,
      attrs: { 'ui.action': 'run_launch', count: 1, 'ui.visibility': true },
      events: [{ ts: validTs, name: 'click', attrs: { 'ui.component': 'button' } }],
    };
    const metricItem = {
      signal: 'metric',
      ts: validTs,
      name: 'ui.http.request.duration',
      kind: 'histogram',
      unit: 'ms',
      attrs: { 'http.route': '/api/runs' },
      count: 1,
      sum: 42,
      min: 42,
      max: 42,
    };
    const logItem = {
      signal: 'log',
      ts: validTs,
      traceId: validTraceId,
      spanId: validSpanId,
      level: 'error',
      event: 'UI_UNHANDLED_ERROR',
      attrs: { 'ui.route': '/runs/:id' },
      error: { type: 'TypeError', code: 'UI_ERROR', frames: ['assets/app-123.js:1:42'] },
    };

    expect(Value.Check(BrowserIngestRecordSchema, traceItem)).toBe(true);
    expect(Value.Check(BrowserIngestRecordSchema, metricItem)).toBe(true);
    expect(Value.Check(BrowserIngestRecordSchema, logItem)).toBe(true);
    expect(Value.Check(TelemetryIngestRequestSchema, { records: [traceItem, metricItem, logItem] })).toBe(true);
    expect(Value.Check(TelemetryIngestRequestSchema, { records: [] })).toBe(false);
    expect(Value.Check(TelemetryIngestRequestSchema, {
      records: Array.from({ length: 51 }, () => logItem),
    })).toBe(false);
    expect(Value.Check(BrowserIngestRecordSchema, { ...traceItem, traceId: 'short' })).toBe(false);
    expect(Value.Check(BrowserIngestRecordSchema, { ...traceItem, spanId: 'short' })).toBe(false);
    expect(Value.Check(BrowserIngestRecordSchema, { ...traceItem, extra: true })).toBe(false);
  });

  it('validates TelemetryRecordSchema, TelemetryRecentResponseSchema, TelemetryConfigResponseSchema, and TelemetryQuerySchema', () => {
    const serverTrace = {
      seq: 1,
      ts: validTs,
      signal: 'trace',
      source: 'server',
      service: 'software-factory',
      traceId: validTraceId,
      spanId: validSpanId,
      name: 'POST /api/connections/:id/runs',
      kind: 'server',
      status: 'ok',
      durationMs: 12.5,
      attrs: { 'http.route': '/api/connections/:id/runs', 'http.response.status_code': 201 },
    };
    expect(Value.Check(TelemetryRecordSchema, serverTrace)).toBe(true);
    expect(Value.Check(TelemetryRecentResponseSchema, {
      records: [serverTrace],
      lastSeq: 1,
      dropped: 0,
    })).toBe(true);

    expect(Value.Check(TelemetryConfigResponseSchema, {
      enabled: true,
      serviceName: 'software-factory-web',
      serviceVersion: '0.1.0',
      deploymentEnvironment: 'development',
      samplingRatio: 1,
      ingestPath: '/api/telemetry/ingest',
      flushIntervalMs: 2000,
    })).toBe(true);
    expect(Value.Check(TelemetryConfigResponseSchema, {
      enabled: true,
      serviceName: 'software-factory-web',
      serviceVersion: '0.1.0',
      deploymentEnvironment: 'development',
      samplingRatio: 1.5,
      ingestPath: '/api/telemetry/ingest',
      flushIntervalMs: 2000,
    })).toBe(false);

    expect(Value.Check(TelemetryQuerySchema, {
      signal: 'trace',
      source: 'browser',
      traceId: validTraceId,
      level: 'warn',
      namePrefix: 'ui.action',
      afterSeq: '0',
      limit: '500',
    })).toBe(true);
    expect(Value.Check(TelemetryQuerySchema, { limit: '1' })).toBe(true);
    expect(Value.Check(TelemetryQuerySchema, { limit: '0' })).toBe(false);
    expect(Value.Check(TelemetryQuerySchema, { limit: '501' })).toBe(false);
    expect(Value.Check(TelemetryQuerySchema, { afterSeq: '-1' })).toBe(false);
    expect(Value.Check(TelemetryQuerySchema, { namePrefix: 'a'.repeat(81) })).toBe(false);
  });

  it('validates span links on TraceTelemetryRecordSchema and BrowserIngestTraceRecordSchema', () => {
    const validLink = { traceId: validTraceId, spanId: validSpanId };
    expect(Value.Check(TraceLinkSchema, validLink)).toBe(true);
    expect(Value.Check(TraceLinkSchema, { traceId: 'short', spanId: validSpanId })).toBe(false);
    expect(Value.Check(TraceLinkSchema, { traceId: validTraceId, spanId: 'short' })).toBe(false);
    expect(Value.Check(TraceLinkSchema, { ...validLink, extra: true })).toBe(false);

    const traceWithLinks = {
      seq: 1,
      ts: validTs,
      signal: 'trace',
      source: 'server',
      service: 'software-factory',
      traceId: validTraceId,
      spanId: validSpanId,
      name: 'job.execute',
      kind: 'internal',
      status: 'ok',
      durationMs: 10,
      attrs: {},
      links: [validLink],
    };
    expect(Value.Check(TelemetryRecordSchema, traceWithLinks)).toBe(true);
    expect(Value.Check(TelemetryRecordSchema, {
      ...traceWithLinks,
      links: Array.from({ length: 33 }, () => validLink),
    })).toBe(false);

    const browserTraceWithLinks = {
      signal: 'trace',
      ts: validTs,
      startTimeUnixNano: '1797195600000000000',
      endTimeUnixNano: '1797195600010000000',
      traceId: validTraceId,
      spanId: validSpanId,
      name: 'ui.action.launch',
      kind: 'internal',
      status: 'ok',
      durationMs: 10,
      attrs: {},
      links: [validLink],
    };
    expect(Value.Check(BrowserIngestRecordSchema, browserTraceWithLinks)).toBe(true);
  });

  it('validates temporality, startTs, and histogram buckets on MetricTelemetryRecordSchema', () => {
    const validBuckets = {
      boundaries: [0.005, 0.01, 0.025, 0.05],
      counts: [0, 1, 2, 0, 1],
    };
    expect(Value.Check(MetricBucketsSchema, validBuckets)).toBe(true);
    expect(Value.Check(MetricBucketsSchema, {
      boundaries: Array.from({ length: 65 }, (_, i) => i),
      counts: Array.from({ length: 65 }, () => 0),
    })).toBe(false);
    expect(Value.Check(MetricBucketsSchema, {
      boundaries: [1],
      counts: Array.from({ length: 66 }, () => 0),
    })).toBe(false);
    expect(Value.Check(MetricBucketsSchema, {
      boundaries: [1],
      counts: [-1, 0],
    })).toBe(false);

    const metricRecord = {
      seq: 2,
      ts: validTs,
      startTs: '2026-12-13T20:59:50.000Z',
      temporality: 'delta',
      signal: 'metric',
      source: 'server',
      service: 'software-factory',
      name: 'http.server.request.duration',
      kind: 'histogram',
      unit: 's',
      attrs: { 'http.route': '/api/runs' },
      count: 4,
      sum: 0.25,
      min: 0.01,
      max: 0.1,
      buckets: validBuckets,
    };
    expect(Value.Check(TelemetryRecordSchema, metricRecord)).toBe(true);
    expect(Value.Check(TelemetryRecordSchema, { ...metricRecord, temporality: 'cumulative' })).toBe(true);
    expect(Value.Check(TelemetryRecordSchema, { ...metricRecord, temporality: 'invalid' })).toBe(false);
    expect(Value.Check(TelemetryRecordSchema, { ...metricRecord, startTs: 'not-a-date' })).toBe(false);

    expect(Value.Check(BrowserIngestRecordSchema, {
      signal: 'metric',
      ts: validTs,
      name: 'ui.http.request.duration',
      kind: 'histogram',
      unit: 'ms',
      attrs: {},
      count: 1,
      sum: 12,
      buckets: { boundaries: [5, 10, 25], counts: [0, 0, 1, 0] },
    })).toBe(true);
  });
});
