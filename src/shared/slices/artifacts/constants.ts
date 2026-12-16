/** Canonical Git branch prefix used for per-owner Software Factory artifact branches. */
export const ARTIFACT_BRANCH_PREFIX = 'software-factory-artifacts-';

/** Repository-relative path of the root artifact-branch manifest JSON document. */
export const ARTIFACT_MANIFEST_PATH = 'manifest.json';

/** Latest `manifest.json` schema version written on newly provisioned or upgraded artifact branches. */
export const ARTIFACT_MANIFEST_SCHEMA_VERSION = 2;

/** Maximum character length of a sanitized GitHub owner alias appended to {@link ARTIFACT_BRANCH_PREFIX}. */
export const ARTIFACT_OWNER_ALIAS_MAX_LENGTH = 39;

/** Unanchored regex body validating a sanitized lowercase owner alias without consecutive hyphens. */
export const ARTIFACT_OWNER_ALIAS_PATTERN = '(?!.*--)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?';

/** Repository-relative path of the committed JSON Schema artifact for work-item metadata records. */
export const WORK_ITEM_METADATA_SCHEMA_PATH = 'work-items/schema.json';

/** Repository-relative path of the committed JSON Schema artifact for run snapshot records. */
export const RUN_METADATA_SCHEMA_PATH = 'runs/schema.json';

/** Top-level namespace directories permitted on a Software Factory artifact branch. */
export const ARTIFACT_NAMESPACES = ['attachments', 'work-items', 'runs', 'jobs', 'workers'] as const;

/** Committed JSON Schema file paths managed alongside v2 branch metadata records. */
export const BRANCH_METADATA_SCHEMA_PATHS = [
  WORK_ITEM_METADATA_SCHEMA_PATH,
  RUN_METADATA_SCHEMA_PATH,
] as const;

/** Lifecycle states reported for a repository connection's artifact branch. */
export const ARTIFACT_BRANCH_STATES = [
  'pending',
  'provisioning',
  'ready',
  'drifted',
  'unavailable',
  'needs_recovery',
] as const;

/** Machine-readable reason codes explaining degraded, drifted, or unavailable artifact branches. */
export const ARTIFACT_BRANCH_REASONS = [
  'MISSING_WRITE_PERMISSION',
  'EMPTY_REPOSITORY',
  'RULESET_BLOCKED',
  'PLATFORM_UNSUPPORTED',
  'EXTERNAL_COMMITS_DETECTED',
  'FOREIGN_BRANCH_CONTENT',
  'BRANCH_DELETED',
  'OWNER_ALIAS_UNAVAILABLE',
  'PROVISIONING_UNCERTAIN',
] as const;

/** Source-control hosting providers recognized by the artifact-branch contract. */
export const ARTIFACT_PROVIDERS = ['github', 'azure_devops'] as const;

/** Maximum permitted raw image byte size (`10 MiB`) for a single uploaded work-item attachment. */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

/** Maximum number of attachments permitted inside a single work-item attachment batch. */
export const ATTACHMENT_MAX_COUNT = 10;

/** Repository-relative directory storing immutable uploaded image attachments. */
export const ATTACHMENT_DIRECTORY = 'attachments';

/** Maximum character length of a sanitized attachment display name. */
export const ATTACHMENT_MAX_DISPLAY_NAME = 120;

/** Supported raster image MIME types accepted for work-item attachments and visual evidence. */
export const ATTACHMENT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

/** Maximum UTF-8 byte length (`64 KiB`) of a serialized `work-items/<key>.json` metadata blob. */
export const WORK_ITEM_METADATA_MAX_BYTES = 64 * 1024;

/** Maximum UTF-8 byte length (`512 KiB`) of a serialized `runs/<runId>.json` snapshot blob. */
export const RUN_SNAPSHOT_MAX_BYTES = 512 * 1024;

/** Maximum trailing lifecycle activity entries retained inside a `RunBranchSnapshot`. */
export const RUN_SNAPSHOT_MAX_ACTIVITY = 100;

/** Maximum number of drifted job file diffs returned per paginated `/drift` response page. */
export const MAX_DRIFT_DIFF_FILES = 50;

/** Maximum character length of a formatted unified line-diff patch in `ArtifactBranchDriftFileDto`. */
export const MAX_DRIFT_PATCH_CHARS = 65_536;

/** Maximum character length of a file path in `ArtifactBranchDriftFileDto`. */
export const MAX_DRIFT_PATH_LENGTH = 512;

/** Maximum character length of a per-file YAML validation error in `ArtifactBranchDriftFileDto`. */
export const MAX_DRIFT_VALIDATION_ERROR_LENGTH = 1000;
