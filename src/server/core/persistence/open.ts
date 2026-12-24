import { accessSync, constants } from 'node:fs';
import SQLite from 'better-sqlite3';
import { instrumentDatabase, type DbInstance } from '../telemetry/sqlite.js';
import { VAULT_DB_FILENAME, WAL_SIZE_LIMIT_BYTES } from './constants.js';

type OpenOptions = Pick<SQLite.Options, 'fileMustExist'> & { inspect?: (db: SQLite.Database) => void };

/**
 * Opens a writable file-backed SQLite database with WAL journaling, foreign-key enforcement,
 * and OpenTelemetry query/span instrumentation. The application database also gets the settings
 * described in `docs/architecture/database.md`. The vault keeps its own. `inspect` can refuse the file before anything
 * is written to it.
 */
export function openDatabase(path: string, instance?: DbInstance, { inspect, ...options }: OpenOptions = {}): SQLite.Database {
  const db = new SQLite(path, options);
  const resolvedInstance: DbInstance = instance ?? (path.endsWith(VAULT_DB_FILENAME) ? 'vault' : 'factory');
  try {
    inspect?.(db);
    // A new file ignores this once it is in WAL mode. An existing file needs VACUUM, which upkeep runs, and setting
    // it here would write to a database that may have to stay as it is.
    if (resolvedInstance === 'factory' && db.pragma('page_count', { simple: true }) === 0) db.pragma('auto_vacuum = INCREMENTAL');
    if (db.pragma('journal_mode = WAL', { simple: true }) !== 'wal') {
      throw new Error('SQLite WAL mode is required.');
    }
    accessSync(path, constants.W_OK);
    db.pragma('foreign_keys = ON');
    if (resolvedInstance === 'factory') {
      // A record that an external write is about to start must survive a power cut.
      db.pragma('synchronous = FULL');
      db.pragma('trusted_schema = OFF');
      db.pragma('temp_store = MEMORY');
      db.pragma(`journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
    }
    return instrumentDatabase(db, resolvedInstance);
  } catch (error) {
    db.close();
    throw error;
  }
}
