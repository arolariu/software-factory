import type { ConflictStageRecord, PullInfo } from '../types.js';

export type PullMergeability = 'clean' | 'conflicted' | 'indeterminate';

export function classifyMergeability(pull: Pick<PullInfo, 'mergeable' | 'mergeableState'>): PullMergeability {
  if (pull.mergeable === false || pull.mergeableState === 'dirty') return 'conflicted';
  if (pull.mergeable === true) return 'clean';
  return 'indeterminate';
}

export function conflictEvidenceCurrent(
  pull: Pick<PullInfo, 'headSha' | 'baseSha' | 'mergeCommitSha'>,
  stage: Pick<ConflictStageRecord, 'expectedHeadSha' | 'testMergeBaseSha' | 'testMergeSha'>,
): boolean {
  if (pull.headSha !== stage.expectedHeadSha) return false;
  if (stage.testMergeBaseSha === null && stage.testMergeSha === null) return true;
  return stage.testMergeBaseSha !== null && stage.testMergeSha !== null &&
    pull.baseSha === stage.testMergeBaseSha && pull.mergeCommitSha === stage.testMergeSha;
}
