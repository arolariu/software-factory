/** Anchored regex pattern matching valid lowercase kebab-case skill, agent, plugin, and server slugs. */
export const SKILL_NAME_PATTERN = '^[a-z0-9]+(?:-[a-z0-9]+)*$';

/** Maximum character length for a skill slug (`name` in `SKILL.md`). */
export const MAX_SKILL_NAME_LENGTH = 64;

/** Maximum character length for optional version notes on skill saves. */
export const MAX_SKILL_NOTE_LENGTH = 500;

/** Anchored regex pattern forbidding NUL bytes in skill version notes. */
export const SKILL_NOTE_PATTERN = '^[^\\u0000]*$';

/** Anchored regex pattern matching a lowercase 64-hex-character SHA-256 skill content hash. */
export const SKILL_CONTENT_HASH_PATTERN = '^[0-9a-f]{64}$';

/** Maximum character length accepted for an AI skill generation description prompt. */
export const MAX_SKILL_GENERATION_DESCRIPTION_LENGTH = 8_000;

/** Anchored regex pattern requiring at least one non-whitespace character in a generation description. */
export const NON_WHITESPACE_SKILL_DESCRIPTION_PATTERN = '^[\\s\\S]*\\S[\\s\\S]*$';

/** Maximum UTF-16 character length accepted for a generated `SKILL.md` proposal (`256 KiB`). */
export const MAX_GENERATED_SKILL_MD_LENGTH = 262_144;

/** Maximum UTF-8 byte length permitted for `SKILL.md` (`256 KiB`). */
export const MAX_SKILL_MD_BYTES = 262_144;

/** Maximum number of files permitted in a single skill version bundle. */
export const MAX_SKILL_FILES = 100;

/** Maximum aggregate unpacked byte length permitted across all files in a skill version (`5 MiB`). */
export const MAX_SKILL_TOTAL_BYTES = 5_242_880;

/** Maximum relative path length permitted for a file inside a skill bundle. */
export const MAX_SKILL_PATH_LENGTH = 512;

/** Maximum slash-separated path segment depth permitted inside a skill bundle. */
export const MAX_SKILL_PATH_SEGMENTS = 16;

/** Maximum character length permitted for a skill frontmatter `description`. */
export const MAX_SKILL_DESCRIPTION_LENGTH = 1_024;

/** Maximum character length permitted for a skill frontmatter `compatibility` field. */
export const MAX_SKILL_COMPATIBILITY_LENGTH = 500;

/** Only these top-level keys are projected; other safe YAML is retained in the original file. */
export const SKILL_FRONTMATTER_KEYS = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'] as const;
