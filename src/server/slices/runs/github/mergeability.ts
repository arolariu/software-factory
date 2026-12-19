import { documentPaths } from '../instructions/document-contracts.js';
import { isProtectedPath } from '../instructions/phase-contract.js';
import type { ConflictStageRecord, GitHubPort, PullFile, PullInfo, RunRecord } from '../types.js';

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

const incompleteResolution = 'Cannot verify the changes to the protected plan directory. Check the branch and recheck the run.';
const editedPlan = 'The resolution changed protected plan or review files. Correct the branch and recheck the run.';

function paths(files: readonly PullFile[]): Set<string> {
  const result = new Set<string>();
  for (const { path, previousPath } of files) {
    result.add(path);
    if (previousPath !== null) result.add(previousPath);
  }
  return result;
}

/** GitHub exposes changed paths, not the conflicted index. Check only the protection we can prove. */
export async function resolutionPlanProblem(
  github: Pick<GitHubPort, 'compare' | 'compareAncestry'>, run: Pick<RunRecord, 'pull' | 'parentIssueNumber'>,
  baseSha: string | null, resultSha: string,
  observed?: { startSha: string; files: PullFile[] },
): Promise<string | null> {
  const startSha = run.pull?.headSha;
  if (!startSha) return incompleteResolution;
  if (startSha === resultSha) return null;
  const diff = observed?.startSha === startSha ? { complete: true, files: observed.files } : await github.compare(startSha, resultSha);
  if (!diff.complete) return incompleteResolution;
  const root = documentPaths(run.parentIssueNumber).directory;
  const touched = [...paths(diff.files)].filter((path) => isProtectedPath(root, path));
  if (!touched.length) return null;
  if (!baseSha) return incompleteResolution;

  // Only a new base change inherited verbatim may appear in the first-parent diff.
  const before = await github.compareAncestry(baseSha, startSha);
  if (before === 'ahead' || before === 'identical') return editedPlan;
  const after = await github.compareAncestry(baseSha, resultSha);
  if (!before || (after !== 'ahead' && after !== 'identical')) return incompleteResolution;
  const upstream = await github.compare(startSha, baseSha);
  const fromBase = await github.compare(baseSha, resultSha);
  if (!upstream.complete || !fromBase.complete) return incompleteResolution;
  const inherited = paths(upstream.files);
  const edited = paths(fromBase.files);
  if (touched.some((path) => !inherited.has(path) || edited.has(path))) return editedPlan;

  // Reverse GitHub's three-dot comparison: taking the base verbatim can still discard a PR edit.
  const branch = await github.compare(baseSha, startSha);
  if (!branch.complete) return incompleteResolution;
  const onPull = paths(branch.files);
  return touched.some((path) => onPull.has(path)) ? editedPlan : null;
}
