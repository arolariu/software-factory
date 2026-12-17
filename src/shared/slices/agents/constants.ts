/** Canonical execution phases supported by `.agent.md` definitions. */
export const AGENT_PHASES = ['planning', 'implementation', 'review', 'merging', 'general'] as const;

/** Local Git branch name tracking versioned `.agent.md` definitions. */
export const AGENT_GIT_BRANCH = 'software-factory/agents';

/** Maximum character length for an agent slug (`name` in `.agent.md`). */
export const MAX_AGENT_NAME_LENGTH = 64;

/** Maximum UTF-8 byte length permitted for an `.agent.md` document (`256 KiB`). */
export const MAX_AGENT_MD_BYTES = 262_144;

/** Maximum character length permitted for an agent `description`. */
export const MAX_AGENT_DESCRIPTION_LENGTH = 1_024;

/** Maximum character length permitted for an explicit custom `model` identifier. */
export const MAX_AGENT_MODEL_LENGTH = 128;

/** Maximum number of skill slugs listed in an agent's frontmatter `skills` array. */
export const MAX_AGENT_SKILLS = 50;

/** Maximum number of tool identifiers listed in an agent's frontmatter `tools` array. */
export const MAX_AGENT_TOOLS = 100;

/** Maximum character length for a single skill or tool identifier in `.agent.md` frontmatter. */
export const MAX_AGENT_ITEM_LENGTH = 128;

/** Maximum character length for optional version notes on agent saves. */
export const MAX_AGENT_NOTE_LENGTH = 500;

/** Anchored regex pattern forbidding NUL bytes in agent version notes. */
export const AGENT_NOTE_PATTERN = '^[^\\u0000]*$';

/** Anchored regex pattern matching a lowercase 64-hex-character SHA-256 content hash. */
export const AGENT_CONTENT_HASH_PATTERN = '^[0-9a-f]{64}$';

/** Anchored regex pattern matching a lowercase 40-hex-character Git commit SHA-1. */
export const AGENT_GIT_SHA_PATTERN = '^[0-9a-f]{40}$';

/** Maximum character length accepted for an AI agent generation description prompt. */
export const MAX_AGENT_GENERATION_DESCRIPTION_LENGTH = 8_000;

/** Anchored regex pattern requiring at least one non-whitespace character in an agent generation prompt. */
export const NON_WHITESPACE_AGENT_DESCRIPTION_PATTERN = '^[\\s\\S]*\\S[\\s\\S]*$';

/** Model keywords that normalize to `null` (`factory-default` inheritance). */
export const INHERITED_AGENT_MODELS = ['factory-default', 'inherit', 'default'] as const;

/** Anchored regex validating explicit model identifiers in `.agent.md` frontmatter. */
export const AGENT_MODEL_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** Anchored regex validating skill and tool list items in `.agent.md` frontmatter. */
export const AGENT_ITEM_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** Global Unicode regex matching invisible/bidirectional/tag characters flagged in customization audits. */
export const HIDDEN_CHARACTER_REGEX =
  /[\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

/** Regex matching disallowed C0 control characters (excluding tab `\t`, `\n`, and `\r`). */
export const DISALLOWED_C0_CONTROL_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
