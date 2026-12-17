import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { RunPullFileDto } from '../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { MAX_LIVE_PULL_FILES, MAX_PULL_FILE_PREVIEW_BYTES } from './constants.js';
import { isSafeRepoRelativePath } from './instructions/primitives.js';
import type { PullFile, PullInfo } from './types.js';

type Evidence = RunPullFileDto['source'];
const maxBytes = MAX_PULL_FILE_PREVIEW_BYTES;
/** Backward-compatible camelCase alias for {@link MAX_LIVE_PULL_FILES}. */
export const maxLiveFiles = MAX_LIVE_PULL_FILES;

/** Computes the opaque SHA-256 snapshot digest binding a PR's `baseRef` and `baseSha`. */
export function baseSnapshotFor(pull: PullInfo): string {
  return sha256Hex(JSON.stringify([pull.baseRef, pull.baseSha]));
}

/** Computes the opaque SHA-256 file identifier binding `file` to `pull`'s base and head SHAs. */
export function fileIdFor(pull: PullInfo, file: PullFile): string {
  return sha256Hex(JSON.stringify([pull.number, pull.baseRef, pull.baseSha, pull.headSha, file.path, file.previousPath]));
}

/** Resolves a verified pull-request file entry by `fileId` within the first `maxLiveFiles` items. */
export function reviewedFile<T extends PullFile>(pull: PullInfo, files: readonly T[], fileId: string): T {
  const page = files.slice(0, maxLiveFiles);
  const file = page.find((entry) => fileIdFor(pull, entry) === fileId);
  if (!file || !isSafeRepoRelativePath(file.path) || file.path.split('/').includes('') ||
      page.some((other) => other !== file && other.path === file.path)) throw new ApiFailure('NOT_FOUND');
  return file;
}

/** Classifies raw file bytes into bounded UTF-8 `text`, `binary`, or `too_large` preview content. */
export function previewBytes(bytes: Buffer): Evidence {
  if (bytes.length > maxBytes) return { state: 'too_large' };
  if (bytes.includes(0) || !isUtf8(bytes)) return { state: 'binary' };
  return { state: 'text', text: bytes.toString('utf8') };
}

/** Classifies a unified diff patch string into bounded preview content. */
export function previewPatch(patch?: string): Evidence {
  if (patch === undefined || !patch.isWellFormed()) return { state: 'unavailable' };
  if (Buffer.byteLength(patch) > maxBytes) return { state: 'too_large' };
  return previewBytes(Buffer.from(patch));
}

/** Verifies a base64-encoded Git blob against its expected `sha` and `size` before previewing. */
export function previewBlob(sha: string, size: number, encoding: string, raw: string): Evidence {
  if (size > maxBytes) return { state: 'too_large' };
  if (encoding !== 'base64') return { state: 'unavailable' };
  const encoded = raw.replace(/[\r\n]/g, '');
  if (encoded.length !== Math.ceil(size / 3) * 4) return { state: 'unavailable' };
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== size || bytes.toString('base64') !== encoded) return { state: 'unavailable' };
  // Contents may resolve a symlink. Only the listed Git blob itself is evidence.
  const hash = createHash(sha.length === 40 ? 'sha1' : 'sha256').update(`blob ${size}\0`).update(bytes).digest('hex');
  return hash === sha ? previewBytes(bytes) : { state: 'unavailable' };
}
