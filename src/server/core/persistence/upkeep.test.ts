import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import SQLite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as telemetry from '../telemetry/errors.js';
import { startBackendTelemetry } from '../telemetry/sdk.js';
import { OPTIMIZE_INTERVAL_MS, RELEASED_BYTES_PER_PASS, REWRITE_LIMIT_BYTES } from './constants.js';
import { openDatabase } from './open.js';
import { releaseFreeSpace, startDatabaseUpkeep } from './upkeep.js';

let directory: string;
let path: string;
let failures: MockInstance<typeof telemetry.recordSafeFailure>;
const opened: SQLite.Database[] = [];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'factory-upkeep-'));
  path = join(directory, 'factory.sqlite');
  failures = vi.spyOn(telemetry, 'recordSafeFailure');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) db.close();
  rmSync(directory, { recursive: true, force: true });
});

function keep(db: SQLite.Database): SQLite.Database {
  opened.push(db);
  return db;
}
const pragma = (db: SQLite.Database, name: string) => db.pragma(name, { simple: true }) as number;

/** Fills a database with 12 MB and deletes it again, so that the file is almost empty. */
function leaveFreeSpace(db: SQLite.Database): void {
  db.exec(`CREATE TABLE filler (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
    INSERT INTO filler (text) SELECT hex(zeroblob(2000)) FROM n;
    DELETE FROM filler WHERE id > 5;`);
}

/** A file from before incremental vacuum was turned on. */
function openOlderFile(): SQLite.Database {
  const db = new SQLite(path);
  leaveFreeSpace(db);
  db.close();
  return keep(openDatabase(path));
}

it('turns on incremental vacuum for an existing file, shrinks it and collects statistics', () => {
  const db = openOlderFile();
  const before = statSync(path).size;
  expect(pragma(db, 'auto_vacuum')).toBe(0);
  db.exec('CREATE INDEX filler_text ON filler(text)');

  startDatabaseUpkeep(db)();
  db.pragma('wal_checkpoint(TRUNCATE)');

  expect(pragma(db, 'auto_vacuum')).toBe(2);
  expect(statSync(path).size).toBeLessThan(before / 10);
  expect(db.prepare("SELECT count(*) FROM sqlite_stat1 WHERE tbl = 'filler'").pluck().get()).toBeGreaterThan(0);
  expect(db.prepare('SELECT count(*) FROM filler').pluck().get()).toBe(5);
  expect(failures).not.toHaveBeenCalled();
});

it('releases a bounded part of the free space in one pass', () => {
  const db = keep(openDatabase(path));
  leaveFreeSpace(db);
  const free = pragma(db, 'freelist_count');
  releaseFreeSpace(db);
  const released = free - pragma(db, 'freelist_count');
  expect(released).toBe(RELEASED_BYTES_PER_PASS / pragma(db, 'page_size'));
  for (let pass = 0; pass < 5; pass++) releaseFreeSpace(db);
  expect(pragma(db, 'freelist_count')).toBe(0);
});

it('leaves a database that another process is writing for the next attempt', () => {
  const db = openOlderFile();
  const other = keep(new SQLite(path));
  other.exec('BEGIN IMMEDIATE');
  const started = performance.now();
  startDatabaseUpkeep(db)();
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(pragma(db, 'auto_vacuum')).toBe(0);
  expect(failures).toHaveBeenCalledWith('DATABASE_UPKEEP_FAILED', 'warn', { 'reason.code': 'SQLITE_BUSY' });
  expect(pragma(db, 'busy_timeout')).toBe(5_000);

  other.exec('COMMIT');
  startDatabaseUpkeep(db)();
  expect(pragma(db, 'auto_vacuum')).toBe(2);
});

it('refreshes statistics every six hours until it stops, and once more then', () => {
  vi.useFakeTimers();
  const db = keep(openDatabase(path));
  const optimized = vi.spyOn(db, 'pragma');
  const runs = () => optimized.mock.calls.filter(([source]) => source === 'optimize').length;
  const stop = startDatabaseUpkeep(db);
  expect(OPTIMIZE_INTERVAL_MS).toBe(21_600_000);
  expect(runs()).toBe(0);
  vi.advanceTimersByTime(2 * OPTIMIZE_INTERVAL_MS);
  expect(runs()).toBe(2);
  stop();
  vi.advanceTimersByTime(OPTIMIZE_INTERVAL_MS);
  expect(runs()).toBe(3);
});

it('keeps a file that takes too long to rewrite, so that the server can start', () => {
  openOlderFile();
  const db = keep(new SQLite(path));
  const pages = REWRITE_LIMIT_BYTES / pragma(db, 'page_size') + pragma(db, 'freelist_count') + 1;
  const read = db.pragma.bind(db);
  vi.spyOn(db, 'pragma').mockImplementation((source, options) =>
    source === 'page_count' ? pages : read(source, options));
  startDatabaseUpkeep(db)();
  expect(pragma(db, 'auto_vacuum')).toBe(0);
  expect(failures).toHaveBeenCalledExactlyOnceWith('DATABASE_UPKEEP_FAILED', 'warn', { 'reason.code': 'FILE_TOO_LARGE' });
});

describe('with telemetry', () => {
  const disable = () => { for (const api of [trace, logs, metrics, propagation, context]) api.disable(); };
  let backend: ReturnType<typeof startBackendTelemetry>;
  beforeEach(() => {
    disable();
    backend = startBackendTelemetry({ NODE_ENV: 'development', OTEL_TRACES_SAMPLER: 'always_on' }, { instrumentations: [] });
  });
  afterEach(async () => {
    await backend.shutdown();
    disable();
  });

  it('logs a busy database as a warning only', () => {
    const db = openOlderFile();
    keep(new SQLite(path)).exec('BEGIN IMMEDIATE');
    startDatabaseUpkeep(db)();
    const levels = backend.sink.query({ signal: 'log' }).map((record) => record.signal === 'log' && record.level);
    expect(levels.length).toBeGreaterThan(0);
    expect(new Set(levels)).toEqual(new Set(['warn']));
  });

  it('keeps its timer out of the trace that started it', () => {
    const db = keep(openDatabase(path));
    const spans: unknown[] = [];
    const setTimer = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
      spans.push(trace.getActiveSpan());
      return setTimer(...args);
    }) as typeof setInterval);
    trace.getTracer('test').startActiveSpan('server.startup', (span) => {
      expect(trace.getActiveSpan()).toBe(span);
      startDatabaseUpkeep(db)();
      span.end();
    });
    expect(spans).toEqual([undefined]);
  });
});

it('never throws, even when the database is closed', () => {
  const db = openDatabase(path);
  db.close();
  expect(() => { releaseFreeSpace(db); startDatabaseUpkeep(db)(); }).not.toThrow();
  expect(failures).toHaveBeenCalledWith('DATABASE_UPKEEP_FAILED', 'warn', { 'reason.code': 'UNKNOWN' });
});