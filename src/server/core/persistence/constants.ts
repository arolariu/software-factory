/** SQLite filename used as an exclusive process lock inside `dataDir`. */
export const INSTANCE_LOCK_FILENAME = '.factory-instance.sqlite';

/** SQLite error codes indicating that another process holds the exclusive data-directory lock. */
export const INSTANCE_LOCK_BUSY_CODE_PATTERN = /^(SQLITE_BUSY|SQLITE_LOCKED)/;

/** Filename suffix identifying the credential vault SQLite database (`credentials.sqlite`). */
export const VAULT_DB_FILENAME = 'credentials.sqlite';

/** The database has tables but isn't a complete database of the version it claims. */
export const INVALID_SCHEMA_MESSAGE = 'The database is missing required schema objects.';

/** How often statistics that are out of date are refreshed while the server runs. */
export const OPTIMIZE_INTERVAL_MS = 6 * 60 * 60 * 1_000;

/** The most free space returned to the disk at a time, so that other work never waits long. */
export const RELEASED_BYTES_PER_PASS = 4 * 1_024 * 1_024;

/** The write-ahead log shrinks back to this size after a burst of writes. */
export const WAL_SIZE_LIMIT_BYTES = 64 * 1_024 * 1_024;

/** How long upkeep waits for another writer. It can try again later, so it must not hold up the server. */
export const UPKEEP_BUSY_TIMEOUT_MS = 250;

/**
 * The most data that startup rewrites to turn on incremental vacuum. Without an upgrade, the desktop app waits 60 seconds
 * for the server, and a rewrite that is cut off would start again each time.
 */
export const REWRITE_LIMIT_BYTES = 256 * 1_024 * 1_024;
