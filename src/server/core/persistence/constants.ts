/** SQLite filename used as an exclusive process lock inside `dataDir`. */
export const INSTANCE_LOCK_FILENAME = '.factory-instance.sqlite';

/** SQLite error codes indicating that another process holds the exclusive data-directory lock. */
export const INSTANCE_LOCK_BUSY_CODE_PATTERN = /^(SQLITE_BUSY|SQLITE_LOCKED)/;

/** Filename suffix identifying the credential vault SQLite database (`credentials.sqlite`). */
export const VAULT_DB_FILENAME = 'credentials.sqlite';

/** The database has tables but isn't a complete database of the version it claims. */
export const INVALID_SCHEMA_MESSAGE = 'The database is missing required schema objects.';
