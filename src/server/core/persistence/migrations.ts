import { readFileSync } from 'node:fs';
import SQLite from 'better-sqlite3';
import { INVALID_SCHEMA_MESSAGE } from './constants.js';
import { createSchema, describeSchema, expectedSchema } from './schema.js';

/** One step from the version before it to `version`, applied by {@link migrate}. */
interface Migration {
  readonly version: number;
  readonly sql: string;
}

/** The oldest schema version that can be upgraded. Older databases need a build of commit a87f8565f first. */
export const OLDEST_UPGRADABLE_VERSION = 56;

const readMigration = (file: string) => readFileSync(new URL(`./migrations/${file}`, import.meta.url), 'utf8');

/**
 * Steps that bring an existing database to the current schema. A new database never runs them: it is created
 * from the files in `schema/`. A test checks that both ways lead to the same result.
 */
export const migrations: readonly Migration[] = [
  { version: 57, sql: readMigration('20261224120000-core-one-schema.sql') },
  { version: 58, sql: readMigration('20261224210000-runs-lists-and-rules.sql') },
  { version: 59, sql: readMigration('20261225000000-core-remaining-lists.sql') },
  { version: 60, sql: readMigration('20261225210000-issues-pending.sql') },
  { version: 61, sql: readMigration('20261225230000-pull-requests.sql') },
  { version: 62, sql: readMigration('20261226131200-repository-information-operations.sql') },
  { version: 63, sql: readMigration('20261228180000-repository-information-scope.sql') },
  { version: 64, sql: readMigration('20261231055300-repository-information-configuration.sql') },
  { version: 65, sql: readMigration('20261231083500-repository-information-scope-format.sql') },
];

/** Current SQLite `user_version` schema revision. */
export const SCHEMA_VERSION = OLDEST_UPGRADABLE_VERSION + migrations.length;

/** A newer version has used the database. */
export class DatabaseTooNewError extends Error {}

/** The database is older than {@link OLDEST_UPGRADABLE_VERSION}. */
export class UpgradeTooOldError extends Error {
  readonly version: number;

  constructor(version: number) {
    super(`The database schema v${version} is too old to upgrade.`);
    this.version = version;
  }
}

/** The stored data breaks a rule of a newer schema. The whole upgrade was rolled back. */
export class UpgradeBlockedError extends Error {
  readonly version: number;
  /** The table that SQLite named, if it named one. */
  readonly table: string | null;

  constructor(version: number, cause: Error) {
    const table = /(?: column |constraint failed: )(?:new_)?(\w+)\.\w+/.exec(cause.message)?.[1] ?? null;
    super(`The upgrade to schema v${version} is blocked by data in ${table ?? 'the database'}.`);
    this.version = version;
    this.table = table;
  }
}

const versionOf = (db: SQLite.Database) => db.pragma('user_version', { simple: true }) as number;

/** Returns `true` when `db` is open at {@link SCHEMA_VERSION} and contains every object of the current schema. */
export function hasCurrentSchema(db: SQLite.Database): boolean {
  if (!db.open || versionOf(db) !== SCHEMA_VERSION) return false;
  const names = new Set(db.prepare("SELECT type || ' ' || name FROM sqlite_schema").pluck().all());
  return [...expectedSchema().keys()].every((name) => names.has(name));
}

/** Throws for a database that this build can neither open nor upgrade. Changes nothing. */
export function assertUpgradable(db: SQLite.Database, current = SCHEMA_VERSION): void {
  const version = versionOf(db);
  if (version > current) throw new DatabaseTooNewError('The database requires a newer image.');
  if (version === 0 && describeSchema(db).size > 0) throw new Error(INVALID_SCHEMA_MESSAGE);
  if (version > 0 && version < OLDEST_UPGRADABLE_VERSION) throw new UpgradeTooOldError(version);
}

/**
 * Creates the current schema in an empty database, or applies all pending steps to an existing one in a single
 * transaction. So a failed upgrade changes nothing, and the previous version can still open the database. Each step must
 * leave every foreign key intact.
 */
export function migrate(db: SQLite.Database, steps: readonly Migration[] = migrations): void {
  if (steps.some(({ version }, index) => version !== OLDEST_UPGRADABLE_VERSION + 1 + index)) {
    throw new Error('Migration versions must be contiguous.');
  }
  assertUpgradable(db, OLDEST_UPGRADABLE_VERSION + steps.length);
  if (versionOf(db) === 0) {
    db.transaction(() => {
      createSchema(db);
      db.pragma(`user_version = ${SCHEMA_VERSION}`);
    }).immediate();
    return;
  }

  const apply = ({ version, sql }: Migration): void => {
    try {
      db.exec(sql);
    } catch (error) {
      if (error instanceof SQLite.SqliteError && error.code.startsWith('SQLITE_CONSTRAINT')) {
        throw new UpgradeBlockedError(version, error);
      }
      throw error;
    }
    const fkErrors = db.pragma('foreign_key_check') as unknown[];
    if (fkErrors.length > 0) throw new Error('Migration violated foreign key constraints.');
    db.pragma(`user_version = ${version}`);
  };
  const pending = steps.slice(versionOf(db) - OLDEST_UPGRADABLE_VERSION);
  if (pending.length === 0) return;
  const fkEnabled = db.pragma('foreign_keys', { simple: true }) === 1;
  if (fkEnabled) db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => { pending.forEach(apply); }).immediate();
  } finally {
    if (fkEnabled) db.pragma('foreign_keys = ON');
  }
}