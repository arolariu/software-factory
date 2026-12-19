import { access, constants } from 'node:fs/promises';
import { join } from 'node:path';
import Value from 'typebox/value';
import { LocalBranch, LocalCheckpoint, LocalPull } from '../../../../shared/slices/artifacts/local-records.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { sha256Hex } from '../../../core/security/digest.js';
import { runBranchName } from '../../runs/module.js';
import type { GitHubPort, IssueInfo, PullInfo, RunRecord } from '../../runs/types.js';
import { createLocalMerger, mergeTree } from './merge.js';
import { observeHeads } from './refs.js';
import { createLocalSource } from './source.js';
import type { LocalBinding } from './store.js';
import { jsonEntry, listRecords, openTrackerView, readRecord, type LocalTracker } from './tracker.js';
import { localTransport } from './transport.js';
import type { LocalWorkItems } from './work-items.js';

const unavailable = async (): Promise<never> => { throw new ApiFailure('CAPABILITY_UNAVAILABLE'); };
const pullPath = (number: number) => `pull-requests/${number}.json`;

export function createLocalRunHost(
  binding: LocalBinding, tracker: LocalTracker, items: LocalWorkItems,
  alias: string, subject: string, run?: RunRecord,
) {
  const source = createLocalSource(binding);
  function requireRun(): RunRecord {
    if (!run) throw new ApiFailure('ACTION_UNAVAILABLE');
    return run;
  }
  async function record(number: number, head: string) {
    const current = requireRun();
    const pr = await readRecord(binding, head, pullPath(number), LocalPull);
    if (pr.key !== String(number) || pr.runId !== current.id || pr.issueKey !== current.workItemKey ||
      pr.headRef !== runBranchName(current.parentIssueNumber, current.id) || pr.baseRef !== binding.targetBranch) {
      throw new ApiFailure('LOCAL_GIT_DRIFT');
    }
    return pr;
  }
  async function pull(number: number): Promise<PullInfo> {
    const pr = await record(number, await tracker.currentHead());
    const heads = await observeHeads(binding, [pr.baseRef, pr.headRef]);
    const base = heads(pr.baseRef);
    const head = heads(pr.headRef);
    if (!base || (!head && pr.state === 'open')) throw new ApiFailure('LOCAL_GIT_CHANGED');
    if (pr.state === 'open' && head !== pr.headSha) throw new ApiFailure('PULL_HEAD_CHANGED');
    const mergeable = pr.state === 'open' && (await mergeTree(binding, base, pr.headSha)) !== null;
    return {
      number, url: `/runs/${pr.runId}`, headRef: pr.headRef, baseRef: pr.baseRef,
      headSha: pr.headSha, baseSha: pr.state === 'merged' ? pr.baseSha : base, headRepoId: binding.repositoryId,
      authorLogin: alias, title: pr.title, body: pr.body, state: pr.state === 'open' ? 'open' : 'closed',
      draft: pr.draft, merged: pr.state === 'merged', mergeCommitSha: pr.mergedSha,
      mergeable, mergeableState: mergeable ? 'clean' : 'dirty',
    };
  }
  async function findPullByHead({ head, base }: { head: string; base: string }) {
    const view = await openTrackerView(binding, await tracker.currentHead());
    const prs = await listRecords(view, 'pull-requests/', LocalPull);
    const matches = prs.filter((pr) => pr.headRef === head && pr.baseRef === base);
    if (matches.length > 1) throw new ApiFailure('LOCAL_GIT_DRIFT');
    return matches[0] ? pull(Number(matches[0].key)) : null;
  }
  async function update(number: number, changes: Partial<Pick<LocalPull, 'body' | 'draft'>>) {
    const current = requireRun();
    const requestId = `pr:${current.id}:${sha256Hex(JSON.stringify([number, changes, current.pull?.headSha]))}`;
    await tracker.write(requestId, changes, async (head) => {
      const pr = await record(number, head);
      if (pr.state !== 'open') throw new ApiFailure('ACTION_UNAVAILABLE');
      const next = { ...pr, ...changes };
      if (!Value.Check(LocalPull, next)) throw new ApiFailure('INVALID_REQUEST');
      return { value: pr.key, entries: [jsonEntry(pullPath(number), next)] };
    });
    return pull(number);
  }

  function review(number: number, baseSha: string, headSha: string) {
    const current = requireRun();
    const epoch = current.ownershipEpoch;
    const merger = createLocalMerger(binding, tracker, current.id, epoch, String(number));
    const candidate = { baseSha, headSha, epoch, targetRef: binding.targetBranch,
      runRef: runBranchName(current.parentIssueNumber, current.id) };
    return { merger, candidate };
  }

  // Compatibility with the shared engine. Unsupported hosted operations fail explicitly.
  const host: GitHubPort = {
    ...source, pull, findPullByHead,
    reviewedMerge: {
      async pin(number, base, head) {
        const { merger, candidate } = review(number, base, head);
        await merger.pin(candidate);
      },
      async observe(number, base, head) {
        const { merger, candidate } = review(number, base, head);
        if (await merger.observeIntegration(candidate) === 'unknown') throw new ApiFailure('LOCAL_GIT_CHANGED');
      },
      async merge(number, base, head, requestId) {
        const { merger, candidate } = review(number, base, head);
        return merger.merge(candidate, requestId);
      },
    },
    async viewer() { return { login: alias, id: subject }; },
    async repository() {
      await tracker.currentHead();
      let canPush = true;
      try {
        await Promise.all(['objects', 'refs'].map((part) => access(join(binding.gitDir, part), constants.W_OK)));
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || !['EPERM', 'EROFS', 'EACCES'].includes(String(error.code))) throw error;
        canPush = false;
      }
      return { id: binding.repositoryId, defaultBranch: binding.targetBranch, canPush };
    },
    async issue(number): Promise<IssueInfo | null> {
      const key = String(number);
      const head = await tracker.currentHead();
      if (number >= (await tracker.readTracker(head)).counters.nextIssue) return null;
      let item = await items.read(head, key);
      if (run?.remoteBlobSha && run.workItemKey === key) {
        const path = `runs/${run.id}.json`;
        const checkpoint = await readRecord(binding, head, path, LocalCheckpoint);
        if (checkpoint.runId !== run.id || checkpoint.issueKey !== key) throw new ApiFailure('LOCAL_GIT_DRIFT');
        if (item.revision !== checkpoint.issueRevision) {
          // The commit adding the run captured its exact issue, including edits before Start.
          const [start] = await tracker.recordCommits(head, path, ['-1', '--diff-filter=A']);
          if (!start) throw new ApiFailure('LOCAL_GIT_DRIFT');
          item = await items.read(start, key);
          if (item.revision !== checkpoint.issueRevision) throw new ApiFailure('LOCAL_GIT_DRIFT');
        }
      }
      return { number, id: key, url: items.row(item).url, title: item.title, body: item.body,
        state: item.closedAt ? 'closed' : 'open', labels: item.labels, assigneeLogins: [] };
    },
    // Unsigned local history cannot establish that a comment was written by the requester.
    async requesterComments() { return []; },
    async createPull(input) {
      const current = requireRun();
      if (input.base !== binding.targetBranch || input.head !== runBranchName(current.parentIssueNumber, current.id)) {
        throw new ApiFailure('ACCESS_DENIED');
      }
      const result = await tracker.write(`pull:${current.id}`, input, async (head) => {
        const { counters } = await tracker.readTracker(head);
        const heads = await observeHeads(binding, [input.head, input.base]);
        const headSha = heads(input.head);
        const baseSha = heads(input.base);
        if (!headSha || !baseSha || await findPullByHead(input)) throw new ApiFailure('LOCAL_GIT_CHANGED');
        const published = await readRecord(binding, head, `local/branches/${current.id}.json`, LocalBranch);
        if (published.epoch !== current.ownershipEpoch || published.ref !== input.head || published.head !== headSha) {
          throw new ApiFailure('PULL_HEAD_CHANGED');
        }
        const key = String(counters.nextPull);
        const pr: LocalPull = {
          schemaVersion: 1, key, issueKey: current.workItemKey, runId: current.id, title: input.title, body: input.body,
          headRef: input.head, baseRef: input.base, headSha, baseSha, draft: true, state: 'open',
          reviewedHead: null, reviewedBase: null, mergedSha: null,
        };
        if (!Value.Check(LocalPull, pr)) throw new ApiFailure('INVALID_REQUEST');
        return { value: key, entries: [
          jsonEntry(pullPath(counters.nextPull), pr),
          jsonEntry('local/counters.json', { ...counters, nextPull: counters.nextPull + 1 }),
        ], refs: [{ ref: input.head, expected: headSha }, { ref: input.base, expected: baseSha }] };
      });
      return pull(Number(result.value));
    },
    updatePull: (number, input) => update(number, input),
    async markReadyForReview(number) { await update(number, { draft: false }); },
    async pullFiles(number) {
      const current = await pull(number);
      if (!current.baseSha) throw new ApiFailure('LOCAL_GIT_CHANGED');
      return source.compare(current.baseSha, current.headSha);
    },
    async closingIssueNumbers(number) {
      const pr = await record(number, await tracker.currentHead());
      return [Number(pr.issueKey)];
    },
    checkRuns: async () => [], statuses: async () => [], workflowRuns: async () => [],
    mergePull: unavailable, approveWorkflowRun: unavailable, installationPermissions: unavailable,
    createIssue: unavailable, findIssueByMarker: unavailable, addSubIssue: unavailable, subIssueIds: unavailable,
    addBlockedBy: unavailable, blockedByIds: unavailable, createComment: unavailable, findCommentByMarker: unavailable,
    assignCopilot: unavailable, unassignCopilot: unavailable, copilotAssignable: unavailable,
    requestCopilotReview: unavailable, observeCopilotReview: unavailable,
  };
  return { host, transport: run ? localTransport(binding, tracker, run) : null };
}
