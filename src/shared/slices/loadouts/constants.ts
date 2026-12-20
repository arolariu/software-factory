/** Advisory per-role MCP tool count above which the Portal warns about context-window bloat. */
export const TOOL_WARNING_THRESHOLD = 25;

/** Maximum standalone skills selectable per role in `DefaultLoadouts`. */
export const MAX_ROLE_SKILLS = 100;

/** Maximum Agent Plugins 1.0 bundles selectable per role in `DefaultLoadouts`. */
export const MAX_ROLE_PLUGINS = 50;

/** Maximum MCP tool entries selectable per role in `DefaultLoadouts`. */
export const MAX_ROLE_TOOLS = 200;

/** Lowercase hexadecimal SHA-256 digest pattern enforced on resolved skill, plugin, and tool hashes. */
export const LOADOUT_SHA256_PATTERN = '^[0-9a-f]{64}$';

/** Uppercase identifier pattern enforced on secret names surfaced in loadout previews. */
export const LOADOUT_SECRET_NAME_PATTERN = '^[A-Z_][A-Z0-9_]{0,63}$';

/** Canonical BYOC agent roles configured by `DefaultLoadouts` (`planner`, `implementer`, `reviewer`). */
export const LOADOUT_ROLES = ['planner', 'implementer', 'reviewer'] as const;

/** Blocking problem codes reported when resolving a role's default loadout preview. */
export const LOADOUT_PROBLEM_CODES = [
  'SKILL_ARCHIVED',
  'SKILL_MISSING',
  'SKILL_NEEDS_REPAIR',
  'PLUGIN_ARCHIVED',
  'PLUGIN_MISSING',
  'PLUGIN_SKILL_NEEDS_REPAIR',
  'SERVER_ARCHIVED',
  'SECRET_UNSET',
  'SECRET_UNCONFIRMED',
  'TOOL_MISSING',
  'LISTING_NEEDED',
  'LOCAL_MCP_UNSUPPORTED',
] as const;
