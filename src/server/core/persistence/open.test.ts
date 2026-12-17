import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { startBackendTelemetry } from '../telemetry/sdk.js';
import { hasCurrentSchema } from './migrations.js';
import { openDatabase } from './open.js';
import { openMigratedFileTestDb, openMigratedTestDb } from './test-db.test-helper.js';

it('rejects an ephemeral SQLite database that cannot enable file-backed WAL', () => {
  expect(() => openDatabase(':memory:')).toThrow('WAL mode is required');
});

it('creates an online backup containing committed state while the source remains open', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-backup-'));
  const source = openDatabase(join(directory, 'source.sqlite'));
  try {
    source.exec("CREATE TABLE data (value TEXT NOT NULL); INSERT INTO data VALUES ('persisted')");
    const backupPath = join(directory, 'backup.sqlite');
    await source.backup(backupPath);
    const backup = openDatabase(backupPath);
    try {
      expect(backup.prepare('SELECT value FROM data').get()).toEqual({ value: 'persisted' });
    } finally {
      backup.close();
    }
  } finally {
    source.close();
    rmSync(directory, { recursive: true });
  }
});

it('clones an isolated migrated v45 in-memory database with foreign_keys enabled and optional OTel instrumentation', async () => {
  const first = openMigratedTestDb();
  const second = openMigratedTestDb();
  try {
    expect(hasCurrentSchema(first)).toBe(true);
    expect(first.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(second.pragma('foreign_keys', { simple: true })).toBe(1);

    first.exec("CREATE TABLE scratch_only (id TEXT PRIMARY KEY); INSERT INTO scratch_only VALUES ('only-in-first')");
    const inSecond = second
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scratch_only'")
      .get();
    expect(inSecond).toBeUndefined();
  } finally {
    first.close();
    second.close();
  }

  const spans = new InMemorySpanExporter();
  const logExporter = new InMemoryLogRecordExporter();
  const metricReader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 60_000,
  });
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
    metricReaders: [metricReader],
    instrumentations: [],
  });
  const instrumented = openMigratedTestDb({ instrument: 'factory' });
  try {
    instrumented.prepare('SELECT id FROM runs LIMIT 1').all();
    expect(spans.getFinishedSpans().some((s) => s.name === 'sqlite.select.runs')).toBe(true);
  } finally {
    instrumented.close();
    await telemetry.shutdown();
    trace.disable();
    metrics.disable();
    logs.disable();
    propagation.disable();
    context.disable();
  }
  expect(logs.getLogger('software-factory.sqlite').enabled()).toBe(false);
  expect(metrics.getMeter('software-factory.sqlite').createCounter('probe').constructor.name).toBe('NoopCounterMetric');
  expect(propagation.fields()).toEqual([]);

  const dir = mkdtempSync(join(tmpdir(), 'factory-file-snapshot-'));
  const fileDb = openMigratedFileTestDb(join(dir, 'factory.sqlite'));
  try {
    expect(hasCurrentSchema(fileDb)).toBe(true);
    expect(fileDb.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(fileDb.pragma('foreign_keys', { simple: true })).toBe(1);
  } finally {
    fileDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
