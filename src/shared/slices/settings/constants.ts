/** Lifecycle claim states reported by `GET /api/setup/status`. */
export const SETUP_STATES = ['unclaimed', 'claimed'] as const;

/** Base64url 128-bit single-use setup pairing code pattern accepted by `POST /api/setup/pair`. */
export const SETUP_PAIR_CODE_PATTERN = '^[A-Za-z0-9_-]{22}$';

/** Canonical lowercase UUID v4 pattern for device authorization flow identifiers. */
export const FLOW_ID_PATTERN = '^[a-f0-9-]{36}$';

/** Fixed GitHub.com user-facing verification URL displayed during device authorization flows. */
export const GITHUB_DEVICE_VERIFICATION_URL = 'https://github.com/login/device' as const;

/** Alphanumeric/hyphen user verification code pattern issued by GitHub's device flow endpoint. */
export const DEVICE_USER_CODE_PATTERN = '^[A-Z0-9-]{4,32}$';

/** Lifecycle states reported by `GET /api/authorization/flows/:id`. */
export const FLOW_STATES = [
  'pending',
  'ready',
  'complete',
  'cancelled',
  'expired',
  'failed',
] as const;

/** Allowed instance-wide team-run policy modes persisted in `management_settings`. */
export const TEAM_RUNS_MODES = ['off', 'factory_managed', 'all'] as const;

/** Minimum allowed concurrent Factory-managed local Copilot SDK sessions on this host. */
export const MIN_FACTORY_MANAGED_CONCURRENT = 1;

/** Maximum allowed concurrent Factory-managed local Copilot SDK sessions on this host. */
export const MAX_FACTORY_MANAGED_CONCURRENT = 8;

/** Default concurrent Factory-managed local Copilot SDK sessions when unspecified. */
export const DEFAULT_FACTORY_MANAGED_CONCURRENT = 2;

/** Minimum character length of the persistent `factory_instance` UUID identifier. */
export const MIN_INSTANCE_ID_LENGTH = 1;

/** Maximum character length of the persistent `factory_instance` identifier. */
export const MAX_INSTANCE_ID_LENGTH = 128;

/** Minimum trimmed character length of a sanitized `factory_instance` device label. */
export const MIN_DEVICE_LABEL_LENGTH = 1;

/** Maximum character length of a sanitized `factory_instance` device label. */
export const MAX_DEVICE_LABEL_LENGTH = 64;
