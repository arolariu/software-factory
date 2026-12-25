/** Fallback origin passed to session/CSRF guards when `buildApp` runs without a configured portal. */
export const UNCONFIGURED_PORTAL_ORIGIN = 'https://unconfigured.invalid';

/** Canonical REST API base URL for `github.com` repository connections. */
export const DEFAULT_GITHUB_API_ORIGIN = 'https://api.github.com';

/** HMAC-SHA256 domain-separation label deriving the repository pagination cursor signing key from the vault key. */
export const REPOSITORY_CURSORS_HMAC_DOMAIN = 'software-factory/repository-cursors/v1';

/** Filename of the encrypted SQLite credential vault inside the Factory data directory. */
export const CREDENTIAL_VAULT_FILENAME = 'credentials.sqlite';

/** Filename of the local/hosted 32-byte vault encryption key inside the Factory data directory. */
export const MANAGEMENT_VAULT_KEY_FILENAME = 'management-vault.key';

/** Subdirectory under the Factory data directory storing the local Git mirror for authored agents. */
export const AGENTS_GIT_DIRNAME = 'agents-git';

/** Subdirectory under the Factory data directory storing factory-managed Git task workspaces. */
export const WORKSPACES_DIRNAME = 'workspaces';

/** Default release label recorded when seeding built-in customizations in local development. */
export const DEFAULT_MANAGEMENT_RELEASE = 'development';

/** Polling interval in milliseconds for background GitHub device-flow authorization checks (`1` second). */
export const AUTHORIZATION_WORKER_INTERVAL_MS = 1_000;

/** How often, in milliseconds, the server looks for something new to tell the desktop app. */
export const DESKTOP_STATUS_CHECK_MS = 5_000;

/** How long, in milliseconds, until the desktop app gets an unchanged status again, in case it missed the last one. */
export const DESKTOP_STATUS_REPEAT_MS = 60_000;

/** How many endings wait for a desktop app that isn't reading. When there are more, the oldest are dropped. */
export const DESKTOP_ENDINGS_MAX = 100;
/** How far back, in milliseconds, the server looks for jobs that ended. A result comes late if its branch can't be reached. */
export const DESKTOP_ENDINGS_LOOKBACK_MS = 604_800_000;

/** Startup error message thrown when the configured GitHub App Client ID disagrees with `management_owner`. */
export const OWNER_APP_MISMATCH_MESSAGE =
  'Configured GitHub App does not match the Factory owner. Restore the current Client ID or rebind the owner.';

/** Startup error message thrown when the desktop supervisor's native vault-key callback fails. */
export const NATIVE_VAULT_KEY_ERROR_MESSAGE = 'Could not load the native credential vault key.';

/** Startup error message thrown when opening `credentials.sqlite` with a native vault key fails. */
export const NATIVE_VAULT_OPEN_ERROR_MESSAGE = 'Could not open the native credential vault.';
