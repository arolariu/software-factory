import { ApiFailure } from '../../../core/http/problems.js';
import { listTree, readBatch } from '../github-objects.js';
import { branchHead, branchRef, objectId } from './refs.js';
import type { LocalBinding } from './store.js';

export function informationSource(binding: LocalBinding, verifyBinding: () => void) {
  const blobs = new Map<string, Buffer>();
  async function preload(files: Parameters<typeof readBatch>[1], signal: AbortSignal) {
    verifyBinding();
    const data = await readBatch(binding.root, files, signal, binding.bare);
    verifyBinding();
    files.forEach((file, i) => blobs.set(file.blob, data[i]!));
  }
  return {
    preload,
    async pin(signal: AbortSignal) {
      signal.throwIfAborted();
      verifyBinding();
      const commit = await branchHead(binding, binding.targetBranch);
      verifyBinding();
      if (!commit) throw new ApiFailure('LOCAL_GIT_CHANGED');
      return { repositoryId: binding.repositoryId, ref: branchRef(binding.targetBranch), commit };
    },
    async list(pin: { commit: string }, signal: AbortSignal) {
      verifyBinding();
      if (!objectId.test(pin.commit)) throw new ApiFailure('INVALID_REQUEST');
      const files = await listTree(binding.root, pin.commit, signal, false, binding.bare);
      verifyBinding();
      return files;
    },
    async read(_pin: { commit: string }, file: { blob: string; size: number }, signal: AbortSignal) {
      signal.throwIfAborted();
      verifyBinding();
      if (!objectId.test(file.blob)) throw new ApiFailure('INVALID_REQUEST');
      if (!blobs.has(file.blob)) await preload([file], signal);
      return blobs.get(file.blob)!;
    },
  };
}
