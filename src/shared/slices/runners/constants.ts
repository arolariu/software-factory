/** Lowercase canonical UUID v4/v1-v8 format accepted by runner and pairing route parameters. */
export const RUNNER_UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

/** Anchored HTTPS URL pattern required for custom `iroh-relay` endpoints. */
export const HTTPS_RELAY_URL_PATTERN = '^https://[^\\s]+$';

/** Maximum permitted character length for a custom `iroh-relay` HTTPS URL. */
export const MAX_RELAY_URL_LENGTH = 512;

/** Minimum allowed concurrent BYOC session limit across all paired runners for an instance. */
export const MIN_ACCOUNT_SESSION_LIMIT = 1;

/** Maximum allowed concurrent BYOC session limit across all paired runners for an instance. */
export const MAX_ACCOUNT_SESSION_LIMIT = 64;

/** Default concurrent BYOC session limit initialized in `byoc_settings`. */
export const DEFAULT_ACCOUNT_SESSION_LIMIT = 3;

/** Maximum permitted character length for a sanitized runner display name. */
export const MAX_RUNNER_NAME_LENGTH = 64;

/** Maximum permitted character length for a sanitized runner binary version string. */
export const MAX_RUNNER_VERSION_LENGTH = 64;

/** Maximum UTF-8 byte/character length for an encoded `sf-pair-1.` pairing ticket. */
export const MAX_PAIRING_TICKET_LENGTH = 4096;

/** Canonical operating system values reported by `factory-runner`. */
export const RUNNER_PLATFORMS = ['windows', 'macos', 'linux'] as const;

/** Canonical CPU architecture values reported by `factory-runner`. */
export const RUNNER_ARCHES = ['x64', 'arm64'] as const;

/** Transport link path modes between `factory-gateway` and `factory-runner`. */
export const LINK_PATHS = ['direct', 'relay'] as const;

/** Instance relay modes configurable under `/api/settings/byoc`. */
export const RELAY_MODES = ['none', 'n0', 'url'] as const;

/** Persisted lifecycle states of a BYOC runner row in `runners`. */
export const RUNNER_STATES = ['needs_copilot', 'paired', 'unpaired'] as const;

/** Active (non-unpaired) runner lifecycle states surfaced in `RunnerSummaryDto`. */
export const VISIBLE_RUNNER_STATES = ['needs_copilot', 'paired'] as const;

/** Lifecycle states of an ephemeral pairing ticket in `runner_pairings`. */
export const PAIRING_STATES = ['waiting', 'needs_copilot', 'paired', 'expired'] as const;

/** Lifecycle states of a runner's dedicated GitHub Copilot credential grant. */
export const RUNNER_COPILOT_GRANT_STATES = ['active', 'needs_reauth', 'revoked'] as const;

/** Runtime readiness states reported by the `factory-gateway` child supervisor. */
export const GATEWAY_STATES = ['ready', 'starting', 'unavailable'] as const;

/** Maximum character length stored for `server_id` in `byoc_tool_audit`. */
export const MAX_AUDIT_SERVER_ID_LENGTH = 128;

/** Maximum character length stored for `tool_name` in `byoc_tool_audit`. */
export const MAX_AUDIT_TOOL_NAME_LENGTH = 256;

/** Maximum character length stored for `error_code` in `byoc_tool_audit`. */
export const MAX_AUDIT_ERROR_CODE_LENGTH = 80;
