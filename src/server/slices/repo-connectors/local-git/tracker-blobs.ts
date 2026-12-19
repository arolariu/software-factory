import { RUN_SNAPSHOT_MAX_BYTES } from '../../../../shared/slices/artifacts/constants.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { gitBytes, LocalGitFailure } from './git.js';
import { type GitRoot, objectId } from './refs.js';
import { checkRepository } from './repository.js';

const frameOverhead = 64;

export async function readBlobGroup(repo: GitRoot, ids: readonly string[], signal?: AbortSignal): Promise<Buffer[]> {
  if (ids.length < 1 || ids.length > 4 || !ids.every(id => objectId.test(id))) throw new ApiFailure('INVALID_REQUEST');
  checkRepository(repo);
  const options = signal ? { signal } : {};
  if (ids.length === 1) {
    return [await gitBytes(repo.root, ['cat-file', 'blob', ids[0]!], { ...options, limit: RUN_SNAPSHOT_MAX_BYTES })];
  }
  const output = await gitBytes(repo.root, ['cat-file', '--batch'], {
    ...options, input: `${ids.join('\n')}\n`, limit: ids.length * (RUN_SNAPSHOT_MAX_BYTES + frameOverhead),
  });
  // Only the header is line-oriented. A blob can contain arbitrary bytes, including LF.
  const blobs: Buffer[] = [];
  let offset = 0;
  for (const id of ids) {
    const newline = output.indexOf(10, offset);
    if (newline < 0 || newline - offset >= frameOverhead) throw new LocalGitFailure(undefined);
    const header = /^([0-9a-f]{40}) blob (0|[1-9][0-9]*)$/.exec(output.toString('latin1', offset, newline));
    if (!header || header[1] !== id) throw new LocalGitFailure(undefined);
    const size = Number(header[2]);
    const end = newline + 1 + size;
    if (size > RUN_SNAPSHOT_MAX_BYTES || output[end] !== 10) throw new LocalGitFailure(undefined);
    blobs.push(output.subarray(newline + 1, end));
    offset = end + 1;
  }
  if (offset !== output.length) throw new LocalGitFailure(undefined);
  return blobs;
}
