import { DEFAULT_ACCOUNT_SESSION_LIMIT, MAX_PAIRING_TICKET_LENGTH } from '../../../shared/slices/runners/constants.js';
import { localSessionEventKinds, type LocalFailureCategory } from '../../runs/types.js';

/** Prefix prepended to base64url-encoded BYOC pairing tickets. */
export const PAIRING_TICKET_PREFIX = 'sf-pair-1.';

/** Maximum encoded byte length of a `sf-pair-1.` pairing ticket. */
export const PAIRING_TICKET_MAX_BYTES = MAX_PAIRING_TICKET_LENGTH;

/** Lifetime (ms) of an unclaimed runner pairing ticket (`10 minutes`). */
export const PAIRING_TTL_MS = 600_000;

/** Active BYOC JSON-RPC wire protocol version negotiated during `pair.claim` and `hello`. */
export const PROTOCOL_VERSION = 1;

/** Interval (seconds) advertised to runners for `heartbeat` frames. */
export const HEARTBEAT_INTERVAL_SECS = 30;

/** Heartbeat freshness window (ms) within which a connected runner is considered online (`3 minutes`). */
export const ONLINE_WINDOW_MS = 180_000;

/** Maximum inbound JSON-RPC link frame byte length (`1 MiB`). */
export const MAX_FRAME_BYTES = 1024 * 1024;

/** Maximum chunk size (`256 KiB`) permitted per `blob.get` RPC request. */
export const MAX_BLOB_CHUNK_BYTES = 256 * 1024;

/** Capabilities advertised to `factory-runner` in the `hello` welcome reply. */
export const RUNNER_CAPABILITIES = ['sessions.v1', 'mcp.shim.v1'] as const;

/** Maximum SDK events accepted in a single `session.activity_batch` RPC frame. */
export const MAX_BYOC_ACTIVITY_BATCH_EVENTS = 100;

/** Maximum cached per-session SDK activity normalizers retained in memory (LRU). */
export const MAX_BYOC_NORMALIZERS = 256;

/** JSON-RPC 2.0 parse error code (`-32700`). */
export const RPC_PARSE_ERROR = -32700;

/** JSON-RPC 2.0 invalid request error code (`-32600`). */
export const RPC_INVALID_REQUEST = -32600;

/** JSON-RPC 2.0 method-not-found error code (`-32601`). */
export const RPC_METHOD_NOT_FOUND = -32601;

/** JSON-RPC 2.0 invalid-params error code (`-32602`). */
export const RPC_INVALID_PARAMS = -32602;

/** BYOC RPC error code returned when a pairing secret is invalid, expired, or already paired (`-32001`). */
export const RPC_INVALID_PAIRING = -32001;

/** BYOC RPC error code returned when a runner key or ID does not match the registered runner (`-32002`). */
export const RPC_RUNNER_MISMATCH = -32002;

/** BYOC RPC error code returned when `protocolVersions` omits {@link PROTOCOL_VERSION} (`-32004`). */
export const RPC_UNSUPPORTED_PROTOCOL = -32004;

/** BYOC RPC error code returned when a lease is lapsed, revoked, moved, or epoch-stale (`-32010`). */
export const RPC_LEASE_NOT_CURRENT = -32010;

/** Anchored pattern matching unpadded RFC 4648 base64url strings. */
export const BASE64URL_NO_PAD_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Matches ASCII/C1 control characters and hidden/bidirectional Unicode format characters stripped from runner strings. */
export const CONTROL_AND_HIDDEN_CHARS_PATTERN =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

/** Vault AEAD associated-data binding string for the singleton `factory-gateway` secret key. */
export const GATEWAY_KEY_VAULT_BINDING = JSON.stringify(['byoc', 'gateway-key', 'v1']);

/** Prefix for vault AEAD associated-data bindings protecting pending runner Copilot device flows. */
export const COPILOT_FLOW_BINDING_PREFIX = 'runner-copilot-flow:';

/** Default singleton BYOC settings returned before any `byoc_settings` row is persisted. */
export const DEFAULT_BYOC_SETTINGS_VALUES = {
  version: 0,
  gatewayKeyRef: null,
  gatewayPort: null,
  relayMode: 'none',
  relayUrl: null,
  accountSessionLimit: DEFAULT_ACCOUNT_SESSION_LIMIT,
  updatedAt: 0,
} as const;

