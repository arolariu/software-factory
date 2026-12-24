import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

const settingsOf = (db: ReturnType<typeof openDatabase>) => Object.fromEntries([
  'journal_mode', 'foreign_keys', 'synchronous', 'auto_vacuum', 'trusted_schema', 'temp_store', 'journal_size_limit',
].map((name) => [name, db.pragma(name, { simple: true })]));

it('opens the application database so that a saved change survives a power cut', () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-settings-'));
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const db = openDatabase(join(directory, 'factory.sqlite'));
      try {
        expect(settingsOf(db)).toEqual({
          journal_mode: 'wal', foreign_keys: 1, synchronous: 2, auto_vacuum: 2, trusted_schema: 0, temp_store: 2, journal_size_limit: 67_108_864,
        });
        db.exec('CREATE TABLE IF NOT EXISTS data (value TEXT)');
      } finally { db.close(); }
    }
  } finally { rmSync(directory, { recursive: true }); }
});

it('does not write to an existing database by opening it', () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-settings-'));
  const path = join(directory, 'factory.sqlite');
  try {
    const created = openDatabase(path);
    created.exec('CREATE TABLE data (value TEXT)');
    created.close();
    const before = readFileSync(path);
    openDatabase(path).close();
    expect(readFileSync(path).equals(before)).toBe(true);
  } finally { rmSync(directory, { recursive: true }); }
});

it('leaves the settings of the credential vault alone', () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-settings-'));
  try {
    const vault = openDatabase(join(directory, 'credentials.sqlite'));
    try {
      expect(settingsOf(vault)).toMatchObject({ journal_mode: 'wal', foreign_keys: 1, auto_vacuum: 0, trusted_schema: 1, temp_store: 0 });
    } finally { vault.close(); }
  } finally { rmSync(directory, { recursive: true }); }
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

it('clones an isolated migrated in-memory database with foreign_keys enabled and optional OTel instrumentation', async () => {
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
