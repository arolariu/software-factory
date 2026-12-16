/** Default 10-minute lifetime (ms) for single-use setup pairing codes and browser setup claims. */
export const PAIRING_CLAIM_TTL_MS = 600_000;

/** CSPRNG byte length generating 22-character base64url single-use setup pairing codes. */
export const PAIRING_CODE_RANDOM_BYTES = 16;

/** Per-minute brute-force attempt ceiling across all sessions on `POST /api/setup/pair`. */
export const PAIRING_MAX_ATTEMPTS_PER_MINUTE = 20;

/** Rolling 1-minute bucket duration (ms) for pairing and anonymous device-flow admission counters. */
export const ADMISSION_WINDOW_MS = 60_000;

/** `Retry-After` duration in seconds returned when setup pairing or device-flow admission is rate-limited. */
export const RATE_LIMIT_RETRY_AFTER_SECONDS = 60;

/** Default 15-minute reservation lifetime and post-expiry retention window (ms) for `management_flows`. */
export const DEVICE_FLOW_TTL_MS = 900_000;

/** Maximum expired `management_flows` rows swept per authorization start or worker poll tick. */
export const DEVICE_FLOW_SWEEP_BATCH_LIMIT = 20;

/** Maximum concurrent `pending` or `ready` device authorization flows across the instance. */
export const MAX_ACTIVE_DEVICE_FLOWS = 12;

/** Maximum concurrent `pending` or `ready` anonymous sign-in device flows. */
export const MAX_ANONYMOUS_ACTIVE_DEVICE_FLOWS = 4;

/** Maximum anonymous device-flow starts admitted within one 1-minute window. */
export const MAX_ANONYMOUS_FLOW_STARTS_PER_MINUTE = 12;

/** Polling interval increment (ms) applied when GitHub responds with `slow_down` or `429`. */
export const DEVICE_SLOW_DOWN_BACKOFF_MS = 5_000;

/** Fallback human-readable device label when the OS hostname is blank or control-only. */
export const DEFAULT_DEVICE_LABEL = 'Software Factory';

/** ASCII C0/DEL and Unicode C1 control-character range stripped from instance device labels. */
export const CONTROL_CHARACTERS_PATTERN = /[\x00-\x1f\x7f-\x9f]/g;

/** Allowed character pattern for replacement public GitHub App Client IDs during owner rebind. */
export const CANDIDATE_GITHUB_CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Required byte length (256 bits) for the `management-vault.key` AES-256-GCM master key file. */
export const VAULT_KEY_BYTE_LENGTH = 32;

/** POSIX owner-only file permission mode (`0600`) applied when creating `management-vault.key`. */
export const PRIVATE_KEY_FILE_MODE = 0o600;

/** POSIX group/other permission mask (`0077`) forbidden on `management-vault.key`. */
export const GROUP_OR_OTHER_PERMISSION_MASK = 0o077;

/** Exact byte length of the private binary startup frame piped into `desktop-sidecar` (`32 + 32`). */
export const DESKTOP_STARTUP_FRAME_BYTES = 64;

/** Byte offset splitting the 32-byte desktop channel token from the 32-byte vault key. */
export const DESKTOP_CHANNEL_TOKEN_BYTES = 32;

/** Maximum wait time (ms) for the parent supervisor to deliver the 64-byte desktop startup frame. */
export const DESKTOP_STARTUP_FRAME_TIMEOUT_MS = 10_000;

/** Error message raised when the desktop sidecar startup frame is truncated, oversized, or timed out. */
export const INVALID_DESKTOP_STARTUP_FRAME_MESSAGE = 'Invalid desktop startup frame.';

/** Error message raised when unexpected bytes arrive on the desktop sidecar lifetime control pipe. */
export const INVALID_DESKTOP_CONTROL_STREAM_MESSAGE = 'Invalid desktop control stream.';

/** Filename of the primary SQLite database inside a Factory data directory. */
export const FACTORY_DATABASE_FILENAME = 'factory.sqlite';

/** Canonical GitHub.com host identifier supported by managed device authorization flows. */
export const GITHUB_DOTCOM_HOST = 'github.com';
