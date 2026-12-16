/** Allowlisted host environment variable names forwarded to isolated `@github/copilot-sdk` child processes. */
export const COPILOT_ISOLATED_ENV_KEYS = ['PATH', 'SystemRoot', 'TEMP', 'TMP'] as const;

/** Package specifier dynamically imported to construct `CopilotClient`. */
export const COPILOT_SDK_PACKAGE_NAME = '@github/copilot-sdk';

/** Temporary working-directory prefix created per ephemeral Copilot SDK invocation. */
export const COPILOT_TEMP_DIR_PREFIX = 'factory-copilot-';

/** Default operation deadline in milliseconds for `withCopilotRuntime` reader callbacks. */
export const DEFAULT_COPILOT_TIMEOUT_MS = 20_000;

/** Default child-process startup deadline in milliseconds for `client.start()`. */
export const DEFAULT_COPILOT_START_TIMEOUT_MS = 20_000;

/** Grace period in milliseconds awaited on `client.forceStop()` during cleanup before logging a warning. */
export const COPILOT_FORCE_STOP_TIMEOUT_MS = 5_000;

/** Error message assigned to `TimeoutError` instances when a Copilot runtime deadline expires. */
export const COPILOT_TIMEOUT_MESSAGE = 'Copilot operation timed out.';
