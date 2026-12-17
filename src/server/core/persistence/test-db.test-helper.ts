import { writeFileSync } from 'node:fs';
import SQLite from 'better-sqlite3';
import { instrumentDatabase, type DbInstance } from '../telemetry/sqlite.js';
import { migrate } from './migrations.js';
import { openDatabase } from './open.js';

let migratedSnapshot: Buffer | null = null;

function getMigratedSnapshot(): Buffer {
  if (migratedSnapshot === null) {
    const seed = new SQLite(':memory:');
    try {
      seed.pragma('foreign_keys = ON');
      migrate(seed);
      migratedSnapshot = seed.serialize();
    } finally {
      seed.close();
    }
  }
  return migratedSnapshot;
}

/**
 * Opens an isolated in-memory SQLite database pre-populated with the latest migrated schema (`v45`)
 * via `better-sqlite3`'s native `db.serialize()` buffer snapshot, with `foreign_keys = ON`.
 */
export function openMigratedTestDb(options?: {
  readonly instrument?: DbInstance | undefined;
  readonly verbose?: ((message?: unknown, ...additionalArgs: unknown[]) => void) | undefined;
}): SQLite.Database {
  const db = new SQLite(
    getMigratedSnapshot(),
    options?.verbose !== undefined ? { verbose: options.verbose } : undefined,
  );
  db.pragma('foreign_keys = ON');
  return options?.instrument !== undefined ? instrumentDatabase(db, options.instrument) : db;
}

/**
 * Materializes the pre-migrated `v45` snapshot at `path` in a single file write and opens it via
 * {@link openDatabase} (WAL mode, `foreign_keys = ON`, and SQLite telemetry instrumentation).
 */
export function openMigratedFileTestDb(path: string, instance?: DbInstance): SQLite.Database {
  writeFileSync(path, getMigratedSnapshot());
  return openDatabase(path, instance);
}
