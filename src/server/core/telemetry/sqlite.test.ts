import { context, logs, metrics, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import SQLite from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../http/problems.js';
import { openDatabase } from '../persistence/open.js';
import { startBackendTelemetry } from './sdk.js';
import { instrumentDatabase, parseSqlSummary } from './sqlite.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('parseSqlSummary', () => {
  it('extracts verb and validated table across SQL statements, comments, CTEs, and conflict clauses', () => {
    expect(parseSqlSummary('SELECT id FROM runs WHERE id = ?')).toEqual({ operation: 'select', table: 'runs' });
    expect(parseSqlSummary('  -- leading comment\n  /* block */ SELECT * FROM main."repo_connections" WHERE x = 1')).toEqual({
      operation: 'select',
      table: 'repo_connections',
    });
    expect(parseSqlSummary('INSERT INTO sessions (id, value) VALUES (?, ?)')).toEqual({
      operation: 'insert',
      table: 'sessions',
    });
    expect(parseSqlSummary('INSERT OR REPLACE INTO credentials (id) VALUES (?)')).toEqual({
      operation: 'insert',
      table: 'credentials',
    });
    expect(parseSqlSummary('REPLACE INTO settings (key, value) VALUES (?, ?)')).toEqual({
      operation: 'insert',
      table: 'settings',
    });
    expect(parseSqlSummary('UPDATE OR IGNORE runs SET state = ? WHERE id = ?')).toEqual({
      operation: 'update',
      table: 'runs',
    });
    expect(parseSqlSummary('DELETE FROM effects WHERE id = ?')).toEqual({
      operation: 'delete',
      table: 'effects',
    });
    expect(parseSqlSummary('PRAGMA foreign_keys = ON')).toEqual({
      operation: 'pragma',
      table: 'foreign_keys',
    });
    expect(parseSqlSummary('CREATE TABLE IF NOT EXISTS run_events (id INTEGER PRIMARY KEY)')).toEqual({
      operation: 'other',
      table: 'run_events',
    });
    expect(parseSqlSummary('CREATE UNIQUE INDEX IF NOT EXISTS idx_runs ON runs (id)')).toEqual({
      operation: 'other',
      table: 'runs',
    });
    expect(parseSqlSummary('CREATE VIEW v AS SELECT 1')).toEqual({
      operation: 'other',
      table: 'unknown',
    });
    expect(parseSqlSummary('DROP TABLE IF EXISTS old_table')).toEqual({
      operation: 'other',
      table: 'old_table',
    });
    expect(parseSqlSummary('DROP INDEX IF EXISTS idx_old')).toEqual({
      operation: 'other',
      table: 'unknown',
    });
    expect(parseSqlSummary('ALTER TABLE runs ADD COLUMN notes TEXT')).toEqual({
      operation: 'other',
      table: 'runs',
    });
    expect(parseSqlSummary('ALTER VIEW v')).toEqual({
      operation: 'other',
      table: 'unknown',
    });
    expect(
      parseSqlSummary(
        `WITH active AS (SELECT id FROM inner_tbl WHERE note = 'it''s DELETE FROM fake_tbl')
         SELECT a.id FROM runs a JOIN active ON active.id = a.id; SELECT * FROM ignored_second`,
      ),
    ).toEqual({ operation: 'select', table: 'runs' });
    expect(parseSqlSummary('WITH incomplete AS (SELECT 1)')).toEqual({ operation: 'other', table: 'unknown' });
    expect(parseSqlSummary('   ;  ')).toEqual({ operation: 'other', table: 'unknown' });
    expect(parseSqlSummary('SELECT * FROM (SELECT 1)')).toEqual({ operation: 'select', table: 'unknown' });
    expect(parseSqlSummary('SELECT * FROM main.')).toEqual({ operation: 'select', table: 'unknown' });
    expect(parseSqlSummary('SELECT * FROM ghp_secret1234567890')).toEqual({ operation: 'select', table: 'unknown' });
    expect(
      parseSqlSummary(`WITH targets AS (SELECT 1) DELETE FROM audit_logs WHERE id IN (SELECT 1 FROM targets)`),
    ).toEqual({ operation: 'delete', table: 'audit_logs' });
    expect(parseSqlSummary('SELECT 1')).toEqual({ operation: 'select', table: 'unknown' });
    expect(parseSqlSummary(`SELECT * FROM "123invalid-table!"`)).toEqual({ operation: 'select', table: 'unknown' });
    expect(parseSqlSummary(`SELECT * FROM ${'a'.repeat(65)}`)).toEqual({ operation: 'select', table: 'unknown' });
    expect(parseSqlSummary('VACUUM')).toEqual({ operation: 'other', table: 'unknown' });
  });
});

