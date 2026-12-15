import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { ApiDto } from '../../shared/api/schemas.js';
import { sha256Hex } from '../digest.js';
import { ApiFailure } from '../http/problems.js';
import { isSafeRepoRelativePath } from '../instructions/primitives.js';
import type { PullFile, PullInfo } from './types.js';

type Evidence = ApiDto<'runPullFile'>['source'];
const maxBytes = 256 * 1024;
export const maxLiveFiles = 100;

export function baseSnapshotFor(pull: PullInfo): string {
  return sha256Hex(JSON.stringify([pull.baseRef, pull.baseSha]));
}

export function fileIdFor(pull: PullInfo, file: PullFile): string {
  return sha256Hex(JSON.stringify([pull.number, pull.baseRef, pull.baseSha, pull.headSha, file.path, file.previousPath]));
}

export function reviewedFile<T extends PullFile>(pull: PullInfo, files: readonly T[], fileId: string): T {
  const page = files.slice(0, maxLiveFiles);
  const file = page.find((entry) => fileIdFor(pull, entry) === fileId);
  if (!file || !isSafeRepoRelativePath(file.path) || file.path.split('/').includes('') ||
      page.some((other) => other !== file && other.path === file.path)) throw new ApiFailure('NOT_FOUND');
  return file;
}

export function previewBytes(bytes: Buffer): Evidence {
  if (bytes.length > maxBytes) return { state: 'too_large' };
  if (bytes.includes(0) || !isUtf8(bytes)) return { state: 'binary' };
  return { state: 'text', text: bytes.toString('utf8') };
}

export function previewPatch(patch?: string): Evidence {
  if (patch === undefined || !patch.isWellFormed()) return { state: 'unavailable' };
  if (Buffer.byteLength(patch) > maxBytes) return { state: 'too_large' };
  return previewBytes(Buffer.from(patch));
}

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
