import { accessSync, constants } from 'node:fs';
import SQLite from 'better-sqlite3';
import { instrumentDatabase, type DbInstance } from '../telemetry/sqlite.js';
import { VAULT_DB_FILENAME } from './constants.js';

/**
 * Opens a writable file-backed SQLite database with WAL journaling, foreign-key enforcement,
 * and OpenTelemetry query/span instrumentation.
 */
export function openDatabase(path: string, instance?: DbInstance, options?: Pick<SQLite.Options, 'fileMustExist'>): SQLite.Database {
  const db = new SQLite(path, options);
  try {
    if (db.pragma('journal_mode = WAL', { simple: true }) !== 'wal') {
      throw new Error('SQLite WAL mode is required.');
    }
    accessSync(path, constants.W_OK);
    db.pragma('foreign_keys = ON');
    const resolvedInstance: DbInstance =
      instance ?? (path.endsWith(VAULT_DB_FILENAME) ? 'vault' : 'factory');
    return instrumentDatabase(db, resolvedInstance);
  } catch (error) {
    db.close();
    throw error;
  }
}
