/** Base REST endpoint for MCP server catalog reads and mutations. */
export const MCP_SERVERS_API_PATH = '/api/settings/mcp-servers';

/** REST endpoint for previewing and committing Copilot/VS Code MCP server JSON imports. */
export const MCP_SERVERS_IMPORT_API_PATH = '/api/settings/mcp-servers/import';

/** Fallback error message displayed when an MCP server action fails without a mapped problem code. */
export const MCP_ACTION_FALLBACK_MESSAGE =
  'That action could not be completed. Check your session or try again.';

/** Top-level problem sentences displayed on `McpServersPage` during list and create operations. */
export const MCP_SERVER_PROBLEMS: Readonly<Record<string, string>> = {
  AUTH_REQUIRED: 'Signed out. Use Settings to sign in.',
  ACCESS_DENIED: 'Only the instance owner can manage MCP servers.',
  INVALID_SERVER: "The server wasn't saved. Fix these problems, then try again.",
  SERVER_NAME_TAKEN: 'A server with this name already exists. Choose another name.',
};

/** Top-level problem sentences displayed during JSON dry-run preview and import operations. */
export const MCP_IMPORT_PROBLEMS: Readonly<Record<string, string>> = {
  ...MCP_SERVER_PROBLEMS,
  INVALID_REQUEST: "The JSON couldn't be read. Check that it's valid and under 1 MiB.",
  INVALID_SERVER: 'Nothing was imported. Fix these problems in the JSON, then preview it again.',
  SERVER_NAME_TAKEN:
    'Nothing was imported, because a server with one of these names already exists. Rename or leave out each ' +
    'server marked “name taken”, then import again.',
};

/** Top-level problem sentences displayed in `McpServerDetail` during edits, deletes, and listing acceptance. */
export const MCP_DETAIL_PROBLEMS: Readonly<Record<string, string>> = {
  INVALID_SERVER: "The server wasn't saved. Fix these problems, then try again.",
  SERVER_CHANGED: 'A newer version was saved. Cancel to load it, then edit again.',
  SERVER_IN_USE: 'Remove it from your default loadouts first.',
  LISTING_SUPERSEDED: 'A newer listing replaced this one. Review it, then accept it.',
  BUILT_IN_READ_ONLY: 'The built-in server is read-only.',
};

/** Top-level problem sentences displayed when writing or confirming an MCP server secret. */
export const MCP_SECRET_PROBLEMS: Readonly<Record<string, string>> = {
  ...MCP_DETAIL_PROBLEMS,
  INVALID_SERVER: "The secret wasn't set. Fix this, then enter the value again.",
};

/** Top-level problem sentences displayed when remote MCP tool discovery fails at the store layer. */
export const MCP_LISTING_PROBLEMS: Readonly<Record<string, string>> = {
  ...MCP_DETAIL_PROBLEMS,
  SERVER_CHANGED: 'The server changed while its tools were being listed. List them again.',
  CAPABILITY_UNAVAILABLE: "This server's tools can't be listed.",
};

/** Display labels for secret readiness badges in `McpServerDetail`. */
export const MCP_SECRET_STATE_LABELS = {
  set: 'set',
  unset: 'not set',
  unconfirmed: 'unconfirmed',
} as const;

/** Ordered configuration tab names in `McpServerDetail`. */
export const MCP_DETAIL_TABS = ['Tools', 'Secrets', 'Settings', 'Versions'] as const;

/** Canonical BYOC agent roles filterable in `McpToolCatalogPanel`. */
export const MCP_DECLARED_ROLES = ['planner', 'implementer', 'reviewer'] as const;

/** Short pip codes and display labels for built-in role-scoped declared tools. */
export const MCP_ROLE_PIPS = {
  planner: { code: 'P', label: 'Planner' },
  implementer: { code: 'I', label: 'Implementer' },
  reviewer: { code: 'R', label: 'Reviewer' },
} as const;

/** Suffix appended after a field subject when reporting `TEXT_INVALID`. */
export const MCP_TEXT_INVALID_SUFFIX =
  "isn't valid text: it holds control characters or broken Unicode.";

/** Static plain-English explanations for MCP server field validation codes that do not name a field prefix. */
export const MCP_STATIC_FIELD_MESSAGES: Readonly<Record<string, string>> = {
  NAME_INVALID:
    'The name must be 1 to 64 lowercase letters, digits and hyphens, with no hyphen at the start or end and none doubled.',
  JSON_INVALID: "The JSON couldn't be parsed. Check it for a missing comma, quote or bracket.",
  SERVERS_MISSING: 'The JSON needs an mcpServers or servers object that holds at least one server.',
  SECRET_NOT_REFERENCED:
    "The latest version doesn't reference this secret. Add it to the settings as ${NAME} first.",
  LISTING_UNSUPPORTED: "Only http servers can be listed. Declare this server's tools instead.",
};