describe('instrumentDatabase', () => {
  it('emits spans and metrics for CRUD/PRAGMA, preserves better-sqlite3 statement chaining, and never leaks bound params (Review Focus #4)', async () => {
    const spans = new InMemorySpanExporter();
    const logExporter = new InMemoryLogRecordExporter();
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 60_000 });
    const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
      logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
      metricReaders: [reader],
      instrumentations: [],
    });

    const rawDb = new SQLite(':memory:');
    const db = instrumentDatabase(rawDb, 'factory');
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, secret TEXT NOT NULL, prompt TEXT NOT NULL)');
      const secretToken = 'ghp_secret1234567890';
      const promptText = 'prompt text with sensitive instructions';

      const insertResult = db
        .prepare('INSERT INTO items (id, secret, prompt) VALUES (?, ?, ?)')
        .run(1, secretToken, promptText);
      expect(insertResult.changes).toBe(1);

      const selected = db.prepare('SELECT id, secret, prompt FROM items WHERE secret = ?').get(secretToken) as {
        id: number;
        secret: string;
        prompt: string;
      };
      expect(selected).toEqual({ id: 1, secret: secretToken, prompt: promptText });

      // Chaining behaviors: pluck, raw, expand, safeIntegers, bind, iterate
      expect(db.prepare('SELECT id FROM items').pluck().all()).toEqual([1]);
      expect(db.prepare('SELECT id, secret FROM items').raw().get()).toEqual([1, secretToken]);
      expect(db.prepare('SELECT id FROM items').expand().get()).toEqual({ items: { id: 1 } });
      expect(db.prepare('SELECT id FROM items').safeIntegers().pluck().get()).toBe(1n);
      expect(db.prepare('SELECT id FROM items WHERE id = ?').bind(1).pluck().get()).toBe(1);
      expect([...db.prepare('SELECT id FROM items').pluck().iterate()]).toEqual([1]);

      const updateResult = db
        .prepare('UPDATE items SET prompt = ? WHERE id = ?')
        .run('updated prompt text', 1);
      expect(updateResult.changes).toBe(1);

      const deleteResult = db.prepare('DELETE FROM items WHERE id = ?').run(1);
      expect(deleteResult.changes).toBe(1);

      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

      const exportedSpans = spans.getFinishedSpans();
      const spanNames = exportedSpans.map((s) => s.name);
      expect(spanNames).toContain('sqlite.insert.items');
      expect(spanNames).toContain('sqlite.select.items');
      expect(spanNames).toContain('sqlite.update.items');
      expect(spanNames).toContain('sqlite.delete.items');
      expect(spanNames).toContain('sqlite.pragma.foreign_keys');

      const insertSpan = exportedSpans.find((s) => s.name === 'sqlite.insert.items');
      expect(insertSpan?.attributes).toMatchObject({
        'db.system': 'sqlite',
        'db.instance': 'factory',
        'db.operation': 'insert',
        'db.table': 'items',
        'db.rows_changed': 1,
      });

      const collectedMetrics = await reader.collect();
      const serialized = JSON.stringify({
        spans: exportedSpans,
        metrics: collectedMetrics,
        logs: logExporter.getFinishedLogRecords(),
      });
      expect(serialized).toContain('factory.db.query.count');
      expect(serialized).toContain('factory.db.query.duration');
      // Review Focus #4: bound parameters never appear in any telemetry signal
      expect(serialized).not.toContain(secretToken);
      expect(serialized).not.toContain(promptText);
      expect(serialized).not.toContain('updated prompt text');
    } finally {
      db.close();
      await telemetry.shutdown();
    }
  });

  it('wraps db.transaction in sqlite.transaction parent span, records SQL errors safely, and rethrows unchanged', async () => {
    const spans = new InMemorySpanExporter();
    const logExporter = new InMemoryLogRecordExporter();
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 60_000 });
    const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
      logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
      metricReaders: [reader],
      instrumentations: [],
    });

    const db = instrumentDatabase(new SQLite(':memory:'), 'factory');
    try {
      db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY)');
      const insertRun = db.prepare('INSERT INTO runs (id) VALUES (?)');

      const tx = db.transaction((id: string) => {
        insertRun.run(id);
        return db.prepare('SELECT id FROM runs WHERE id = ?').get(id);
      });
      expect(tx.immediate('run-1')).toEqual({ id: 'run-1' });
      expect(tx.deferred('run-2')).toEqual({ id: 'run-2' });
      expect(tx.exclusive('run-3')).toEqual({ id: 'run-3' });

      const finishedAfterTx = spans.getFinishedSpans();
      const txSpan = finishedAfterTx.find((s) => s.name === 'sqlite.transaction');
      expect(txSpan).toBeDefined();
      expect(txSpan?.attributes).toMatchObject({
        'db.system': 'sqlite',
        'db.instance': 'factory',
        'db.operation': 'tx',
      });
      const childInsert = finishedAfterTx.find(
        (s) => s.name === 'sqlite.insert.runs' && s.parentSpanContext?.spanId === txSpan?.spanContext().spanId,
      );
      expect(childInsert).toBeDefined();

      // Duplicate primary key triggers SQLite constraint error
      expect(() => insertRun.run('run-1')).toThrow(/UNIQUE constraint failed/);

      const errorSpan = spans.getFinishedSpans().at(-1);
      expect(errorSpan?.name).toBe('sqlite.insert.runs');
      expect(errorSpan?.status.code).toBe(SpanStatusCode.ERROR);
      expect(errorSpan?.status.message).toBe('SQLITE_CONSTRAINT_PRIMARYKEY');

      const collectedMetrics = await reader.collect();
      expect(JSON.stringify(collectedMetrics)).toContain('factory.db.errors');
    } finally {
      db.close();
      await telemetry.shutdown();
    }
  });

  it('emits correlated DB_SLOW_QUERY warn logs when query duration meets slowQueryMs', async () => {
    const spans = new InMemorySpanExporter();
    const logExporter = new InMemoryLogRecordExporter();
    const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
      logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
      instrumentations: [],
    });

    const db = instrumentDatabase(new SQLite(':memory:'), 'factory', { slowQueryMs: 0 });
    try {
      db.exec('CREATE TABLE slow_items (id INTEGER PRIMARY KEY)');
      db.prepare('SELECT id FROM slow_items').all();

      const selectSpan = spans.getFinishedSpans().find((s) => s.name === 'sqlite.select.slow_items');
      expect(selectSpan).toBeDefined();
      expect(selectSpan?.attributes['db.slow']).toBe(true);

      const slowLog = logExporter
        .getFinishedLogRecords()
        .find((record) =>
          record.body === 'DB_SLOW_QUERY'
          && record.attributes['db.operation'] === 'select'
          && record.attributes['db.table'] === 'slow_items');
      expect(slowLog).toBeDefined();
      expect(slowLog?.severityText).toBe('WARN');
      expect(slowLog?.attributes).toMatchObject({
        'db.system': 'sqlite',
        'db.instance': 'factory',
        'db.operation': 'select',
        'db.table': 'slow_items',
        trace_id: selectSpan?.spanContext().traceId,
        span_id: selectSpan?.spanContext().spanId,
      });
    } finally {
      db.close();
      await telemetry.shutdown();
    }
  });

  it('tags vault instance automatically via openDatabase for credentials.sqlite and wraps backup', async () => {
    const spans = new InMemorySpanExporter();
    const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
      instrumentations: [],
    });

    const dir = makeTempDir('factory-sqlite-vault-');
    const vaultDb = openDatabase(join(dir, 'credentials.sqlite'));
    const backupPath = join(dir, 'backup.sqlite');
    try {
      vaultDb.exec('CREATE TABLE grants (id TEXT PRIMARY KEY)');
      vaultDb.prepare('INSERT INTO grants (id) VALUES (?)').run('grant-1');
      await vaultDb.backup(backupPath);

      const insertSpan = spans.getFinishedSpans().find((s) => s.name === 'sqlite.insert.grants');
      expect(insertSpan?.attributes['db.instance']).toBe('vault');

      const backupSpan = spans.getFinishedSpans().find((s) => s.name === 'sqlite.backup');
      expect(backupSpan?.attributes).toMatchObject({
        'db.system': 'sqlite',
        'db.instance': 'vault',
        'db.operation': 'backup',
      });
      expect(JSON.stringify(backupSpan)).not.toContain(backupPath);

      // Idempotent double-instrumentation and proxy method/property access
      expect(instrumentDatabase(vaultDb, 'vault')).toBe(vaultDb);
      expect(vaultDb.defaultSafeIntegers(false)).toBe(vaultDb);
      expect(vaultDb.open).toBe(true);
      const grantsStmt = vaultDb.prepare('SELECT id FROM grants');
      expect(grantsStmt.reader).toBe(true);

      // Iterate early break and error handling
      vaultDb.prepare('INSERT INTO grants (id) VALUES (?)').run('grant-2');
      for (const _row of vaultDb.prepare('SELECT id FROM grants').iterate()) {
        break;
      }
      expect(() => [...vaultDb.prepare('SELECT id FROM grants WHERE id = ?').iterate()]).toThrow();

      // Backup failure records safe error on span
      await expect(vaultDb.backup(join(dir, 'nonexistent-dir', 'nested', 'out.sqlite'))).rejects.toThrow();
      const failedBackup = spans.getFinishedSpans().filter((s) => s.name === 'sqlite.backup').at(-1);
      expect(failedBackup?.status.code).toBe(SpanStatusCode.ERROR);
    } finally {
      vaultDb.close();
      await telemetry.shutdown();
    }
  });

  it('does not count application exceptions thrown inside db.transaction as DB errors, while still recording real SqliteError failures', async () => {
    const spans = new InMemorySpanExporter();
    const logExporter = new InMemoryLogRecordExporter();
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 60_000 });
    const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
      logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
      metricReaders: [reader],
      instrumentations: [],
    });

    const db = instrumentDatabase(new SQLite(':memory:'), 'factory');
    try {
      const appError = new ApiFailure('ACCESS_DENIED');
      const appFailTx = db.transaction(() => {
        throw appError;
      });
      expect(() => appFailTx()).toThrow(appError);

      const stringFailTx = db.transaction(() => {
        throw 'AGENT_CHANGED';
      });
      expect(() => stringFailTx()).toThrow('AGENT_CHANGED');

      const txSpansAfterApp = spans.getFinishedSpans().filter((s) => s.name === 'sqlite.transaction');
      expect(txSpansAfterApp).toHaveLength(2);
      for (const txSpan of txSpansAfterApp) {
        expect(txSpan.status.code).not.toBe(SpanStatusCode.ERROR);
      }
      expect(logExporter.getFinishedLogRecords()).toHaveLength(0);

      const metricsAfterApp = await reader.collect();
      const appMetricList = metricsAfterApp.resourceMetrics.scopeMetrics.flatMap((sm) => sm.metrics);
      const dbErrorsAfterApp = appMetricList.find((m) => m.descriptor.name === 'factory.db.errors');
      expect(dbErrorsAfterApp).toBeUndefined();
      const dbDurationAfterApp = appMetricList.find((m) => m.descriptor.name === 'factory.db.query.duration');
      expect(dbDurationAfterApp).toBeDefined();
      const txDurationDp = dbDurationAfterApp?.dataPoints.find((dp) => dp.attributes['db.operation'] === 'tx');
      expect(txDurationDp).toBeDefined();
      expect((txDurationDp?.value as { count?: number })?.count).toBe(2);

      // Now throw a real SqliteError inside db.transaction
      const sqliteError = new SQLite.SqliteError('database is locked', 'SQLITE_BUSY');
      const sqliteFailTx = db.transaction(() => {
        throw sqliteError;
      });
      expect(() => sqliteFailTx()).toThrow(sqliteError);

      const failedTxSpan = spans.getFinishedSpans().filter((s) => s.name === 'sqlite.transaction').at(-1);
      expect(failedTxSpan?.status.code).toBe(SpanStatusCode.ERROR);
      expect(failedTxSpan?.status.message).toBe('SQLITE_BUSY');

      const failureLogs = logExporter.getFinishedLogRecords().filter((r) => r.body === 'OPERATION_FAILED');
      expect(failureLogs).toHaveLength(1);
      expect(failureLogs[0]?.attributes).toMatchObject({
        'db.system': 'sqlite',
        'db.instance': 'factory',
        'db.operation': 'tx',
        'error.code': 'SQLITE_BUSY',
      });

      const metricsAfterSqlite = await reader.collect();
      const sqliteMetricList = metricsAfterSqlite.resourceMetrics.scopeMetrics.flatMap((sm) => sm.metrics);
      const dbErrorsAfterSqlite = sqliteMetricList.find((m) => m.descriptor.name === 'factory.db.errors');
      expect(dbErrorsAfterSqlite).toBeDefined();
      expect(dbErrorsAfterSqlite?.dataPoints).toHaveLength(1);
      expect(dbErrorsAfterSqlite?.dataPoints[0]?.value).toBe(1);

      // Error subclass with name === 'SqliteError' is also classified as a SQLite error
      const namedSqliteErr = Object.assign(new Error('corrupt'), { name: 'SqliteError', code: 'SQLITE_CORRUPT' });
      expect(() => db.transaction(() => { throw namedSqliteErr; })()).toThrow(namedSqliteErr);
    } finally {
      db.close();
      await telemetry.shutdown();
    }
  });

  it('rebinds cached metric instruments after metrics.disable() resets and skips overhead when default disabled SDK is active', async () => {
    const disabledTelemetry = startBackendTelemetry({ OTEL_SDK_DISABLED: 'true' });
    const db = instrumentDatabase(new SQLite(':memory:'), 'factory');
    db.exec('CREATE TABLE items (id TEXT PRIMARY KEY)');
    const insertItem = db.prepare('INSERT INTO items (id) VALUES (?)');

    try {
      insertItem.run('item-0');
      await disabledTelemetry.shutdown();

      // First provider lifecycle
      const metricExporter1 = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const reader1 = new PeriodicExportingMetricReader({ exporter: metricExporter1, exportIntervalMillis: 60_000 });
      const telemetry1 = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
        metricReaders: [reader1],
        instrumentations: [],
      });
      insertItem.run('item-1');
      await telemetry1.shutdown();
      metrics.disable();
      trace.disable();

      // Second provider lifecycle on the SAME prepared statement after metrics.disable()
      const spans2 = new InMemorySpanExporter();
      const metricExporter2 = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const reader2 = new PeriodicExportingMetricReader({ exporter: metricExporter2, exportIntervalMillis: 60_000 });
      const telemetry2 = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
        spanProcessors: [new SimpleSpanProcessor({ exporter: spans2 })],
        metricReaders: [reader2],
        instrumentations: [],
      });
      try {
        insertItem.run('item-2');
        expect(spans2.getFinishedSpans().some((s) => s.name === 'sqlite.insert.items')).toBe(true);
        const collected2 = await reader2.collect();
        const metricNames2 = collected2.resourceMetrics.scopeMetrics
          .flatMap((sm) => sm.metrics)
          .map((m) => m.descriptor.name);
        expect(metricNames2).toContain('factory.db.query.count');
      } finally {
        await telemetry2.shutdown();
      }
    } finally {
      db.close();
    }
  });

  it('emits DB_SLOW_QUERY and OPERATION_FAILED logs even when traces are always_off and metrics are none', async () => {
    const logExporter = new InMemoryLogRecordExporter();
    const telemetry = startBackendTelemetry(
      { OTEL_TRACES_SAMPLER: 'always_off', OTEL_METRICS_EXPORTER: 'none' },
      {
        logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
        metricReaders: [],
        instrumentations: [],
      },
    );

    const db = instrumentDatabase(new SQLite(':memory:'), 'factory', { slowQueryMs: 0 });
    try {
      db.exec('CREATE TABLE log_only_items (id TEXT PRIMARY KEY)');
      db.prepare('INSERT INTO log_only_items (id) VALUES (?)').run('a');
      expect(() => db.prepare('INSERT INTO log_only_items (id) VALUES (?)').run('a')).toThrow(/UNIQUE/);

      const bodies = logExporter.getFinishedLogRecords().map((r) => r.body);
      expect(bodies).toContain('DB_SLOW_QUERY');
      expect(bodies).toContain('OPERATION_FAILED');
    } finally {
      db.close();
      await telemetry.shutdown();
    }
  });
});
