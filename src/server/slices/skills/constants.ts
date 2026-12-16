/** Maximum HTTP request body byte size accepted on `POST /api/settings/skills` and `POST /api/settings/skills/:id/versions` (`8 MiB`). */
export const MAX_SKILL_BODY_BYTES = 8 * 1024 * 1024;

/** Anchored regex pattern matching positive integer `:version` route parameters (`1..999999999`). */
export const SKILL_VERSION_PARAM_PATTERN = '^[1-9][0-9]{0,8}$';

/** Default page size when `limit` is omitted on `GET /api/settings/skills`. */
export const DEFAULT_SKILL_PAGE_LIMIT = 50;

/** Maximum page size enforced on `GET /api/settings/skills`. */
export const MAX_SKILL_PAGE_LIMIT = 100;

/** Default timeout in milliseconds for AI `SKILL.md` proposal generation. */
export const DEFAULT_SKILL_GENERATION_TIMEOUT_MS = 65_000;

/** Maximum shutdown wait in milliseconds when stopping a Copilot generation runtime. */
export const MAX_SKILL_GENERATION_STOP_TIMEOUT_MS = 20_000;

/** Top-level YAML frontmatter keys recognized by the `SKILL.md` parser. */
export const RECOGNIZED_SKILL_FRONTMATTER_KEYS = [
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
] as const;

/** Frontmatter keys restricted to plain/quoted/block scalar strings (never maps). */
export const SCALAR_ONLY_SKILL_KEYS = ['license', 'compatibility'] as const;

/** OS and VCS clutter entries ignored when loading bundled skills from disk. */
export const IGNORED_BUILT_IN_SKILL_ENTRIES = [
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '__MACOSX',
  '.git',
] as const;

/** Canonical bundled Open Plugin packages and their embedded skill directory names. */
export const CANONICAL_BUILT_IN_SKILL_PACKAGES = [
  { packageName: 'factory-planner', skillNames: ['factory-planner'] },
  {
    packageName: 'factory-implementer',
    skillNames: ['factory-implementer', 'factory-visual-evidence'],
  },
  { packageName: 'factory-reviewer', skillNames: ['factory-reviewer'] },
  { packageName: 'factory-merger', skillNames: ['factory-merger'] },
] as const;