/** Timeout (ms) before an unacknowledged `lease.offer` is treated as declined (`60 seconds`). */
export const OFFER_TIMEOUT_MS = 60_000;

/** Consecutive `lease.offer` declines or timeouts before a lease transitions to `failed`. */
export const MAX_CONSECUTIVE_DECLINES = 3;

/** Grace window (ms) during which a disconnected runner can readopt a `lapsed` lease (`30 minutes`). */
export const LAPSE_WINDOW_MS = 30 * 60_000;

/** Control-character stripping pattern preserving tabs and newlines where appropriate before whitespace collapsing. */
export const SANITIZE_CONTROL_CHARS_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Lowercase hex Git object ID pattern (`40..64` hex digits for SHA-1 / SHA-256). */
export const GIT_SHA_HEX_PATTERN = /^[0-9a-f]{40,64}$/;

/** Allowed failure category codes persisted on `byoc_leases`. */
export const VALID_BYOC_ERROR_CATEGORIES: ReadonlySet<string> = new Set<LocalFailureCategory>([
  'startup',
  'auth',
  'timeout',
  'stalled',
  'process_exit',
  'tool_error',
  'permission_denied',
  'validation',
  'interrupted',
  'unknown',
]);

/** Maximum character length stored for `server_id` in `byoc_tool_audit`. */
export const MAX_AUDIT_SERVER_ID_LENGTH = 128;

/** Maximum character length stored for `tool_name` in `byoc_tool_audit`. */
export const MAX_AUDIT_TOOL_NAME_LENGTH = 256;

/** Maximum character length stored for `error_code` in `byoc_tool_audit`. */
export const MAX_AUDIT_ERROR_CODE_LENGTH = 80;

/** Maximum link frame payload size (`1 MiB`) bridged over `factory-gateway` stdio. */
export const MAX_LINK_FRAME_BYTES = 1 << 20;

/** Maximum stdout NDJSON line length (`~6 MiB + 4 KiB`) accommodating JSON-escaped `1 MiB` frames. */
export const MAX_STDOUT_LINE_BYTES = 6 * MAX_LINK_FRAME_BYTES + 4096;

/** Maximum stderr line length (`1 MiB`) read from `factory-gateway` before discarding. */
export const MAX_STDERR_LINE_BYTES = 1 << 20;

/** Maximum exponential restart backoff delay (ms) for `factory-gateway` (`30 seconds`). */
export const MAX_GATEWAY_BACKOFF_MS = 30_000;

/** Graceful `shutdown` stdin wait timeout (ms) before killing `factory-gateway` (`3 seconds`). */
export const DEFAULT_GATEWAY_SHUTDOWN_TIMEOUT_MS = 3_000;

/** Initial restart backoff base delay (ms) for `factory-gateway` (`1 second`). */
export const DEFAULT_GATEWAY_BACKOFF_BASE_MS = 1_000;

/** Maximum sanitized stderr characters forwarded to operator warning logs per line. */
export const MAX_STDERR_LOG_CHARS = 512;

/** `factory-gateway` fatal codes eligible for a one-time fallback to an ephemeral UDP port (`0`). */
export const BIND_FATAL_CODES: ReadonlySet<string> = new Set(['bind_failed', 'bind', 'bind_address']);

/** Valid non-zero TCP/UDP decimal port pattern (`1..65535` checked alongside numeric ceiling). */
export const SOCKET_PORT_PATTERN = /^[1-9][0-9]{0,4}$/;

/** Actionable startup validation error message for `FACTORY_GATEWAY_ADVERTISE_ADDR`. */
export const INVALID_ADVERTISE_ADDR_MESSAGE =
  'FACTORY_GATEWAY_ADVERTISE_ADDR must contain comma-separated IP:port or [IPv6]:port socket addresses.';

/** Remaining token lifetime threshold (ms) below which a runner Copilot token is proactively refreshed (`70 minutes`). */
export const COPILOT_REFRESH_THRESHOLD_MS = 70 * 60_000;

