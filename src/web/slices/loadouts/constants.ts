/** Base REST endpoint for reading and updating per-requester default role loadouts. */
export const DEFAULT_LOADOUTS_API_PATH = '/api/copilot/default-loadouts';

/** REST endpoint for resolving per-role default loadout previews and blocking problem codes. */
export const DEFAULT_LOADOUTS_PREVIEW_API_PATH = '/api/copilot/default-loadouts/preview';

/** Catalog endpoint listing active standalone skills offered in `DefaultLoadouts`. */
export const SKILLS_CATALOG_API_PATH = '/api/settings/skills';

/** Catalog endpoint listing active Agent Plugins 1.0 bundles offered in `DefaultLoadouts`. */
export const PLUGINS_CATALOG_API_PATH = '/api/settings/plugins';

/** Catalog endpoint listing active MCP servers offered in `DefaultLoadouts`. */
export const MCP_SERVERS_CATALOG_API_PATH = '/api/settings/mcp-servers';

/** Ordered BYOC role identifiers and display labels rendered in `DefaultLoadouts`. */
export const LOADOUT_ROLE_LABELS = [
  { role: 'planner', label: 'Planner' },
  { role: 'implementer', label: 'Implementer' },
  { role: 'reviewer', label: 'Reviewer' },
] as const;

/** Provenance descriptions for resolved tool definitions in `DefaultLoadouts` previews. */
export const LOADOUT_SOURCE_LABELS = {
  listed: 'listed',
  declared: 'declared, not verified',
  missing: 'missing',
} as const;

/** Readiness labels for server secrets surfaced in `DefaultLoadouts` previews. */
export const LOADOUT_SECRET_LABELS = {
  set: 'set',
  unset: 'not set',
  unconfirmed: 'unconfirmed',
} as const;

/** Top-level banner text displayed when saving default loadouts fails validation. */
export const LOADOUT_REFUSED_MESSAGE =
  "The default loadouts weren't saved. Fix these problems, then try again.";

/** Fallback banner text displayed when a loadout action fails with an unexpected error. */
export const LOADOUT_ACTION_FALLBACK_MESSAGE =
  'That action could not be completed. Check your session or try again.';

/** Top-level save problem code explanations displayed in `DefaultLoadouts`. */
export const LOADOUT_SAVE_EXPLANATIONS: Readonly<Record<string, string>> = {
  SETTINGS_CHANGED: 'These defaults changed elsewhere. Review them and save again.',
  INVALID_LOADOUT: LOADOUT_REFUSED_MESSAGE,
  REQUIRED_TOOL: LOADOUT_REFUSED_MESSAGE,
};

/** Entry-level field validation sentences mapped by `fieldMessage` in `DefaultLoadouts`. */
export const LOADOUT_FIELD_MESSAGES: Readonly<Record<string, string>> = {
  SKILL_UNKNOWN: 'This skill no longer exists.',
  SKILL_ARCHIVED: 'This skill is archived. Restore it in Skills, or untick it.',
  SKILL_NEEDS_REPAIR: 'Untick this skill or use a corrected version. For built-ins, update the factory.',
  PLUGIN_MISSING: 'This plugin no longer exists.',
  PLUGIN_ARCHIVED: 'This plugin is archived. Restore it in Plugins, or untick it.',
  PLUGIN_SKILL_NEEDS_REPAIR: 'Correct the skill YAML in Plugins, or untick this plugin.',
  SERVER_UNKNOWN: 'Its server no longer exists.',
  SERVER_ARCHIVED: 'Its server is archived. Restore the server in MCP servers, or untick the tool.',
  TOOL_UNKNOWN: 'Its server no longer lists or declares this tool.',
  TOOL_ROLE_MISMATCH: "This tool doesn't serve this role.",
  SERVER_INCOMPLETE: "Set its server's secrets first.",
  TOOL_REVIEW_PENDING: "This tool changed. Accept its server's new listing first.",
  LISTING_NEEDED: "Its server moved to a new address. List the server's tools again and accept them first.",
};

/** Declarative prefix/suffix templates and subject categories for resolved loadout preview problem codes. */
export const LOADOUT_PROBLEM_TEMPLATES = {
  SKILL_ARCHIVED: { about: 'skill', prefix: 'Skill ', suffix: ' is archived.' },
  SKILL_MISSING: { about: 'skill', prefix: 'Skill ', suffix: ' no longer exists.' },
  SKILL_NEEDS_REPAIR: {
    about: 'skill', prefix: 'Skill ', suffix: ' needs repair. Untick it, correct it in Skills or update the factory for a built-in.',
  },
  PLUGIN_ARCHIVED: { about: 'plugin', prefix: 'Plugin ', suffix: ' is archived.' },
  PLUGIN_MISSING: { about: 'plugin', prefix: 'Plugin ', suffix: ' no longer exists.' },
  PLUGIN_SKILL_NEEDS_REPAIR: {
    about: 'plugin', prefix: 'Plugin ', suffix: ' contains invalid skill YAML. Save a corrected version in Plugins.',
  },
  SERVER_ARCHIVED: { about: 'server', prefix: 'Server ', suffix: ' is archived.' },
  SECRET_UNSET: { about: 'secret', prefix: 'Secret ', suffix: " isn't set." },
  SECRET_UNCONFIRMED: {
    about: 'secret',
    prefix: 'Secret ',
    suffix: " must be confirmed for the server's new address.",
  },
  TOOL_MISSING: { about: 'tool', prefix: 'Tool ', suffix: ' is no longer offered.' },
  LISTING_NEEDED: { about: 'server', prefix: 'Server ', suffix: ' needs its tools listed and accepted.' },
  LOCAL_MCP_UNSUPPORTED: {
    about: 'server',
    prefix: 'Local MCP server ',
    suffix: ' is not supported on BYOC.',
  },
} as const;
