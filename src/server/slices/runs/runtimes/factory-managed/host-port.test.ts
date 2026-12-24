import { expect, it } from 'vitest';
import { createFakePorts, fakeBaseMainSha } from '../../fake-ports.test-helper.js';
import { toPullRequestHostPort, type PullRequestHostPort } from './host-port.js';

const allowedMethods: readonly (keyof PullRequestHostPort)[] = [
  'approveWorkflowRun',
  'branch',
  'checkRuns',
  'compareAncestry',
  'createPull',
  'findPullByHead',
  'hasCommit',
  'issue',
  'markReadyForReview',
  'mergePull',
  'pull',
  'pullFiles',
  'requesterComments',
  'statuses',
  'updatePull',
  'workflowRuns',
];

const forbiddenMethods = [
  'assignCopilot',
  'unassignCopilot',
  'copilotAssignable',
  'requestCopilotReview',
  'observeCopilotReview',
  'createComment',
  'findCommentByMarker',
  'createIssue',
  'findIssueByMarker',
  'addSubIssue',
  'subIssueIds',
  'addBlockedBy',
  'blockedByIds',
  'closingIssueNumbers',
  'fileAt',
  'fileForScan',
  'compare',
  'viewer',
  'repository',
  'installationPermissions',
] as const;

it('exposes strictly the 16 platform-neutral pull request host methods and hides Copilot/comment/issue write methods', () => {
  const { github } = createFakePorts();
  const host = toPullRequestHostPort(github);

  expect(Object.keys(host).sort()).toEqual([...allowedMethods]);
  expect(Object.keys(host)).toHaveLength(16);

  const raw = host as Record<string, unknown>;
  for (const forbidden of forbiddenMethods) {
    expect(forbidden in host, `${forbidden} must not exist on PullRequestHostPort`).toBe(false);
    expect(raw[forbidden]).toBeUndefined();
  }
});

it('forwards all 16 methods to the underlying GitHubPort', async () => {
  const { github, state, calls } = createFakePorts();
  const host = toPullRequestHostPort(github);
  const headSha = 'deadbeef00000000000000000000000000000001';
  state.branchHeads.set('factory/issue-42-abcd', headSha);
  state.files.set(headSha, new Map([['src/a.ts', 'export const a = 1;']]));
  state.ancestry.set(headSha, new Set([fakeBaseMainSha]));
  state.comments.push({ id: '9001', issueNumber: 42, authorLogin: 'alice', body: 'Need paging' });
  state.checkRuns.set(headSha, [{ name: 'ci', status: 'completed', conclusion: 'success', url: null }]);
  state.statuses.set(headSha, [{ context: 'lint', state: 'success', url: null }]);
  state.workflowRuns.push({
    id: '700', status: 'completed', conclusion: 'action_required', event: 'pull_request', headSha, pullNumbers: [43], url: null,
  });

  await expect(host.issue(42)).resolves.toMatchObject({ number: 42 });
  await expect(host.requesterComments(42, 'alice')).resolves.toEqual(['Need paging']);
  await expect(host.branch('factory/issue-42-abcd')).resolves.toEqual({ sha: headSha });
  await expect(host.compareAncestry(fakeBaseMainSha, headSha)).resolves.toBe('ahead');
  await expect(host.hasCommit(headSha)).resolves.toBe(true);

  const created = await host.createPull({
    title: 'Fix pagination', body: 'Initial', head: 'factory/issue-42-abcd', base: 'main', draft: true,
  });
  expect(created).toMatchObject({ number: 43, headSha, draft: true });
  await expect(host.findPullByHead({ head: 'factory/issue-42-abcd', base: 'main' })).resolves.toEqual(created);

  const updated = await host.updatePull(created.number, { body: 'Updated' });
  expect(updated).toMatchObject({ number: 43, body: 'Updated' });
  await expect(host.pull(created.number)).resolves.toEqual(updated);
  await expect(host.pullFiles(created.number)).resolves.toEqual({ files: [], complete: true });

  await expect(host.checkRuns(headSha)).resolves.toEqual([{ name: 'ci', status: 'completed', conclusion: 'success', url: null }]);
  await expect(host.statuses(headSha)).resolves.toEqual([{ context: 'lint', state: 'success', url: null }]);
  await expect(host.workflowRuns(headSha)).resolves.toHaveLength(1);
  await host.approveWorkflowRun('700');
  expect(state.workflowRuns[0]?.status).toBe('queued');

  await host.markReadyForReview(created.number);
  expect((await host.pull(created.number))?.draft).toBe(false);
  await expect(host.mergePull(created.number, { method: 'squash', sha: headSha })).resolves.toEqual({ sha: `merged-${headSha}` });

  expect(new Set(calls)).toEqual(new Set([
    'github.issue', 'github.requesterComments', 'github.branch', 'github.compareAncestry', 'github.hasCommit',
    'github.createPull', 'github.findPullByHead', 'github.updatePull', 'github.pull', 'github.pullFiles',
    'github.checkRuns', 'github.statuses', 'github.workflowRuns', 'github.approveWorkflowRun',
    'github.markReadyForReview', 'github.mergePull',
  ]));
});
