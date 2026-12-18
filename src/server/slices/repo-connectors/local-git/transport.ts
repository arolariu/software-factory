import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LocalPull } from '../../../../shared/slices/artifacts/local-records.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { documentPaths, runBranchName } from '../../runs/module.js';
import type { LocalGitTransport, RunRecord } from '../../runs/types.js';
import { gitText } from './git.js';
import { branchHead, branchRef, isAncestor, objectId } from './refs.js';
import { checkLocalConfig, checkRepository } from './repository.js';
import type { LocalBinding } from './store.js';
import { jsonEntry, readRecord, type LocalTracker } from './tracker.js';

/** The host chooses both ends of every transfer. No reusable local path is a Git credential. */
export function localTransport(binding: LocalBinding, tracker: LocalTracker, run: RunRecord): LocalGitTransport {
  const runRef = runBranchName(run.parentIssueNumber, run.id);
  const baseRef = binding.targetBranch;
  const assertRef = (ref: string) => {
    if (ref !== baseRef && ref !== runRef) throw new ApiFailure('ACCESS_DENIED');
    checkRepository(binding);
  };
  async function checkClone(dir: string) {
    const gitDir = join(dir, '.git');
    if (realpathSync.native(dir) !== dir || realpathSync.native(gitDir) !== gitDir ||
      !lstatSync(gitDir).isDirectory() || !lstatSync(join(gitDir, 'config')).isFile()) {
      throw new ApiFailure('LOCAL_GIT_UNSAFE');
    }
    await checkLocalConfig(dir, 'clone');
  }
  return {
    async head(ref) {
      assertRef(ref);
      return branchHead(binding, ref);
    },
    async cloneInto(dir, ref, expectedSha) {
      assertRef(ref);
      if (ref !== baseRef || !objectId.test(expectedSha)) throw new ApiFailure('INVALID_REQUEST');
      if (await branchHead(binding, ref) !== expectedSha) throw new ApiFailure('LOCAL_GIT_CHANGED');
      if (!run.pull && await gitText(binding.root, ['ls-tree', '-d', expectedSha, '--', documentPaths(run.parentIssueNumber).directory])) {
        throw new ApiFailure('LOCAL_GIT_CHANGED');
      }
      await gitText(dirname(dir), ['clone', '--no-local', '--no-checkout', '--no-tags', '--single-branch',
        '--branch', ref, '--', binding.root, dir]);
      await gitText(dir, ['config', '--local', '--unset-all', 'remote.origin.url']);
      await checkClone(dir);
      if (await gitText(dir, ['rev-parse', 'HEAD']) !== expectedSha) throw new ApiFailure('LOCAL_GIT_CHANGED');
    },
    async refresh(dir, ref) {
      assertRef(ref);
      await checkClone(dir);
      const remote = `refs/remotes/origin/${ref}`;
      await gitText(dir, ['fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules',
        '--', binding.root, `+${branchRef(ref)}:${remote}`]);
      const sha = await gitText(dir, ['rev-parse', '--verify', remote]);
      if (sha !== await branchHead(binding, ref)) throw new ApiFailure('LOCAL_GIT_CHANGED');
      return sha;
    },
    async publishBranch(dir, ref, head) {
      assertRef(ref);
      await checkClone(dir);
      if (ref !== runRef || ref === baseRef || !objectId.test(head) ||
        await gitText(dir, ['rev-parse', 'HEAD']) !== head) throw new ApiFailure('LOCAL_GIT_UNSAFE');
      const old = run.pull?.headSha ?? null;
      const base = await gitText(dir, ['rev-parse', '--verify', `refs/remotes/origin/${baseRef}`]);
      await tracker.write(`push:${run.id}:${head}`, [ref, old, head], async (artifactHead) => {
        if (await branchHead(binding, ref) !== old) throw new ApiFailure('LOCAL_GIT_CHANGED');
        // Transfer objects only; the run ref and its receipt advance in one transaction.
        await gitText(binding.root, ['fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules', '--', dir, head]);
        if (!await isAncestor(binding, old ?? base, head)) throw new ApiFailure('LOCAL_GIT_CHANGED');
        const entries = [jsonEntry(`local/branches/${run.id}.json`, { ref, head, base, epoch: run.ownershipEpoch })];
        if (run.pull) {
          const path = `pull-requests/${run.pull.number}.json`;
          const pr = await readRecord(binding, artifactHead, path, LocalPull);
          if (pr.runId !== run.id || pr.headSha !== old || pr.state !== 'open') throw new ApiFailure('PULL_HEAD_CHANGED');
          entries.push(jsonEntry(path, { ...pr, headSha: head, reviewedHead: null, reviewedBase: null }));
        }
        return { value: head, entries, refs: [{ ref, expected: old, next: head }] };
      });
    },
  };
}
