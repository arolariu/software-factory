import SQLite from 'better-sqlite3';
import { recordSafeFailure } from '../telemetry/errors.js';
import { OPTIMIZE_INTERVAL_MS, RELEASED_BYTES_PER_PASS, UPKEEP_BUSY_TIMEOUT_MS } from './constants.js';

const INCREMENTAL_VACUUM = 2;

/** Runs one upkeep step. A failure is reported and left for the next attempt: it never stops the server. */
function attempt(db: SQLite.Database, step: () => void): void {
  try {
    const timeout = db.pragma('busy_timeout', { simple: true }) as number;
    db.pragma(`busy_timeout = ${UPKEEP_BUSY_TIMEOUT_MS}`);
    try {
      step();
    } finally {
      db.pragma(`busy_timeout = ${timeout}`);
    }
  } catch (error) {
    recordSafeFailure('DATABASE_UPKEEP_FAILED', 'warn', {
      'reason.code': error instanceof SQLite.SqliteError ? error.code : 'UNKNOWN',
    });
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

/**
 * Prepares the database before the server is ready, then looks after its statistics until the returned function is
 * called. A file from before incremental vacuum is rewritten once, which also removes its free space.
 */
export function startDatabaseUpkeep(db: SQLite.Database): () => void {
  attempt(db, () => {
    if (db.pragma('auto_vacuum', { simple: true }) === INCREMENTAL_VACUUM) return;
    db.pragma('auto_vacuum = INCREMENTAL');
    db.exec('VACUUM');
  });
  // 0x10002: also analyze tables that were never analyzed, with a limit on the rows it reads.
  attempt(db, () => { db.pragma('optimize = 0x10002'); });
  const timer = setInterval(() => { optimize(db); }, OPTIMIZE_INTERVAL_MS).unref();
  return () => {
    clearInterval(timer);
    optimize(db);
  };
}