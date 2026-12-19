/** Canonical BYOC agent roles configured and pinned by loadouts (`planner`, `implementer`, `reviewer`). */
export const LOADOUT_ROLES = ['planner', 'implementer', 'reviewer'] as const;

/** Default built-in skill names seeded into each role's initial loadout before the requester saves overrides. */
export const DEFAULT_ROLE_BUILT_IN_SKILLS = {
  planner: ['factory-planner'],
  implementer: ['factory-implementer', 'factory-visual-evidence'],
  reviewer: ['factory-reviewer'],
} as const;

/** Maximum byte length returned in a single `RunLoadoutStore.readBlobChunk` call (256 KiB). */
export const MAX_LOADOUT_BLOB_CHUNK_BYTES = 262_144;

/** Maximum character length for a namespaced `<server>__<tool>` MCP tool name delivered to BYOC sessions. */
export const MAX_DELIVERED_TOOL_NAME_LENGTH = 64;

/** Maximum character length for a relative file path delivered in a pinned BYOC loadout manifest. */
export const MAX_DELIVERED_PATH_LENGTH = 256;

/** Semantic version emitted in the synthetic `plugin/.claude-plugin/plugin.json` manifest per role. */
export const GENERATED_LOADOUT_PLUGIN_VERSION = '1.0.0';
