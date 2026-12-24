import { LocalPull } from '../../../../shared/slices/artifacts/local-records.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { runBranchName } from '../../runs/module.js';
import { gitText, LocalGitFailure } from './git.js';
import { assertUnoccupied, branchHead, isAncestor, objectId } from './refs.js';
import { createLocalSource } from './source.js';
import type { LocalBinding } from './store.js';
import { jsonEntry, readRecord, type LocalTracker } from './tracker.js';

interface MergeCandidate {
  runRef: string;
  headSha: string;
  targetRef: string;
  baseSha: string;
  epoch: number;
}

export async function mergeTree(binding: LocalBinding, base: string, head: string) {
  if (!objectId.test(base) || !objectId.test(head)) throw new ApiFailure('INVALID_REQUEST');
  try {
    const tree = await gitText(binding.root, ['merge-tree', '--write-tree', base, head]);
    if (!objectId.test(tree)) throw new ApiFailure('LOCAL_GIT_UNAVAILABLE');
    return tree;
  } catch (error) {
    if (error instanceof LocalGitFailure && error.exitCode === 1) {
      // merge-tree also returns 1 for a missing input, which is not a resolvable conflict.
      const source = createLocalSource(binding);
      if (await source.hasCommit(base) && await source.hasCommit(head)) return null;
    }
    throw error;
  }
}

export function createLocalMerger(
  binding: LocalBinding, tracker: LocalTracker, runId: string, epoch: number, key: string,
) {
  const path = `pull-requests/${key}.json`;
  const source = createLocalSource(binding);
  async function record(head: string, candidate: MergeCandidate, pinned = true) {
    if (candidate.epoch !== epoch) throw new ApiFailure('RUN_STATE_CHANGED');
    const pr = await readRecord(binding, head, path, LocalPull);
    if (pr.key !== key || pr.runId !== runId || pr.headRef !== runBranchName(Number(pr.issueKey), runId) ||
      pr.baseRef !== binding.targetBranch || pr.baseRef !== candidate.targetRef || pr.headRef !== candidate.runRef ||
      pr.headSha !== candidate.headSha || pr.state === 'closed' ||
      (pinned && (pr.reviewedHead !== candidate.headSha || pr.reviewedBase !== candidate.baseSha))) {
      throw new ApiFailure('PULL_HEAD_CHANGED');
    }
    return pr;
  }
  function refs({ runRef, targetRef, headSha, baseSha }: MergeCandidate) {
    return [{ ref: runRef, expected: headSha }, { ref: targetRef, expected: baseSha }];
  }
  async function verify(candidate: MergeCandidate) {
    const { baseSha, headSha } = candidate;
    for (const { ref, expected } of refs(candidate)) {
      if (await branchHead(binding, ref) !== expected) throw new ApiFailure('PULL_HEAD_CHANGED');
    }
    if (!(await source.compare(baseSha, headSha)).complete) throw new ApiFailure('ACTION_UNAVAILABLE');
  }
  function integrated(pr: LocalPull, sha: string) {
    return jsonEntry(path, { ...pr, draft: false, state: 'merged', mergedSha: sha });
  }
  return {
    async pin(candidate: MergeCandidate) {
      const { baseSha, headSha } = candidate;
      await tracker.write(`review:${runId}:${epoch}:${baseSha}:${headSha}`, candidate, async (old) => {
        const pr = await record(old, candidate, false);
        if (pr.state !== 'open') throw new ApiFailure('ACTION_UNAVAILABLE');
        await verify(candidate);
        return { entries: [jsonEntry(path, { ...pr, baseSha, reviewedBase: baseSha, reviewedHead: headSha })],
          value: headSha, refs: refs(candidate) };
      });
    },
    async merge(candidate: MergeCandidate, requestId: string) {
      const { targetRef, baseSha, runRef, headSha } = candidate;
      const result = await tracker.write(`merge:${runId}:${requestId}`, candidate, async (old) => {
        const pr = await record(old, candidate);
        if (pr.state !== 'open') throw new ApiFailure('ACTION_UNAVAILABLE');
        await verify(candidate);
        await assertUnoccupied(binding, [targetRef, binding.artifactBranch]);
        const tree = await mergeTree(binding, baseSha, headSha);
        if (!tree || await isAncestor(binding, headSha, baseSha)) throw new ApiFailure('ACTION_UNAVAILABLE');
        const sha = await gitText(binding.root, ['commit-tree', tree, '-p', baseSha, '-p', headSha,
          '-m', `Merge reviewed Software Factory change ${key}`]);
        return { entries: [integrated(pr, sha)], value: sha, refs: [
          { ref: runRef, expected: headSha }, { ref: targetRef, expected: baseSha, next: sha },
        ] };
      });
      return { sha: result.value };
    },
    async observeIntegration(candidate: MergeCandidate): Promise<'merged' | 'open' | 'unknown'> {
      const pr = await record(await tracker.currentHead(), candidate);
      const target = await branchHead(binding, candidate.targetRef);
      if (!target || !await source.hasCommit(candidate.headSha)) return 'unknown';
      if (pr.state === 'merged') {
        if (!pr.mergedSha || !await isAncestor(binding, candidate.headSha, pr.mergedSha) ||
          !await isAncestor(binding, pr.mergedSha, target)) throw new ApiFailure('LOCAL_GIT_DRIFT');
        return 'merged';
      }
      if (!await isAncestor(binding, candidate.headSha, target)) {
        return await branchHead(binding, candidate.runRef) === candidate.headSha ? 'open' : 'unknown';
      }
      await tracker.write(`integrated:${runId}:${epoch}:${target}`, candidate, async (old) => ({
        entries: [integrated(await record(old, candidate), target)], value: target,
        refs: [{ ref: candidate.targetRef, expected: target }],
      }));
      return 'merged';
    },
  };
}
