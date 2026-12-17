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

/** Startup error message thrown when legacy file-configured identity JSON is missing or malformed. */
export const INVALID_IDENTITY_CONFIG_MESSAGE = 'Identity configuration is missing or invalid.';

/** Startup error message thrown when the legacy credential encryption key file cannot be read. */
export const INVALID_CREDENTIAL_KEY_MESSAGE = 'Credential encryption key is missing or unreadable.';

/** Startup error message thrown when the configured GitHub App Client ID disagrees with `management_owner`. */
export const OWNER_APP_MISMATCH_MESSAGE =
  'Configured GitHub App does not match the Factory owner. Restore the current Client ID or rebind the owner.';

/** Startup error message thrown when the desktop supervisor's native vault-key callback fails. */
export const NATIVE_VAULT_KEY_ERROR_MESSAGE = 'Could not load the native credential vault key.';

/** Startup error message thrown when opening `credentials.sqlite` with a native vault key fails. */
export const NATIVE_VAULT_OPEN_ERROR_MESSAGE = 'Could not open the native credential vault.';
