/** Lowercase hexadecimal SHA-256 digest pattern enforced on MCP tool definition hashes. */
export const MCP_SERVER_SHA256_PATTERN = '^[0-9a-f]{64}$';

/** Maximum character length for an MCP server slug (`1..64` kebab-case characters). */
export const MAX_MCP_SERVER_NAME_LENGTH = 64;

/** Maximum character length for a version provenance note on an MCP server write. */
export const MAX_MCP_SERVER_NOTE_LENGTH = 500;

/** NUL-free string pattern enforced on MCP server version notes. */
export const MCP_SERVER_NOTE_PATTERN = '^[^\\u0000]*$';

/** Uppercase identifier pattern enforced on MCP vault secret placeholder names (`${NAME}`). */
export const MCP_SECRET_NAME_PATTERN = '^[A-Z_][A-Z0-9_]{0,63}$';

/** Minimum permitted MCP server request timeout in milliseconds (1 second). */
export const MIN_MCP_TIMEOUT_MS = 1_000;

/** Maximum permitted MCP server request timeout in milliseconds (10 minutes). */
export const MAX_MCP_TIMEOUT_MS = 600_000;

/** Default MCP server request timeout in milliseconds (60 seconds). */
export const DEFAULT_MCP_TIMEOUT_MS = 60_000;

/** Maximum character length accepted in `POST /api/settings/mcp-servers/import` `json` payloads (1 MiB). */
export const MAX_IMPORT_SERVERS_JSON_CHARS = 1_048_576;

/** Minimum character length of a write-only MCP server secret value. */
export const MIN_MCP_SECRET_VALUE_LENGTH = 1;

/** Maximum character length of a write-only MCP server secret value (16 Ki chars). */
export const MAX_MCP_SECRET_VALUE_LENGTH = 16_384;

/** Canonical BYOC agent roles that built-in MCP server declared tools may scope to. */
export const MCP_ROLES = ['planner', 'implementer', 'reviewer'] as const;

/** All MCP server transport kinds stored by the factory (`builtin` included). */
export const MCP_TRANSPORTS = ['local', 'http', 'sse', 'builtin'] as const;

/** Owner-configurable MCP server transport kinds (`builtin` excluded). */
export const MCP_OWN_TRANSPORTS = ['local', 'http', 'sse'] as const;
