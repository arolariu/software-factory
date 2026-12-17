import type { ConflictStageRecord, PullInfo } from '../types.js';

export type PullMergeability = 'clean' | 'conflicted' | 'indeterminate';

/** Classifies a pull request's GitHub `mergeable`/`mergeableState` into `clean`, `conflicted`, or `indeterminate`. */
export function classifyMergeability(pull: Pick<PullInfo, 'mergeable' | 'mergeableState'>): PullMergeability {
  if (pull.mergeable === false || pull.mergeableState === 'dirty') return 'conflicted';
  if (pull.mergeable === true) return 'clean';
  return 'indeterminate';
}

/** Returns `true` when `stage` conflict-resolution evidence still matches `pull`'s base and head SHAs. */
export function conflictEvidenceCurrent(
  pull: Pick<PullInfo, 'headSha' | 'baseSha' | 'mergeCommitSha'>,
  stage: Pick<ConflictStageRecord, 'expectedHeadSha' | 'testMergeBaseSha' | 'testMergeSha'>,
): boolean {
  if (pull.headSha !== stage.expectedHeadSha) return false;
  if (stage.testMergeBaseSha === null && stage.testMergeSha === null) return true;
  return stage.testMergeBaseSha !== null && stage.testMergeSha !== null &&
    pull.baseSha === stage.testMergeBaseSha && pull.mergeCommitSha === stage.testMergeSha;
}
