/** Lifetime in milliseconds (`15 min`) for anonymous pre-auth sessions, OAuth state intents, and verified repository grant freshness. */
export const PRE_AUTH_SESSION_TTL_MS = 900_000;

/** Lifetime in milliseconds (`8 h`) for authenticated portal owner sessions. */
export const AUTHENTICATED_SESSION_TTL_MS = 28_800_000;

/** Byte length of CSPRNG tokens generated for session IDs, CSRF tokens, OAuth states, and PKCE verifiers. */
export const SESSION_TOKEN_BYTES = 32;

/** Default post-callback SPA paths for each authorization purpose when a flow completes or is cancelled. */
export const OAUTH_CALLBACK_DESTINATIONS = {
  portal: '/',
  copilot: '/settings/copilot',
  repository: '/settings/repository',
} as const;

/** Required AES-256-GCM symmetric key length in bytes for `credentials.sqlite`. */
export const VAULT_KEY_BYTE_LENGTH = 32;

/** Random GCM initialization vector length in bytes per encrypted vault entry. */
export const VAULT_GCM_NONCE_BYTES = 12;

/** Random salt length in bytes stored in `vault_marker` to verify key affinity on open. */
export const VAULT_MARKER_SALT_BYTES = 32;

/** Authenticated encryption cipher used for all vault credential entries. */
export const VAULT_CIPHER_ALGORITHM = 'aes-256-gcm' as const;

/** Domain-separation prefix hashed into the `vault_marker` HMAC key check. */
export const VAULT_MARKER_HMAC_DOMAIN = 'software-factory/vault/v1';

/** Canonical hostname for public GitHub.com. */
export const GITHUB_DOTCOM_HOST = 'github.com';

/** Canonical REST API origin for public GitHub.com. */
export const GITHUB_DOTCOM_API_ORIGIN = 'https://api.github.com';

/** Canonical web origin for public GitHub.com OAuth and device endpoints. */
export const GITHUB_DOTCOM_WEB_ORIGIN = 'https://github.com';

/** Anchored regex matching `github.com` or single-label `<tenant>.ghe.com` GitHub Enterprise Cloud hosts. */
export const GITHUB_HOSTNAME_PATTERN =
  /^(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/;

/** Anchored regex matching syntactically valid GitHub owner and repository path segments. */
export const GITHUB_NAME_PATTERN = /^[\w.-]+$/;

/** Anchored regex pattern matching canonical Entra tenant UUIDs. */
export const ENTRA_TENANT_UUID_PATTERN =
  '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$';

/** Internal registry host identifier for Azure DevOps repository registrations. */
export const AZURE_DEVOPS_HOST_ID = 'azure-devops';

/** Canonical hostname for Azure DevOps Git repository URLs. */
export const AZURE_DEVOPS_HOSTNAME = 'dev.azure.com';

/** Canonical REST API origin for Azure DevOps Git repositories. */
export const AZURE_DEVOPS_API_ORIGIN = 'https://dev.azure.com';

/** Azure DevOps VSSPS profile endpoint used to verify delegated Entra identities. */
export const AZURE_DEVOPS_PROFILE_URL =
  'https://app.vssps.visualstudio.com/_apis/profile/profiles/me?api-version=7.1';

/** Delegated OAuth scope requested when redeeming or refreshing Entra tokens for Azure DevOps. */
export const AZURE_DEVOPS_DEFAULT_SCOPE =
  '499b84ac-1321-427f-aa17-267ca6975798/.default offline_access';

/** Default OAuth/device scope requested from GitHub App registrations when no custom scope is configured. */
export const GITHUB_DEFAULT_SCOPE = 'offline_access';

/** Anchored regex matching valid Azure DevOps organization path segments. */
export const ADO_ORG_NAME_PATTERN = /^[A-Za-z0-9-]+$/;

/** Anchored Unicode regex matching valid decoded Azure DevOps project and repository names. */
export const ADO_PROJECT_OR_REPO_PATTERN = /^[\p{L}\p{N} _.-]+$/u;

/** Per-request timeout in milliseconds for outbound OAuth token, profile, and repository verification calls. */
export const OAUTH_HTTP_TIMEOUT_MS = 10_000;

/** Maximum accepted upstream OAuth/device `expires_in` lifetime in seconds (`365 days`). */
export const MAX_TOKEN_LIFETIME_SECONDS = 31_536_000;

/** Anchored regex matching safe upstream provider account/repository/installation subject identifiers. */
export const PROVIDER_SUBJECT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Page size requested when paginating GitHub App user installations and installation repositories. */
export const GITHUB_INSTALLATION_PAGE_SIZE = 100;

/** Maximum pages scanned (`2,000` items) before failing closed with `ACCESS_UNVERIFIED`. */
export const MAX_GITHUB_INSTALLATION_PAGES = 20;

/** Pinned GitHub browser verification URI required on device-authorization responses. */
export const GITHUB_DEVICE_APPROVAL_URL = 'https://github.com/login/device';

/** RFC 8628 OAuth 2.0 `grant_type` URI for polling GitHub device-code exchanges. */
export const OAUTH_DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';

/** Per-request timeout in milliseconds for GitHub device-flow initiation and polling calls. */
export const DEVICE_FLOW_HTTP_TIMEOUT_MS = 8_000;

/** Anchored regex validating human-entered GitHub device `user_code` tokens. */
export const DEVICE_USER_CODE_PATTERN = /^[A-Z0-9-]{4,32}$/;

/** Maximum device-code approval window in seconds (`15 min`) accepted from GitHub. */
export const MAX_DEVICE_FLOW_EXPIRY_SECONDS = 900;

/** Additional polling delay in milliseconds added on each RFC 8628 `slow_down` response. */
export const DEVICE_FLOW_SLOW_DOWN_INCREMENT_MS = 5_000;

/** Anchored regex matching public GitHub App `client_id` values accepted by CLI access checks. */
export const GITHUB_CLIENT_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;

/** Anchored regex matching user-to-server (`ghu_`) or OAuth (`gho_`) tokens eligible for the Copilot SDK. */
export const COPILOT_USER_TOKEN_PATTERN = /^(?:ghu|gho)_[A-Za-z0-9_]+$/;

/** Vault AAD purpose discriminator for BYOC runner-scoped Copilot grants. */
export const RUNNER_COPILOT_GRANT_PURPOSE = 'runner_copilot';

/** Maximum concurrent in-flight Copilot SDK catalog inspections across accounts before returning `429 RATE_LIMITED`. */
export const MAX_CONCURRENT_CATALOG_INSPECTIONS = 4;

/** `Retry-After` hint in seconds returned when concurrent Copilot catalog inspections hit the cap. */
export const CATALOG_RATE_LIMIT_RETRY_AFTER_SECONDS = 5;

/** Maximum string length accepted for SDK model IDs, names, and reasoning-effort labels. */
export const MAX_CATALOG_LABEL_LENGTH = 256;

/** Maximum model entries accepted from `client.listModels()` in a single catalog inspection. */
export const MAX_CATALOG_MODELS = 512;

/** Maximum reasoning-effort strings accepted per model in a catalog inspection. */
export const MAX_CATALOG_REASONING_EFFORTS = 32;

/** Maps internal repository grant verification states to wire `Connection.access` states. */
export const CONNECTION_ACCESS_BY_GRANT = {
  valid: 'checked',
  unverified: 'unchecked',
  denied: 'denied',
} as const;