/** Field-prefixed plain-English explanations (`${place}: ${message}`) for MCP server setting and tool codes. */
export const MCP_PLACE_FIELD_MESSAGES: Readonly<Record<string, string>> = {
  URL_INVALID: 'Use an https:// URL without spaces, a user name, a password or a ${NAME} reference.',
  COMMAND_INVALID: "Enter the command that starts the server. It can't hold a ${NAME} reference.",
  TIMEOUT_INVALID: 'The timeout must be 1 to 600 seconds, which is 1,000 to 600,000 milliseconds.',
  TRANSPORT_INVALID: 'The transport must be local (or stdio), http or sse.',
  TOOL_NAME_INVALID:
    'A tool name is 1 to 128 letters, digits, underscores, dots and hyphens, and no two tools share one.',
  ROLES_NOT_ALLOWED: 'Only built-in tools are limited to roles. Remove the roles.',
  REFERENCE_UNSUPPORTED:
    "Write a secret reference as ${NAME}, in capital letters, digits and underscores. A key can't hold one.",
  SECRET_NAME_INVALID:
    "This key can't name a secret, which takes capital letters, digits and underscores. Rename the key, or write its value as a ${NAME} reference.",
  SECRET_NAME_CONFLICT:
    'Another key with a different value becomes the same secret. Rename one of them, or write the value as a ${NAME} reference.',
  HEADER_INVALID:
    'A header needs a plain name, and a value without line breaks, control characters or characters outside Latin-1.',
  TOOL_TOO_LARGE: "The tool's description or input schema is too large.",
};

/** Actionable owner-facing explanations for remote MCP tool-listing failure reasons. */
export const MCP_LISTING_REASON_MESSAGES: Readonly<Record<string, string>> = {
  PRIVATE_ADDRESS:
    'This server is on a private or local address. The factory only lists public HTTPS servers, so declare its tools instead.',
  REDIRECT_REFUSED:
    "The server answered with a redirect, which the factory doesn't follow. Use the address it redirects to.",
  AUTH_FAILED: 'The server refused the credentials. Check its secrets.',
  HTTP_ERROR: 'The server answered with an HTTP error. Check its URL, and that it serves MCP there.',
  TIMEOUT: "The server didn't answer in time.",
  RESPONSE_TOO_LARGE: 'The server sent a reply larger than 1 MiB, the most the factory reads.',
  MALFORMED_RESPONSE:
    "The server's reply wasn't one the factory could read as MCP. Check that the URL is its MCP endpoint.",
  UNSUPPORTED_PROTOCOL:
    "The server speaks an MCP version the factory doesn't support yet. Declare its tools instead.",
  SERVER_ERROR:
    'The server reported an error while listing its tools. Try again later, or declare its tools instead.',
  NETWORK_ERROR: "The factory couldn't connect to the server. Check its URL, then try again.",
  TOO_MANY_TOOLS: 'The server lists more than 500 tools, more than the factory takes.',
  TOOL_NAME_DUPLICATE: 'The server lists two tools with the same name, so the factory refused the listing.',
  TOOL_NAME_INVALID:
    "The server lists a tool whose name isn't 1 to 128 letters, digits, underscores, dots and hyphens, so the factory refused the listing.",
  TOOL_TOO_LARGE:
    'The server lists a tool whose description or input schema is too large, so the factory refused the listing.',
  TEXT_INVALID:
    "The server lists a tool whose name or description isn't valid text, so the factory refused the listing.",
};

/** Default request timeout shown in `McpServerEditor` (in seconds). */
export const DEFAULT_MCP_TIMEOUT_SECONDS = 60;

/** Default pixel width of the server index rail when split alongside `McpServerDetail`. */
export const DEFAULT_SERVER_REGISTER_WIDTH_PX = 248;

/** Minimum pixel width of the resizable server index rail. */
export const MIN_SERVER_REGISTER_WIDTH_PX = 198;

/** Maximum pixel width of the resizable server index rail. */
export const MAX_SERVER_REGISTER_WIDTH_PX = 440;

/** Minimum remaining detail-pane width reserved when resizing the server index rail. */
export const SERVER_REGISTER_REMAINDER_PX = 446;

/** Minimum workbench width at which the server index rail and detail pane render side by side. */
export const MCP_SPLIT_MIN_WIDTH_PX = 685;
