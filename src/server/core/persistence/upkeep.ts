import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import SQLite from 'better-sqlite3';
import { recordSafeFailure } from '../telemetry/errors.js';
import { runWithTelemetrySuppressed } from '../telemetry/fastify.js';
import {
  OPTIMIZE_INTERVAL_MS, RELEASED_BYTES_PER_PASS, REWRITE_LIMIT_BYTES, UPKEEP_BUSY_TIMEOUT_MS,
} from './constants.js';

const INCREMENTAL_VACUUM = 2;

function reportFailure(reason: string): void {
  recordSafeFailure('DATABASE_UPKEEP_FAILED', 'warn', { 'reason.code': reason });
}

/**
 * Runs one upkeep step. A failure is reported and left for the next attempt: it never stops the server. The database's
 * own telemetry is off meanwhile, because it would log the same failure as an error.
 */
function attempt(db: SQLite.Database, step: () => void): void {
  try {
    runWithTelemetrySuppressed(() => {
      const timeout = db.pragma('busy_timeout', { simple: true }) as number;
      db.pragma(`busy_timeout = ${UPKEEP_BUSY_TIMEOUT_MS}`);
      try {
        step();
      } finally {
        db.pragma(`busy_timeout = ${timeout}`);
      }
    });
  } catch (error) {
    reportFailure(error instanceof SQLite.SqliteError ? error.code : 'UNKNOWN');
  }
}

/** Refreshes the statistics that the query planner uses, where they are out of date. */
function optimize(db: SQLite.Database): void {
  attempt(db, () => { db.pragma('optimize'); });
}

/** Returns a bounded part of the file's free space to the disk. */
export function releaseFreeSpace(db: SQLite.Database): void {
  attempt(db, () => {
    const pages = Math.floor(RELEASED_BYTES_PER_PASS / (db.pragma('page_size', { simple: true }) as number));
    db.pragma(`incremental_vacuum(${pages})`);
  });
}

function storedBytes(db: SQLite.Database): number {
  const read = (name: string) => db.pragma(name, { simple: true }) as number;
  return (read('page_count') - read('freelist_count')) * read('page_size');
}

/**
 * Prepares the database before the server is ready, then looks after its statistics until the returned function is
 * called. A file from before incremental vacuum is rewritten once, which also removes its free space,
 * unless it holds more than {@link REWRITE_LIMIT_BYTES}.
 */
export function startDatabaseUpkeep(db: SQLite.Database): () => void {
  attempt(db, () => {
    if (db.pragma('auto_vacuum', { simple: true }) === INCREMENTAL_VACUUM) return;
    if (storedBytes(db) > REWRITE_LIMIT_BYTES) {
      reportFailure('FILE_TOO_LARGE');
      return;
    }
    db.pragma('auto_vacuum = INCREMENTAL');
    db.exec('VACUUM');
  });
  // 0x10002: also analyze tables that were never analyzed, with a limit on the rows it reads.
  attempt(db, () => { db.pragma('optimize = 0x10002'); });
  // The timer must not join the trace of the startup that creates it.
  const timer = context.with(ROOT_CONTEXT, () => setInterval(() => { optimize(db); }, OPTIMIZE_INTERVAL_MS).unref());
  return () => {
    clearInterval(timer);
    optimize(db);
  };
}