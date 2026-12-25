/** The largest update file the server reads. The real one is a few kilobytes. */
export const MAX_MANIFEST_BYTES = 262_144;

/** How long one request for the update file may take. */
export const CHECK_TIMEOUT_MS = 10_000;

/** The server asks GitHub at most this often, however often it is asked. */
export const MIN_CHECK_GAP_MS = 60_000;

/** The first check waits this long after the server starts, so startup never depends on GitHub. */
export const FIRST_CHECK_DELAY_MS = 30_000;

/** After the first check, the server asks again about once a day. */
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** What a web checkout runs to update, without the version. */
export const UPDATE_COMMAND_PREFIX = 'bash scripts/update.sh v';

/** `GET` answers what is known. */
export const UPDATES_ROUTE_PATH = '/api/updates';

/** `POST` asks GitHub now, within the limit of one request a minute. */
export const UPDATES_CHECK_ROUTE_PATH = '/api/updates/check';
