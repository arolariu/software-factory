import { readFileSync, writeFileSync } from 'node:fs';
import SQLite from 'better-sqlite3';
import { instrumentDatabase, type DbInstance } from '../telemetry/sqlite.js';
import { migrate, migrations } from './migrations.js';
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

/** Opens the frozen v56 database with rows in every table, in memory or as a new file at `path`. */
export function openV56TestDb(path?: string): SQLite.Database {
  const db = path === undefined ? new SQLite(':memory:') : openDatabase(path);
  db.pragma('foreign_keys = OFF');
  db.exec(readFileSync(new URL('./fixtures/v56.sql', import.meta.url), 'utf8'));
  db.pragma('foreign_keys = ON');
  return db;
}

/** Opens an in-memory database at an earlier schema version, for tests that upgrade data in place. */
export function openTestDbAtVersion(version: number): SQLite.Database {
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, migrations.slice(0, version));
  return db;
}

export function prepareUpgradeFailure(path: string, failure: 'upgrade' | 'cleanup') {
  const db = openDatabase(path);
  try {
    if (failure === 'upgrade') {
      migrate(db, migrations.slice(0, 53));
      db.exec(`
        INSERT INTO users VALUES ('u');
        INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i','u','github','github.com','42');
        INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
          VALUES ('r','github','github.com','1','2','https://github.com/org/repo');
        INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c','r','u','i',1);
        INSERT INTO job_pending_completions VALUES ('c','u','daily','manual','{"runtime":"retired"}',0,1,1);
      `);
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
