import { readFileSync, writeFileSync } from 'node:fs';
import SQLite from 'better-sqlite3';
import { instrumentDatabase, type DbInstance } from '../telemetry/sqlite.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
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
 * Opens an isolated in-memory SQLite database pre-populated with the latest migrated schema
 * via `better-sqlite3`'s native `db.serialize()` buffer snapshot, with `foreign_keys = ON`.
 */
export function openMigratedTestDb(options?: {
  readonly instrument?: DbInstance | undefined;
  readonly verbose?: SQLite.Options['verbose'];
}): SQLite.Database {
  const db = new SQLite(
    getMigratedSnapshot(),
    options?.verbose !== undefined ? { verbose: options.verbose } : undefined,
  );
  db.pragma('foreign_keys = ON');
  return options?.instrument !== undefined ? instrumentDatabase(db, options.instrument) : db;
}

/**
 * Materializes the latest migrated snapshot at `path` in a single file write and opens it via
 * {@link openDatabase} (WAL mode, `foreign_keys = ON`, and SQLite telemetry instrumentation).
 */
export function openMigratedFileTestDb(path: string, instance?: DbInstance): SQLite.Database {
  writeFileSync(path, getMigratedSnapshot());
  return openDatabase(path, instance);
}

let v56Snapshot: Buffer | undefined;

/** Opens the frozen v56 database with rows in every table, in memory or as a new file at `path`. */
export function openV56TestDb(path?: string): SQLite.Database {
  if (path === undefined && v56Snapshot) {
    const copy = new SQLite(v56Snapshot);
    copy.pragma('foreign_keys = ON');
    return copy;
  }
  const db = path === undefined ? new SQLite(':memory:') : openDatabase(path);
  db.pragma('foreign_keys = OFF');
  db.exec(readFileSync(new URL('./fixtures/v56.sql', import.meta.url), 'utf8'));
  db.pragma('foreign_keys = ON');
  if (path === undefined) v56Snapshot = db.serialize();
  return db;
}

/** Leaves a database at `path` that startup must refuse: one from a newer version, one too old to upgrade, one with data that blocks the upgrade, or one with cleanup that can't finish. */
export function prepareUpgradeFailure(path: string, failure: 'too-new' | 'too-old' | 'upgrade' | 'cleanup') {
  const db = failure === 'upgrade' ? openV56TestDb(path) : openDatabase(path);
  try {
    if (failure === 'too-new') {
      migrate(db);
      db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    } else if (failure === 'too-old') {
      db.exec('CREATE TABLE users (id TEXT)');
      db.pragma('user_version = 29');
    } else if (failure === 'upgrade') {
      db.exec("INSERT INTO management_audit (actor, action, occurred_at) VALUES ('a', 'b', 'private value')");
    } else {
      migrate(db);
      db.exec(`
        INSERT INTO identity_retired_credentials VALUES ('pending-ref');
        CREATE TRIGGER interrupt BEFORE DELETE ON identity_retired_credentials
          BEGIN SELECT RAISE(ABORT, 'private cleanup failure'); END;
      `);
    }
  } finally { db.close(); }
}
