/** Minimum age (4 minutes) before a background `POST /api/access-checks` re-verifies a connection. */
export const RECENT_ACCESS_CHECK_MS = 4 * 60_000;

/** Maximum paginated provider pages fetched per list call before failing with `ACCESS_UNVERIFIED`. */
export const PROVIDER_MAX_PAGES = 20;

/** Per-request AbortSignal timeout (10 seconds) for upstream GitHub and Azure DevOps HTTP calls. */
export const PROVIDER_REQUEST_TIMEOUT_MS = 10_000;

/** Page size requested on paginated GitHub REST list endpoints. */
export const GITHUB_PAGE_SIZE = 100;

/** Default GitHub.com REST API origin. */
export const GITHUB_DOTCOM_API_ORIGIN = 'https://api.github.com' as const;

/** Azure DevOps REST API origin. */
export const AZURE_DEVOPS_API_ORIGIN = 'https://dev.azure.com' as const;

/** Azure DevOps REST API query version parameter for work items and pull requests. */
export const AZURE_DEVOPS_API_VERSION = 'api-version=7.1' as const;

/** Azure DevOps preview REST API query version parameter for work item comments. */
export const AZURE_DEVOPS_COMMENTS_API_VERSION = 'api-version=7.1-preview.4' as const;

/** Page size requested on paginated Azure DevOps WIQL and pull request reads. */
export const AZURE_DEVOPS_PAGE_SIZE = 100;

/** Cached snapshot freshness window (15 minutes) before requiring re-verification (`ACCESS_UNVERIFIED`). */
export const SNAPSHOT_FRESHNESS_WINDOW_MS = 900_000;
export const SNAPSHOT_REFRESH_AFTER_MS = 300_000;

/** Default cooldown (60 seconds) between automatic recovery Sync attempts on unavailable snapshots. */
export const DEFAULT_AUTO_SYNC_COOLDOWN_MS = 60_000;

/** Default page size string applied when snapshot or comment `limit` is omitted. */
export const DEFAULT_SNAPSHOT_PAGE_LIMIT = '50' as const;

/** Reason code logged when an unavailable snapshot triggers automatic background Sync. */
export const AUTOMATIC_SYNC_REASON = 'unavailable' as const;

/** Provider data sources refreshed during a repository Sync job. */
export const REPOSITORY_SYNC_CATALOG = ['work_items', 'pull_requests'] as const;

/** Static operation source entry reported for `sessions` on repository Sync receipts. */
export const SESSIONS_UNAVAILABLE_SOURCE = { name: 'sessions', state: 'unavailable' } as const;

/** Default and hard ceiling deadline (60 seconds) for GitHub documentation tree/blob indexing. */
export const DOC_MAX_DEADLINE_MS = 60_000;

/** Default deadline (10 seconds) configured when composing the portal documentation indexer. */
export const PORTAL_DOC_DEADLINE_MS = 10_000;

/** Hard maximum number of documentation files indexed from a repository tree. */
export const DOC_MAX_FILES = 250;

/** Hard maximum byte size (256 KiB) of a single documentation blob eligible for indexing. */
export const DOC_MAX_FILE_BYTES = 256 * 1024;

/** Hard maximum aggregate blob bytes (2 MiB) decoded across a repository documentation index. */
export const DOC_MAX_TOTAL_BYTES = 2 * 1024 * 1024;

/** Maximum directory recursion depth under `docs/`, `adr/`, and `adrs/`. */
export const DOC_MAX_DEPTH = 8;

/** Hard maximum Git tree entries inspected across all traversed documentation directories. */
export const DOC_MAX_TREE_ENTRIES = 2_000;

/** Hard maximum GitHub API requests issued during a single documentation index pass. */
export const DOC_MAX_REQUESTS = 512;

/** Hard maximum byte size (2 MiB) accepted from any single GitHub API response body. */
export const DOC_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** Hard maximum cumulative network bytes (8 MiB) read across one documentation index pass. */
export const DOC_MAX_NETWORK_BYTES = 8 * 1024 * 1024;

/** Maximum UTF-16 characters retained per indexed documentation excerpt. */
export const DOC_MAX_EXCERPT_CHARACTERS = 8_000;

/** Maximum cached `(connection, repository, host, ref)` documentation entries retained in memory. */
export const DOC_CACHE_MAX_ENTRIES = 32;

/** Number of leading lines scanned when extracting a Markdown, AsciiDoc, or reStructuredText heading. */
export const DOC_HEADING_SCAN_LINES = 40;

/** Maximum character length retained for an extracted documentation heading. */
export const DOC_HEADING_MAX_LENGTH = 500;

/** Default maximum documentation excerpts selected for a drafting prompt. */
export const DOC_SELECTION_DEFAULT_MAX_FILES = 5;

/** Default aggregate character budget across selected documentation excerpts. */
export const DOC_SELECTION_DEFAULT_MAX_CHARACTERS = 10_000;

/** Default per-file character cap when selecting documentation excerpts. */
export const DOC_SELECTION_DEFAULT_MAX_EXCERPT_CHARACTERS = 2_500;

/** Relevance weight awarded when a query token matches a documentation file path. */
export const DOC_PATH_TOKEN_SCORE = 8;

/** Relevance weight awarded when a query token matches a documentation heading title. */
export const DOC_TITLE_TOKEN_SCORE = 6;

/** Relevance weight awarded when a query token matches a documentation body excerpt. */
export const DOC_BODY_TOKEN_SCORE = 1;

/** Common English stop words excluded when tokenizing documentation selection queries. */
export const DOC_STOP_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
]);
