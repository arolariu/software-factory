/** Duration of one minute in milliseconds (`60s`). */
export const MINUTE_MS = 60_000;

/** Maximum cron schedule lookahead window in minutes (`366` days). */
export const MAX_LOOKAHEAD_MINUTES = 60 * 24 * 366;

/** Minute offsets inspected backwards to deduplicate DST fall-back repeated wall-clock times. */
export const FALLBACK_LOOKBACK_MINUTES = [30, 60, 90, 120] as const;

/** Maximum cached `Intl.DateTimeFormat` instances retained for IANA timezone formatting. */
export const MAX_CRON_FORMATTER_CACHE_SIZE = 64;

/** Anchored pattern validating canonical IANA timezone identifiers (e.g. `UTC`, `Europe/Bucharest`). */
export const IANA_TIMEZONE_PATTERN = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;

/** Anchored ASCII digits-only pattern for strict cron field integer parsing. */
export const DIGITS_PATTERN = /^\d+$/;

/** Abbreviated English weekday names (`Sun`..`Sat`) indexed `0..6`. */
export const CRON_DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** Abbreviated English month names (`Jan`..`Dec`) indexed `0..11`. */
export const CRON_MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** Maximum UTF-8 byte length (`64 KiB`) for `job.yaml` and `versions/vN.yaml` documents. */
export const JOB_YAML_MAX_BYTES = 65_536;

/** Maximum UTF-8 byte length (`128 KiB`) for `runs/<runKey>.yaml` documents. */
export const JOB_RUN_YAML_MAX_BYTES = 131_072;

/** Maximum UTF-8 byte length (`48 KiB`) for Markdown job instructions. */
export const JOB_INSTRUCTIONS_MAX_BYTES = 49_152;

/** Maximum UTF-8 byte length (`48 KiB`) for a job run's Markdown report output. */
export const JOB_REPORT_MAX_BYTES = 49_152;

/** Maximum UTF-8 byte length (`16 KiB`) for a single staged draft body in a job run. */
export const JOB_DRAFT_BODY_MAX_BYTES = 16_384;

/** Maximum number of staged drafts permitted per job run (`10`). */
export const JOB_MAX_DRAFTS_PER_RUN = 10;

/** Anchored slug pattern (`1..63` lowercase alphanumeric/hyphen characters) for job identifiers. */
export const JOB_ID_PATTERN = '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$';

/** Anchored pattern for scheduled (`sched-YYYYMMDDTHHMMZ`) or manual (`manual-YYYYMMDDTHHMMSSZ-<hex>`) run keys. */
export const RUN_KEY_PATTERN = '^(?:sched-\\d{8}T\\d{4}Z|manual-\\d{8}T\\d{6}Z-[0-9a-f]{6,16})$';

/** Anchored pattern for draft identifiers inside a job run (`1..64` alphanumeric/underscore/hyphen characters). */
export const JOB_DRAFT_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$';

/** Anchored pattern for Software Factory instance identifiers claiming job leases or draft publications. */
export const JOB_INSTANCE_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$';

/** Supported execution runtimes for scheduled jobs. */
export const JOB_RUNTIMES = ['factory_managed', 'github_managed'] as const;
export type JobRuntime = (typeof JOB_RUNTIMES)[number];

/** Supported model reasoning-effort tiers for scheduled jobs. */
export const JOB_REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof JOB_REASONING_EFFORTS)[number];

/** Supported output policies for scheduled jobs. */
export const JOB_OUTPUT_POLICIES = ['report_only', 'draft_issues', 'draft_pr'] as const;
export type OutputPolicy = (typeof JOB_OUTPUT_POLICIES)[number];

/** Lifecycle statuses stored in `job.yaml` documents on the artifact branch. */
export const JOB_STATUSES = ['active', 'paused', 'deleted'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** Lifecycle outcomes stored in `runs/<runKey>.yaml` documents. */
export const JOB_RUN_OUTCOMES = ['running', 'succeeded', 'needs_decision', 'failed'] as const;
export type ExecutionOutcome = (typeof JOB_RUN_OUTCOMES)[number];

/** Trigger sources for scheduled job executions. */
export const JOB_RUN_TRIGGERS = ['schedule', 'manual'] as const;

/** Supported staged draft kinds produced by scheduled job executions. */
export const JOB_DRAFT_KINDS = ['issue', 'pr'] as const;

/** Publication statuses for staged drafts inside a job execution. */
export const JOB_DRAFT_STATUSES = ['pending', 'publishing', 'published', 'discarded'] as const;

/** Regex source fragments matching private keys, GitHub tokens, and JWTs forbidden in job YAML artifacts. */
export const FORBIDDEN_SECRET_PATTERNS = [
  '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----',
  '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----',
  '(?<![A-Za-z0-9_])(?:(?:ghp|gho|ghu|ghs|ghr)|github_pat)_[A-Za-z0-9_]{6,255}\\b',
  '(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,}\\.[A-Za-z0-9_-]{6,}\\.[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])',
] as const;
