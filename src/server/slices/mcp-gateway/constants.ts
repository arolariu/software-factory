/** Maximum character length stored for `serverId` in MCP tool audit entries. */
export const MAX_AUDIT_SERVER_ID_LENGTH = 128;

/** Maximum character length stored for `toolName` in MCP tool audit entries. */
export const MAX_AUDIT_TOOL_NAME_LENGTH = 256;

/** Maximum character length stored for `errorCode` in MCP tool audit entries. */
export const MAX_AUDIT_ERROR_CODE_LENGTH = 80;

/** Default maximum character length for sanitized upstream MCP error messages. */
export const DEFAULT_SANITIZED_ERROR_MAX_LENGTH = 512;

/** Maximum character length for scrubbed HTTP error body snippets on non-2xx MCP replies. */
export const HTTP_STATUS_ERROR_DETAIL_MAX_LENGTH = 300;

/** Matches ASCII control characters (`0x00..0x1F`, `0x7F`) collapsed to spaces during error sanitization. */
export const AUDIT_CONTROL_CHARS_PATTERN = /[\u0000-\u001F\u007F]+/g;

/** Replacement token substituted for scrubbed resolved vault secret values. */
export const SECRET_REDACTED_TOKEN = '[secret]';

/** MCP `initialize` client metadata advertised by the Software Factory MCP gateway. */
export const MCP_GATEWAY_CLIENT_INFO = { name: 'software-factory', version: '0.1.0' } as const;

/** Extra HTTP framing byte allowance (`64 KiB`) added on top of `maxResultBytes` for JSON-RPC/SSE envelopes. */
export const MCP_ENVELOPE_OVERHEAD_BYTES = 65_536;

/** Default timeout (ms) for MCP `initialize` + `tools/list` handshakes (`15 seconds`). */
export const DEFAULT_MCP_INIT_TIMEOUT_MS = 15_000;

/** Default timeout (ms) for a single remote MCP `tools/call` invocation (`60 seconds`). */
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 60_000;

/** Default idle TTL (ms) before an initialized remote MCP client is closed and evicted (`10 minutes`). */
export const DEFAULT_MCP_IDLE_TIMEOUT_MS = 600_000;

/** Default maximum serialized tool result size (`1 MiB`). */
export const DEFAULT_MCP_MAX_RESULT_BYTES = 1_048_576;

/** Default inline tool result threshold (`768 KiB`) above which results spill to lease-scoped blobs. */
export const DEFAULT_MCP_INLINE_MAX_BYTES = 768 * 1024;

/** Default maximum concurrent in-flight MCP tool calls per BYOC session (`4`). */
export const DEFAULT_MCP_MAX_CONCURRENT_PER_SESSION = 4;

/** Default sliding-window MCP tool call rate limit per run per minute (`60`). */
export const DEFAULT_MCP_MAX_CALLS_PER_RUN_PER_MINUTE = 60;

/** Default deduplication window (ms) for per-session MCP `callId` values (`10 minutes`). */
export const DEFAULT_MCP_CALL_ID_TTL_MS = 600_000;

/** Default retention TTL (ms) for held oversized MCP result blobs (`60 seconds`). */
export const DEFAULT_MCP_RESULT_BLOB_TTL_MS = 60_000;

/** Default maximum paginated `tools/list` pages accepted from a remote MCP server (`10`). */
export const DEFAULT_MCP_MAX_LISTING_PAGES = 10;

/** Default maximum total listed tools accepted from a remote MCP server (`500`). */
export const DEFAULT_MCP_MAX_LISTED_TOOLS = 500;

/** Best-effort timeout (ms) for sending `notifications/cancelled` after `CALL_TIMEOUT` (`2 seconds`). */
export const MCP_CANCEL_NOTIFICATION_TIMEOUT_MS = 2_000;

/** Maximum byte length (`256 KiB`) returned in a single `readResultBlobChunk` slice. */
export const MCP_MAX_BLOB_CHUNK_BYTES = 262_144;

/** Sliding-window duration (ms) for per-run MCP tool call rate limiting (`60 seconds`). */
export const MCP_RATE_WINDOW_MS = 60_000;
