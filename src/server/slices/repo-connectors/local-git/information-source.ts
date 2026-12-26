import { isUtf8 } from 'node:buffer';
import { ApiFailure } from '../../../core/http/problems.js';
import { gitBytes } from './git.js';
import { branchHead, branchRef, objectId } from './refs.js';
import { checkRepository } from './repository.js';
import { parseTree } from './source.js';
import type { LocalBinding } from './store.js';

export function informationSource(binding: LocalBinding) {
  return {
    async pin(signal: AbortSignal) {
      signal.throwIfAborted();
      const commit = await branchHead(binding, binding.targetBranch);
      if (!commit) throw new ApiFailure('LOCAL_GIT_CHANGED');
      return { repositoryId: binding.repositoryId, ref: branchRef(binding.targetBranch), commit };
    },
    async list(pin: { commit: string }, signal: AbortSignal) {
      checkRepository(binding);
      if (!objectId.test(pin.commit)) throw new ApiFailure('INVALID_REQUEST');
      const tree = await gitBytes(binding.root, ['ls-tree', '-rlz', pin.commit], { signal, limit: 16 * 1024 * 1024 });
      if (!isUtf8(tree)) throw new ApiFailure('LOCAL_GIT_UNSAFE');
      return tree.toString().split('\0').flatMap(line => {
        const entry = parseTree(line);
        return entry ? [{ blob: entry.sha, size: entry.size, path: entry.path }] : [];
      });
    },
    async read(_pin: { commit: string }, file: { blob: string; size: number }, signal: AbortSignal) {
      checkRepository(binding);
      if (!objectId.test(file.blob)) throw new ApiFailure('INVALID_REQUEST');
      return gitBytes(binding.root, ['cat-file', 'blob', file.blob], { signal, limit: Math.max(1, file.size) });
    },
  };
}
