/** Canonical origin sent by the native Tauri desktop webview over the loopback channel. */
export const DESKTOP_ORIGIN = 'https://factory.localhost';

/** Public Client ID of the `arolariu-software-factory` GitHub App (device flow enabled; not a secret). */
export const DEFAULT_GITHUB_CLIENT_ID = 'Iv23liltv4OpmsNxSuQU';

/** Default TCP port bound by the HTTP server when `PORT` is unset. */
export const DEFAULT_HTTP_PORT = 3000;

/** Minimum valid non-ephemeral TCP/UDP port number. */
export const MIN_TCP_PORT = 1;

/** Maximum valid TCP/UDP port number (`2^16 - 1`). */
export const MAX_TCP_PORT = 65_535;

/** Anchored pattern matching the 64-hex-character native desktop channel token. */
export const DESKTOP_CHANNEL_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

/** Linux filesystems supported for `/data` mounts inside production containers (SQLite WAL + POSIX locking). */
export const SUPPORTED_CONTAINER_FILESYSTEMS = ['ext4', 'xfs', 'btrfs', 'zfs'] as const;

/** Grace period in milliseconds given to telemetry flushing before forcing exit on uncaught process errors. */
export const FATAL_SHUTDOWN_DEADLINE_MS = 1_000;

/** Maximum duration in milliseconds allowed for graceful `SIGTERM`/`SIGINT` server drain before exit `1`. */
export const CLI_STOP_DEADLINE_MS = 8_000;

/** Recurring background worker poll interval in milliseconds for active runs, tasks, and outbox effects. */
export const WORKER_TICK_INTERVAL_MS = 500;

/** Recurring scheduler evaluation interval in milliseconds for cron-triggered jobs. */
export const JOBS_TICK_INTERVAL_MS = 30_000;
