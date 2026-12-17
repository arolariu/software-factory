/** Base API endpoint for skill catalog CRUD operations. */
export const SKILLS_API_PATH = '/api/settings/skills';

/** API endpoint for tool-less AI `SKILL.md` proposal generation. */
export const SKILLS_GENERATE_API_PATH = '/api/settings/skills/generate';

/** Maximum character length accepted for an AI-generated `SKILL.md` response (`256 KiB`). */
export const MAX_GENERATED_SKILL_MD_CHARS = 262_144;

/** Chunk size in bytes used when converting `Uint8Array` buffers into base64 strings. */
export const BASE64_ENCODE_CHUNK_BYTES = 0x8000;

/** Default initial width (px) of the resizable bundle file tree column in `SkillDetail`. */
export const DEFAULT_SKILL_TREE_WIDTH_PX = 183;

/** OS and version-control directory/file names stripped from browser folder uploads before reading. */
export const SKILL_PICKER_CLUTTER_NAMES = [
  '.git',
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '__MACOSX',
] as const;

/** Budget and meter thresholds displayed across skill inspection and infographic views. */
export const SKILL_BUDGET_LIMITS = {
  files: 100,
  totalBytes: 5_242_880,
  skillMdBytes: 262_144,
  path: 512,
  parts: 16,
  name: 64,
  description: 1024,
  compatibility: 500,
  meterSegments: 12,
} as const;

/** Tab labels for the acetate inspection layers in `SkillDetail.svelte`. */
export const SKILL_DETAIL_LAYERS = {
  plate: 'Playbook',
  files: 'Bundle files',
  references: 'References',
  history: 'History & Diffs',
  raw: 'Raw SKILL.md',
  inspection: 'Inspection',
  edit: 'Edit',
} as const;

/** Ordered local inspection check names rendered in the Inspection tab. */
export const SKILL_INSPECTION_CHECKS = [
  'Size',
  'Frontmatter',
  'Paths',
  'Encoding',
  'Unicode',
  'References',
  'Complexity',
] as const;

/** Static user-facing validation guidance mapped from skill parser error codes. */
export const SKILL_STATIC_FIELD_MESSAGES: Record<string, string> = {
  MISSING_SKILL_MD: 'Add a SKILL.md file at the top of the skill.',
  FRONTMATTER_MISSING:
    'Start with YAML frontmatter: a --- line, name and description, then another --- line.',
  FRONTMATTER_INVALID:
    'Frontmatter YAML could not be parsed. Check syntax and avoid YAML anchors or aliases.',
  FRONTMATTER_UNSUPPORTED:
    "SKILL.md has frontmatter the factory can't read. Quote values that contain \": \" or start with a " +
    'special character, such as [, {, &, * or !. Lists, anchors and tags aren\'t supported for name, description, license, ' +
    'compatibility, metadata or allowed-tools.',
  NAME_INVALID:
    'The name must be 1 to 64 lowercase letters, digits and hyphens, with no hyphen at the start or end and none doubled.',
  NAME_MISMATCH:
    'The name in frontmatter must stay unchanged. To use another name, create or duplicate an entry.',
  DESCRIPTION_INVALID: 'The description must be 1 to 1,024 characters.',
  COMPATIBILITY_TOO_LONG: 'The compatibility note can be at most 500 characters.',
  METADATA_INVALID: 'The metadata must map each key, once, to a text value.',
  ALLOWED_TOOLS_INVALID:
    'The allowed-tools value must be text, such as tool names separated by spaces.',
  TOO_MANY_FILES: 'A skill can have at most 100 files.',
  TOTAL_TOO_LARGE: 'A skill version can hold at most 5 MiB of files.',
};

/** Subject-prefixed validation guidance templates (`{file}` replaced by file path) for per-file skill errors. */
export const SKILL_SUBJECT_FIELD_MESSAGES: Record<string, string> = {
  PATH_INVALID:
    "has a path the factory can't store. Use a relative path of at most 512 characters and 16 parts, " +
    'with forward slashes and no empty, "." or ".." parts, colons, backslashes or control characters.',
  PATH_DUPLICATE: 'has the same path as another file, ignoring case.',
  ENCODING_INVALID: 'must be UTF-8 text.',
  TEXT_INVALID: "isn't valid text: it holds control characters or broken Unicode.",
  BASE64_INVALID: "isn't valid base64.",
  FILE_TOO_LARGE: 'is larger than 256 KiB, the most SKILL.md can hold.',
};
