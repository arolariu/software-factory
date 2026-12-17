/** Maximum HTTP request body byte size accepted on `POST /api/settings/plugins` and `POST /api/settings/plugins/:id/versions` (`36 MiB`). */
export const MAX_PLUGIN_BODY_BYTES = 36 * 1024 * 1024;

/** Maximum HTTP request body byte size accepted on `POST /api/settings/plugins/import-zip` (`16 MiB`). */
export const MAX_PLUGIN_ZIP_BODY_BYTES = 16 * 1024 * 1024;

/** Anchored regex pattern matching positive integer `:version` route parameters (`1..999999999`). */
export const PLUGIN_VERSION_PARAM_PATTERN = '^[1-9][0-9]{0,8}$';

/** Default page size when `limit` is omitted on `GET /api/settings/plugins`. */
export const DEFAULT_PLUGIN_PAGE_LIMIT = 50;

/** Maximum page size enforced on `GET /api/settings/plugins`. */
export const MAX_PLUGIN_PAGE_LIMIT = 100;

/** Default MCP server timeout in milliseconds omitted from normalized `mcp.json` output when unchanged. */
export const DEFAULT_PLUGIN_MCP_TIMEOUT_MS = 60_000;

/** Canonical mapping from plugin source directory prefixes to BYOC `/loadout/` target prefixes. */
export const PLUGIN_LOADOUT_PREFIX_MAP = [
  ['skills/', 'plugin/skills/'],
  ['com.github.copilot/agents/', 'plugin/agents/'],
  ['agents/', 'plugin/agents/'],
  ['com.github.copilot/rules/', 'plugin/rules/'],
  ['rules/', 'plugin/rules/'],
] as const;
