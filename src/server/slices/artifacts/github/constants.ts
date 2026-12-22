import { opaqueIdSegment } from '../../../../shared/core/opaque-id.js';
import { JOB_RUN_YAML_MAX_BYTES } from '../../../../shared/slices/jobs/yaml-schema.js';
import {
  MAX_DRIFT_DIFF_FILES as SHARED_MAX_DRIFT_DIFF_FILES,
  MAX_DRIFT_PATCH_CHARS,
  RUN_SNAPSHOT_MAX_BYTES,
} from '../../../../shared/slices/artifacts/constants.js';

/** Maximum UTF-8 byte length (`64 KiB`) accepted when reading `manifest.json` from GitHub. */
export const MANIFEST_MAX_BYTES = 64 * 1024;

/** Maximum byte ceiling used when constructing inspection GitHub clients (`max(manifest, jobRun, runSnapshot)`). */
export const INSPECT_MAX_BYTES = Math.max(MANIFEST_MAX_BYTES, JOB_RUN_YAML_MAX_BYTES, RUN_SNAPSHOT_MAX_BYTES);

/** Maximum ahead commits inspected along an owner-verified fast-forward chain. */
export const MAX_FAST_FORWARD_COMMITS = 50;

/** Exclusive file-change count ceiling (`300`) before GitHub `/compare` file lists are treated as truncated. */
export const MAX_FAST_FORWARD_FILES = 300;

/** Maximum total commits allowed on a non-owner-signed metadata-only fast-forward chain. */
export const MAX_COMPARE_COMMITS = 250;

/** Maximum additions + deletions permitted in a single `putMetadataBatch` GraphQL commit. */
export const MAX_METADATA_BATCH_FILES = 25;

/** Maximum total addition bytes (`4 MiB`) permitted in a single `putMetadataBatch` GraphQL commit. */
export const MAX_METADATA_BATCH_BYTES = 4 * 1024 * 1024;

/** Maximum CAS retry attempts on `createCommitOnBranch` `422` stale-head conflicts. */
export const MAX_CAS_ATTEMPTS = 3;

/** Anchored regex validating canonical `attachments/<uuid>.<ext>` paths during metadata-only fast-forward checks. */
export const SAFE_ATTACHMENT_PATH =
  /^attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|gif|webp)$/u;

/** Read-only compatibility for immutable metadata published before v54. */
export const LEGACY_WORKER_METADATA_PATH = new RegExp(`^workers/${opaqueIdSegment}/meta-[1-9][0-9]*\\.json$`, 'u');

/** Maximum drifted job files returned per page by `getDriftDiff`. */
export const MAX_DRIFT_DIFF_FILES = SHARED_MAX_DRIFT_DIFF_FILES;

/** Maximum line count passed to `formatLineDiff` when generating drift patches. */
export const MAX_DRIFT_LINE_DIFF_LINES = 2000;

/** Maximum character length passed to `formatLineDiff` when generating drift patches. */
export const MAX_DRIFT_LINE_DIFF_CHARS = MAX_DRIFT_PATCH_CHARS;

/** Maximum directory depth traversed during non-recursive namespace tree fallback walks. */
export const MAX_SUBTREE_DEPTH = 8;

/** Maximum tree objects fetched during non-recursive namespace tree fallback walks. */
export const MAX_SUBTREE_NODES = 500;

/** Maximum blob entries collected during non-recursive namespace tree fallback walks. */
export const MAX_SUBTREE_ENTRIES = 10_000;

/** TTL (`15m`) for cached repository metadata (`id`, `permissions.push`, `default_branch`, `node_id`) on ETag hits. */
export const REPO_VERIFY_CACHE_TTL_MS = 15 * 60_000;

/** Maximum entries retained in the per-service verified-repository LRU map. */
export const MAX_VERIFIED_REPO_CACHE_ENTRIES = 256;

/** Allowed top-level directory entries in a valid Software Factory artifact-branch root tree. */
export const ALLOWED_ARTIFACT_ROOT_TREES: ReadonlySet<string> = new Set([
  'attachments',
  'work-items',
  'runs',
  'jobs',
  'workers',
]);

/** Maximum parent-commit hops walked before falling back to `compare(defaultBranch, headSha)` orphan verification. */
export const MAX_ORPHAN_WALK_DEPTH = 20;

/** Allowed GitHub.com and GitHub Enterprise Cloud (`*.ghe.com`) hostnames for artifact-branch operations. */
export const GITHUB_ARTIFACT_HOST_PATTERN =
  /^(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/;

/** GitHub web-flow committer login trusted when paired with a verified signature and matching author ID. */
export const WEB_FLOW_COMMITTER_LOGIN = 'web-flow';

/** Fallback commit headline used when a caller passes a whitespace-only first line to `createCommitOnBranch`. */
export const DEFAULT_COMMIT_HEADLINE = 'Update Software Factory artifacts';

/** Canonical Git commit message written on the initial orphan root commit of an artifact branch. */
export const INIT_BRANCH_COMMIT_MESSAGE = 'Initialize Software Factory artifact branch';

/** Maximum ETag header length retained from GitHub REST responses. */
export const MAX_ETAG_LENGTH = 512;
