import type { PullInfo } from '../types.js';

export type PullMergeability = 'clean' | 'conflicted' | 'indeterminate';

export function classifyMergeability(pull: Pick<PullInfo, 'mergeable' | 'mergeableState'>): PullMergeability {
  if (pull.mergeable === false || pull.mergeableState === 'dirty') return 'conflicted';
  if (pull.mergeable === true) return 'clean';
  return 'indeterminate';
}
