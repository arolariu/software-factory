import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { createRunAccess } from '../../runs/access.js';
import { seedRun } from '../../runs/fake-ports.js';
import { createGitWorkspacePort, runBranchName } from '../../runs/runtimes/factory-managed/workspace/workspace.js';
import { createRunStore } from '../../runs/store/store.js';
import { connectedFixture } from './fixtures.js';
import * as commands from './git.js';
import { jsonEntry } from './tracker.js';

async function fixture() {
  const setup = await connectedFixture(openMigratedTestDb());
  const { owner, db, connector, connectionId, binding, data, git } = setup;
  const issue = await connector.workItems(connectionId, owner).create({ requestId: 'start', title: 'Change output' });
  const store = createRunStore(db);
  const run = seedRun(db, store, {
    connectionId, identityId: 'actor', requesterId: owner.id, requesterGithubId: '42',
    repoId: connector.resolve(connectionId, owner)!.repoId, providerRepoId: binding.repositoryId,
    parentIssueNumber: 1, issueUrl: issue.url, ownerDeviceId: 'factory',
  });
  const { host, transport } = await connector.runHost(owner, connectionId, run);
  if (!transport) throw new Error('Missing private transport');
  const branchName = runBranchName(1, run.id);
  const workspace = createGitWorkspacePort({ workspacesRoot: join(data, 'private') });
  const input = { runId: run.id, defaultBranch: 'main', branchName, remoteUrl: null, auth: transport };
  const pull = { head: branchName, base: 'main', title: 'Review', body: 'Details', draft: true };
  const publish = async () => {
    const { workspacePath } = await workspace.ensureWorkspace(input);
    const head = git('-C', workspacePath, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Result');
    git('-C', workspacePath, 'update-ref', 'HEAD', head);
    await workspace.push({ workspacePath, branchName, expectedSha: head, auth: transport });
    return { workspacePath, head };
  };
  return { ...setup, host, transport, run, workspace, input, store, pull, publish };
}

it('separates local Git access from inference reauthorization and leaves an existing upstream untouched', async () => {
  const { run, owner, connector, connectionId, data, git, root, publish, transport } = await fixture();
  const upstream = join(data, 'unused.git');
  git('clone', '-q', '--bare', '--no-local', root, upstream);
  git('remote', 'add', 'origin', upstream);
  const before = git(`--git-dir=${upstream}`, 'show-ref');
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected hosted request'); };
  const access = createRunAccess({ localGit: connector, fetcher: unexpected, identity: {
    repositoryContext: connector.resolve, readGrant: () => 'valid', readTokens: unexpected,
    readCopilotToken: unexpected, copilotLaunchAccount: () => undefined,
  } });
  await expect(access.openLocal!(run)).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
  const review = await access.openLocal!({ ...run, state: 'ready_for_review' });
  expect(review.remoteUrl).toBeNull();
  await expect(review.copilotToken()).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
  const { workspacePath } = await publish();
  expect(readFileSync(join(workspacePath, '.git', 'config'), 'utf8')).not.toContain('url =');
  expect(git(`--git-dir=${upstream}`, 'show-ref')).toBe(before);
  const config = join(workspacePath, '.git', 'config');
  renameSync(config, `${config}.old`);
  mkdirSync(config);
  await expect(transport.refresh(workspacePath, 'main')).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  connector.disconnect(connectionId, owner);
  await expect(review.gitAuth()).rejects.toMatchObject({ code: 'CONNECTION_REMOVED' });
}, 65_000);

it('will not publish work into a different repository, through a changed clone or over an occupied name', async () => {
  const { run, host, connector, connectionId, data, owner, transport, input, workspace, git, initial, root } = await fixture();
  for (const change of [{ identityId: 'other' }, { repoId: 'other' }, { providerRepoId: 'different' },
    { defaultBranch: 'moved' }, { connectionGeneration: 9 }, { workMode: 'byoc' as const }]) {
    await expect(connector.runHost(owner, connectionId, { ...run, ...change })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  }
  await expect(transport.head('outside')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(transport.cloneInto(join(data, 'unused'), input.branchName, initial)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(workspace.ensureWorkspace({ ...input, remoteUrl: 'https://upstream.invalid/project' }))
    .rejects.toThrow('does not accept a remote URL');
  await expect(workspace.ensureWorkspace({ ...input, expectedHeadSha: initial })).resolves.toMatchObject({ diverged: true });
  git('branch', input.branchName);
  expect(await workspace.ensureWorkspace(input)).toMatchObject({ diverged: true, headSha: initial });
  git('branch', '-D', input.branchName);
  const { workspacePath } = await workspace.ensureWorkspace(input);
  await expect(transport.publishBranch(workspacePath, 'main', initial)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  await expect(transport.publishBranch(workspacePath, input.branchName, 'a'.repeat(40))).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  git('branch', input.branchName);
  await expect(transport.publishBranch(workspacePath, input.branchName, initial)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  git('branch', '-D', input.branchName);
  appendFileSync(join(workspacePath, '.git', 'config'), '\n[remote "origin"]\n  url = https://upstream.invalid/not-authorized\n');
  await expect(transport.refresh(workspacePath, 'main')).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  await expect(transport.publishBranch(workspacePath, input.branchName, initial)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  const docs = join(root, 'docs', 'plans', 'issue-1');
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, 'plan.md'), 'Owned by the project');
  git('add', 'docs');
  git('commit', '-qm', 'Existing plan');
  await expect(transport.cloneInto(join(data, 'refuse'), 'main', git('rev-parse', 'HEAD')))
    .rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  expect(readFileSync(join(docs, 'plan.md'), 'utf8')).toBe('Owned by the project');
  expect(await host.branch(input.branchName)).toBeNull();
}, 90_000);

it('binds a PR to the published branch, recovers it by name and rejects deletion or replacement', async () => {
  const { connector, connectionId, owner, git, initial, binding, pull, publish, host, run } = await fixture();
  const unbound = (await connector.runHost(owner, connectionId)).host;
  await expect(unbound.createPull(pull)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  await expect(host.createPull({ ...pull, base: 'unexpected' })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(host.createPull(pull)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  const bytes = vi.spyOn(commands, 'gitBytes');
  try {
    expect(await host.issue(1)).toMatchObject({ number: 1, title: 'Change output' });
    const paths = bytes.mock.calls.filter(([, args]) => args[0] === 'cat-file').map(([, args]) => args[2]);
    expect(paths).toHaveLength(3);
    expect(new Set(paths).size).toBe(3);
  } finally { bytes.mockRestore(); }
  expect(await host.issue(2)).toBeNull();
  const { head } = await publish();
  const moved = git('commit-tree', 'HEAD^{tree}', '-p', head, '-m', 'Not the published result');
  git('branch', '-f', pull.head, moved);
  await expect(host.createPull(pull)).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  git('branch', '-f', pull.head, head);
  await expect(host.createPull({ ...pull, title: '' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const pr = await host.createPull(pull);
  expect(await host.findPullByHead(pull)).toMatchObject({ number: pr.number, draft: true });
  expect(await host.findPullByHead({ head: pull.head, base: 'different' })).toBeNull();
  expect(await host.closingIssueNumbers(pr.number)).toEqual([1]);
  await expect(host.updatePull(pr.number, { body: 'x'.repeat(100_000) })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(await host.updatePull(pr.number, { body: 'Before and after' })).toMatchObject({ body: 'Before and after' });
  await host.markReadyForReview(pr.number);
  expect(await host.pull(pr.number)).toMatchObject({ draft: false, headSha: head, baseSha: initial });
  const wrong = await connector.runHost(owner, connectionId, { ...run, id: 'another-run-id' });
  await expect(wrong.host.pull(pr.number)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  git('branch', '-f', pull.head, moved);
  await expect(host.pull(pr.number)).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  git('branch', '-D', pull.head);
  await expect(host.pull(pr.number)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  const candidate = host.reviewedMerge!;
  git('branch', pull.head, head);
  await candidate.pin(pr.number, initial, head);
  git('branch', '-D', pull.head);
  await expect(candidate.observe(pr.number, initial, head)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  const tracker = connector.tracker(binding);
  const original = JSON.parse(git('show', `${binding.artifactBranch}:pull-requests/1.json`));
  await tracker.publish(await tracker.currentHead(), 'closed', [
    jsonEntry('pull-requests/1.json', { ...original, state: 'closed' }),
    jsonEntry('pull-requests/2.json', { ...original, key: '2' }),
  ]);
  await expect(host.updatePull(pr.number, { body: 'Too late' })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  await expect(host.findPullByHead(pull)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
}, 120_000);

it('aborts a local clone if the original branch changes and refuses non-descendant publications', async () => {
  const { run, git, initial, input, workspace, transport, data, binding, connector, owner, connectionId, pull } = await fixture();
  await expect(transport.cloneInto(join(data, 'stale'), 'main', 'b'.repeat(40))).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  const { workspacePath } = await workspace.ensureWorkspace(input);
  const unrelated = git('-C', workspacePath, 'commit-tree', 'HEAD^{tree}', '-m', 'Unrelated');
  git('-C', workspacePath, 'update-ref', 'HEAD', unrelated);
  await expect(transport.publishBranch(workspacePath, input.branchName, unrelated)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  git('branch', input.branchName, initial);
  const current = await connector.runHost(owner, connectionId, {
    ...run, pull: { number: 1, headSha: initial, url: `/runs/${run.id}` },
  });
  const tracker = connector.tracker(binding);
  await tracker.publish(await tracker.currentHead(), 'blocked', [jsonEntry('pull-requests/1.json', {
    schemaVersion: 1, key: '1', issueKey: '1', runId: run.id, title: pull.title, body: '',
    headRef: pull.head, baseRef: pull.base, headSha: initial, baseSha: initial,
    draft: false, state: 'closed', reviewedHead: null, reviewedBase: null, mergedSha: null,
  })]);
  const next = git('-C', workspacePath, 'commit-tree', 'HEAD^{tree}', '-p', initial, '-m', 'Late change');
  git('-C', workspacePath, 'update-ref', 'HEAD', next);
  await expect(current.transport!.publishBranch(workspacePath, input.branchName, next)).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  expect(git('rev-parse', input.branchName)).toBe(initial);
  git('checkout', '-q', '--detach');
  git('branch', '-d', 'main');
  await expect(workspace.ensureWorkspace(input)).rejects.toThrow('Target branch is missing');
}, 90_000);
