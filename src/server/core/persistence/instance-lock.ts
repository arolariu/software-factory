import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import { INSTANCE_LOCK_BUSY_CODE_PATTERN, INSTANCE_LOCK_FILENAME } from './constants.js';

/** Error thrown when another Software Factory process already holds the exclusive data-directory lock. */
export class InstanceLockError extends Error {}

/**
 * Acquires an exclusive SQLite transaction lock inside `dataDir` and returns an idempotent release callback,
 * throwing {@link InstanceLockError} immediately if the directory is already locked.
 */
export function lockDataDirectory(dataDir: string): () => void {
  let lock: SQLite.Database | undefined;
  try {
    const opened = new SQLite(join(dataDir, INSTANCE_LOCK_FILENAME), { timeout: 0 });
    lock = opened;
    opened.exec('BEGIN EXCLUSIVE');
    return () => opened.close();
  } catch (error) {
    lock?.close();
    if (error instanceof SQLite.SqliteError && INSTANCE_LOCK_BUSY_CODE_PATTERN.test(error.code)) {
      throw new InstanceLockError('The Factory data directory is already in use.');
    }
    throw error;
  }
}