/** HTTP timeout (ms) for GitHub OAuth refresh-token exchange requests (`5 seconds`). */
export const GITHUB_TOKEN_REFRESH_TIMEOUT_MS = 5_000;

/** Default GitHub OAuth token exchange URL used for Copilot refresh and rotation. */
export const GITHUB_TOKEN_ENDPOINT = 'https://github.com/login/oauth/access_token';

/** Default `expiresInSecs` returned when an issued token has no explicit expiration (`1 hour`). */
export const DEFAULT_TOKEN_TTL_SECS = 3_600;

/** Maximum sanity-checked OAuth token lifetime in seconds (`1 year`). */
export const MAX_TOKEN_LIFETIME_SECS = 31_536_000;

/** OAuth error codes indicating permanent refresh-token rejection requiring owner re-authentication. */
export const PERMANENT_OAUTH_ERRORS: ReadonlySet<string> = new Set([
  'bad_refresh_token',
  'invalid_grant',
  'access_denied',
  'incorrect_client_credentials',
  'unverified_user_email',
]);

/** OAuth error codes treated as transient provider failures rather than grant revocation. */
export const TRANSIENT_OAUTH_ERRORS: ReadonlySet<string> = new Set([
  'temporarily_unavailable',
  'slow_down',
]);

/** HTTP timeout (ms) for best-effort token rotation on flow cancellation/expiry/unpair (`5 seconds`). */
export const ROTATION_TIMEOUT_MS = 5_000;

/** Polling interval increment (ms) applied when GitHub returns `slow_down` or `RATE_LIMITED` (`5 seconds`). */
export const SLOW_DOWN_STEP_MS = 5_000;

/** Maximum characters stored from a BYOC `report_progress` built-in tool call. */
export const PROGRESS_MAX_CHARS = 200;

/** Minimum interval (ms) enforced between `report_progress` calls per session (`60 seconds`). */
export const PROGRESS_MIN_INTERVAL_MS = 60_000;

/** Maximum `report_finding` entries accepted per run across BYOC sessions. */
export const MAX_FINDINGS_PER_RUN = 10;

/** Deduplication cache TTL (ms) for built-in BYOC tool `callId` entries (`10 minutes`). */
export const BUILTIN_TOOL_CALL_ID_TTL_MS = 600_000;

/** Delay (ms) allowing a trailing JSON-RPC reply/notification to flush before closing a gateway connection. */
export const DEFAULT_CLOSE_DELAY_MS = 50;

/** Background interval (ms) sweeping expired pairing tickets (`10 seconds`). */
export const DEFAULT_PAIRING_SWEEP_INTERVAL_MS = 10_000;

/** Background interval (ms) polling pending runner Copilot device flows (`1 second`). */
export const DEFAULT_COPILOT_POLL_INTERVAL_MS = 1_000;

/** Background interval (ms) retrying pending `workers/` artifact-branch metadata publications (`30 seconds`). */
export const DEFAULT_ARTIFACT_RETRY_INTERVAL_MS = 30_000;

/** Background interval (ms) running periodic BYOC lease scheduler sweeps (`30 seconds`). */
export const DEFAULT_SCHEDULER_INTERVAL_MS = 30_000;

/** Default instance display name embedded in pairing tickets when none is configured. */
export const DEFAULT_INSTANCE_NAME = 'Software Factory';

/** Strict HTTPS URL pattern validated before persisting a custom relay URL. */
export const HTTPS_RELAY_URL_REGEX = /^https:\/\/[^\s]+$/;

/** Maximum UTF-8 JSON payload size (`4 KiB`) stored per BYOC console session event. */
export const MAX_CONSOLE_PAYLOAD_BYTES = 4096;

/** Truncation marker appended when a BYOC console session event exceeds {@link MAX_CONSOLE_PAYLOAD_BYTES}. */
export const CONSOLE_TRUNCATION_SUFFIX = '\n… [truncated]';

/** Allowed `LocalSessionEventKind` wire values normalized from runner `session.events` frames. */
export const VALID_CONSOLE_EVENT_KINDS: ReadonlySet<string> = new Set<string>(localSessionEventKinds);
