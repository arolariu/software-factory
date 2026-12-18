import type { AttachmentMimeType } from '../../../shared/slices/artifacts/attachments.js';

/** Candidate provider-reference sentinel recorded once a Git commit has been dispatched on GitHub. */
export const ARTIFACT_CANDIDATE_REF = 'candidate:artifact_write';

/** Maximum number of dispatch attempts allowed for an unsettled or failed `artifact_effects` row. */
export const MAX_EFFECT_ATTEMPTS = 3;

/** Hostname regex validating non-`localhost` FQDN repository hosts persisted in artifact stores. */
export const ARTIFACT_HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** Lowercase hexadecimal Git object digest pattern (`40..64` chars) accepted by SQLite stores. */
export const GIT_SHA_40_64_PATTERN = /^[0-9a-f]{40,64}$/;

/** Exact 40-character lowercase hexadecimal SHA-1 Git commit/blob digest pattern. */
export const GIT_SHA_40_PATTERN = /^[a-f0-9]{40}$/;

/** Exact 64-character lowercase hexadecimal SHA-256 content digest pattern. */
export const SHA256_HEX_64_PATTERN = /^[a-f0-9]{64}$/;

/** Maximum total decoded pixel count (`64 MP`) accepted during server-side image validation. */
export const MAX_IMAGE_PIXELS = 64 * 1024 * 1024;

/** Maximum concurrent `sharp` / streaming image validations permitted per Node process. */
export const MAX_CONCURRENT_IMAGE_VALIDATIONS = 2;

/** Bounded `zlib` chunk size (`64 KiB`) used while streaming PNG `IDAT` scanline verification. */
export const PNG_INFLATE_CHUNK_BYTES = 64 * 1024;

/** Maximum number of `ANMF` animation frames permitted in an animated WebP attachment. */
export const MAX_WEBP_ANIMATION_FRAMES = 1000;

/** Maximum directory-normalization iterations permitted before rejecting pathological URL paths. */
export const MAX_PATH_NORMALIZATION_PASSES = 64;

/** Maximum UTF-8 files included in a v1->v2 manifest-upgrading metadata outbox commit (`manifest.json` + 24 files). */
export const METADATA_MAX_FILES_V1 = 24;

/** Maximum UTF-8 files included in a v2 metadata outbox commit. */
export const METADATA_MAX_FILES_V2 = 25;

/** Maximum aggregate byte payload (`4 MiB`) committed in a single metadata outbox batch. */
export const METADATA_MAX_BATCH_BYTES = 4 * 1024 * 1024;

/** Byte budget reserved for `manifest.json` when upgrading a v1 artifact branch during metadata flush. */
export const METADATA_MANIFEST_RESERVE_BYTES = 8 * 1024;

/** Maximum distinct connections flushed per metadata outbox tick. */
export const METADATA_MAX_CONNECTIONS_PER_FLUSH = 5;

/** Default interval (`2s`) between metadata outbox flush ticks. */
export const DEFAULT_METADATA_OUTBOX_POLL_MS = 2_000;

/** Default artifact-branch poll interval (`30s`) while an authenticated portal session is active. */
export const DEFAULT_ACTIVE_BRANCH_POLL_MS = 30_000;

/** Default artifact-branch poll interval (`120s`) when no portal session is active. */
export const DEFAULT_IDLE_BRANCH_POLL_MS = 120_000;

/** Default low-cadence delay (`60s`) applied to non-urgent run snapshot outbox updates. */
export const DEFAULT_METADATA_LOW_CADENCE_MS = 60_000;

/** Base exponential backoff (`5s`) applied after a transient metadata outbox flush failure. */
export const METADATA_BASE_BACKOFF_MS = 5_000;

/** Maximum exponential backoff ceiling (`5m`) applied to deferred metadata outbox entries. */
export const METADATA_MAX_BACKOFF_MS = 5 * 60_000;

/** Maximum backoff exponent (`2^6`) used when computing metadata outbox retry delays. */
export const METADATA_MAX_BACKOFF_EXPONENT = 6;

/** Default bounded concurrency (`4`) when hydrating changed metadata blobs from GitHub. */
export const DEFAULT_METADATA_BLOB_CONCURRENCY = 4;

/** Maximum batch size in multiples of the active blob read limit. */
export const METADATA_WINDOW_MULTIPLIER = 4;

/** Default fallback device display name recorded in `WorkItemBranchMetadata` when blank. */
export const DEFAULT_DEVICE_FALLBACK_NAME = 'Software Factory';

/** Hexadecimal prefix length (`32` chars) of the SHA-256 `(runId, key)` digest in visual-evidence paths. */
export const VISUAL_EVIDENCE_DIGEST_HEX_LENGTH = 32;

/** File extensions mapped from validated `AttachmentMimeType` values for visual-evidence artifacts. */
export const VISUAL_EVIDENCE_EXTENSIONS: Readonly<Record<AttachmentMimeType, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
