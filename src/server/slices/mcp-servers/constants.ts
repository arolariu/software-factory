import {
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_SERVER_NAME_LENGTH,
  MAX_MCP_TIMEOUT_MS,
  MIN_MCP_TIMEOUT_MS,
} from '../../../shared/slices/mcp-servers/constants.js';

/** Uppercase identifier regex enforced on MCP vault secret names (`${NAME}`). */
export const SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/;

/** Allowed character set and length (`1..128`) for MCP tool names. */
export const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

/** RFC 9110 HTTP header token character pattern enforced on remote MCP header keys. */
export const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Single-line Latin-1 character pattern enforced on remote MCP header values (`Node https.request`). */
export const HEADER_VALUE_PATTERN = /^[\t\u0020-\u007E\u0080-\u00FF]*$/;

/** Forbidden C0/DEL control character pattern rejected in stored MCP secret values (allows tab, LF, CR for PEM keys). */
export const SECRET_CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** Global placeholder matcher extracting `${NAME}` secret references from remote header templates. */
export const SECRET_REFERENCE_PATTERN = /\$\{([A-Z_][A-Z0-9_]*)\}/g;

/** Minimum, maximum, and default request timeout bounds in milliseconds for MCP server definitions. */
export const MCP_TIMEOUT_BOUNDS = {
  min: MIN_MCP_TIMEOUT_MS,
  max: MAX_MCP_TIMEOUT_MS,
  default: DEFAULT_MCP_TIMEOUT_MS,
} as const;

/** Maximum character length for an MCP server slug (`64`). */
export const MCP_SERVER_MAX_NAME_LENGTH = MAX_MCP_SERVER_NAME_LENGTH;

/** Size and nesting ceilings enforced when normalizing untrusted remote MCP tool definitions. */
export const MCP_TOOL_DEFINITION_LIMITS = {
  schemaBytes: 65_536,
  schemaDepth: 64,
  descriptionLength: 8_192,
} as const;

/** MCP Streamable HTTP protocol versions supported during remote tool discovery handshakes (newest first). */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;

/** Deadline, pagination, tool-count, and response-size limits enforced by `listRemoteTools`. */
export const MCP_LISTING_LIMITS = {
  deadlineMs: 15_000,
  maxPages: 10,
  maxTools: 500,
  replyBytes: 1_048_576,
} as const;

/** Client metadata sent in the JSON-RPC `initialize` handshake during MCP tool listing. */
export const MCP_LISTING_CLIENT_INFO = {
  name: 'software-factory',
  version: '0.1.0',
} as const;

/** Maximum number of tools accepted in a single persisted MCP tool listing. */
export const MAX_LISTED_TOOLS = 500;

/** Default page size returned by `McpServerStore.list`. */
export const DEFAULT_MCP_SERVER_PAGE_LIMIT = 50;

/** Maximum page size returned by `McpServerStore.list`. */
export const MAX_MCP_SERVER_PAGE_LIMIT = 100;

/** Fastify body byte ceiling for `POST /api/settings/mcp-servers/import` (`1.5 MiB` to fit escaped `1 MiB` JSON). */
export const MAX_MCP_IMPORT_BODY_BYTES = 1.5 * 1024 * 1024;

/** Reserved slug for the built-in runner-hosted `software-factory` MCP server. */
export const BUILT_IN_MCP_SERVER_NAME = 'software-factory';
