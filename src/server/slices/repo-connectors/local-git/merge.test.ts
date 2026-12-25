import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { LocalPull } from '../../../../shared/slices/artifacts/local-records.js';
import { connectedFixture } from './fixtures.test-helper.js';
import * as commands from './git.js';
import { createLocalMerger, mergeTree } from './merge.js';
import { createLocalSource } from './source.js';
import { jsonEntry } from './tracker.js';

// Each test starts many Git processes, which is slow on Windows.
vi.setConfig({ testTimeout: 300_000 });

it('reviews and merges a standalone tracker PR exactly once without a run or checkout edits', async () => {
  const { connector, binding, initial, git, root, connectionId, owner } = await connectedFixture();
  git('checkout', '-qb', 'topic');
  writeFileSync(join(root, 'README.md'), 'reviewed\n');
  git('commit', '-qam', 'standalone');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  const pulls = connector.standalone(binding);
  const options = await pulls.branches();
  expect(options.sources).toEqual(['topic']);
  const create = { action: 'create', requestId: 'one', generation: binding.generation, target: 'main',
    source: 'topic', title: 'Review topic', body: 'Details', draft: true } as const;
  await expect(pulls.write({ ...create, source: binding.artifactBranch })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(await pulls.write(create)).toEqual({ key: '1' });
  expect(await pulls.write(create)).toEqual({ key: '1' });
  await expect(pulls.write({ ...create, requestId: 'two' })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  const review = await pulls.detail('1');
  expect(review.diff).toContain('+reviewed');
  expect(review).toMatchObject({ head, base: initial, state: 'open', draft: true });
  const pin = { generation: binding.generation, key: '1', head, base: initial, confirmed: true } as const;
  for (const action of ['ready', 'close', 'reopen', 'edit'] as const) {
    const { revision } = await pulls.detail('1');
    const command = { ...pin, action, requestId: action, revision, title: 'Revised', body: 'Updated' };
    await pulls.write(command);
    expect((await pulls.detail('1')).state).toBe(action === 'close' ? 'closed' : 'open');
  }
  const current = await pulls.detail('1');
  expect(current).toMatchObject({ title: 'Revised', draft: false });
  const merge = { ...pin, requestId: 'merge', action: 'merge', revision: current.revision } as const;
  await expect(pulls.write({ ...merge, head: initial })).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  await expect(pulls.write({ ...merge, base: head })).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  await expect(pulls.write(merge)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  expect(git('rev-parse', 'main')).toBe(initial);
  git('checkout', '-q', 'topic');
  writeFileSync(join(root, 'README.md'), 'uncommitted\n');
  await pulls.write(merge);
  const merged = git('rev-parse', 'main');
  await pulls.write(merge);
  expect(git('rev-list', '--parents', '-1', 'main')).toBe(`${merged} ${initial} ${head}`);
  expect(git('rev-parse', 'topic')).toBe(head);
  expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('uncommitted\n');
  expect((await pulls.detail('1')).state).toBe('merged');
  expect(await connector.workItems(connectionId, owner).pullRequests()).toMatchObject([{ key: '1', state: 'merged' }]);
  expect(await connector.checkpoints(binding).readAll(git('rev-parse', binding.artifactBranch))).toEqual([]);
  const path = 'pull-requests/1.json';
  const record = JSON.parse(git('show', `${binding.artifactBranch}:${path}`));
  await connector.tracker(binding).publish(git('rev-parse', binding.artifactBranch), 'fake-merge',
    [jsonEntry(path, { ...record, mergedSha: initial })]);
  await expect(connector.checkpoints(binding).readAll(git('rev-parse', binding.artifactBranch)))
    .rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
});

it('can close but not merge after a source is replaced with unrelated history', async () => {
  const { connector, binding, git, initial } = await connectedFixture();
  git('checkout', '-qb', 'replace');
  git('commit', '--allow-empty', '-qm', 'Change');
  const pulls = connector.standalone(binding);
  const { generation } = binding;
  await pulls.write({ action: 'create', generation, requestId: 'new', title: 'Change', source: 'replace',
    target: 'main', body: '', draft: false });
  git('checkout', '-q', 'main');
  const unrelated = git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-m', 'Unrelated');
  git('branch', '-f', 'replace', unrelated);
  expect(await pulls.detail('1')).toMatchObject({ complete: false, head: unrelated });
  const pins = { key: '1', generation, head: unrelated, base: initial, revision: '1', confirmed: true } as const;
  await expect(pulls.write({ ...pins, action: 'merge', requestId: 'merge' })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  await pulls.write({ ...pins, action: 'close', requestId: 'close' });
  expect((await pulls.detail('1')).state).toBe('closed');
  expect(git('rev-parse', 'main')).toBe(initial);
});

it('shows gitlink changes even when the local diff configuration hides submodules', async () => {
  const { connector, binding, git, initial } = await connectedFixture();
  git('config', 'diff.ignoreSubmodules', 'all');
  git('checkout', '-qb', 'modules');
  git('update-index', '--add', '--cacheinfo', `160000,${initial},vendor`);
  git('commit', '-qm', 'Link dependency');
  const pulls = connector.standalone(binding);
  await pulls.write({ action: 'create', generation: binding.generation, requestId: 'link', title: 'Link',
    source: 'modules', target: 'main', body: '', draft: false });
  expect((await pulls.detail('1')).diff).toContain(`Subproject commit ${initial}`);
});

it('closes a local PR after source deletion without accepting stale merges or recreating the source', async () => {
  const { connector, binding, git, initial, root } = await connectedFixture();
  git('checkout', '-qb', 'gone');
  writeFileSync(join(root, 'README.md'), Buffer.from([0xe9, 0x0a]));
  git('commit', '-qam', 'Change');
  const pulls = connector.standalone(binding);
  const { generation } = binding;
  await pulls.write({ action: 'create', generation, requestId: 'new', title: 'Change', source: 'gone',
    target: 'main', body: '', draft: false });
  const { head, base, revision, complete } = await pulls.detail('1');
  expect.soft(complete).toBe(false);
  git('checkout', '-q', 'main');
  git('branch', '-D', 'gone');
  git('reflog', 'expire', '--expire=now', '--all');
  git('prune', '--expire=now');
  expect(await pulls.detail('1')).toMatchObject({ complete: false, head, base });
  const pins = { key: '1', generation, head, base, revision, confirmed: true } as const;
  await expect(pulls.write({ ...pins, action: 'merge', requestId: 'merge' })).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  await pulls.write({ ...pins, action: 'close', requestId: 'close' });
  expect(await pulls.detail('1')).toMatchObject({ state: 'closed', revision: '2', head, base });
  expect(git('rev-parse', 'main')).toBe(initial);
  expect((await pulls.branches()).sources).toEqual([]);
});

it('can close an oversized local pull without merging an incomplete diff', async () => {
  const { connector, binding, git, root, initial } = await connectedFixture();
  git('checkout', '-qb', 'large');
  writeFileSync(join(root, 'README.md'), 'line\n'.repeat(220_000));
  git('commit', '-qam', 'large');
  const pulls = connector.standalone(binding);
  const { generation } = binding;
  await pulls.write({ action: 'create', generation, requestId: 'new', title: 'Large', source: 'large',
    target: 'main', body: '', draft: false });
  const { complete, head, base, revision } = await pulls.detail('1');
  expect(complete).toBe(false);
  const command = { generation, head, base, revision, key: '1', confirmed: true } as const;
  await expect(pulls.write({ ...command, action: 'merge', requestId: 'merge' })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  await pulls.write({ ...command, action: 'close', requestId: 'close' });
  expect(git('rev-parse', 'main')).toBe(initial);
  expect((await pulls.detail('1')).state).toBe('closed');
  git('checkout', '-q', 'main');
  git('branch', '-D', 'large');
  expect(await pulls.detail('1')).toMatchObject({ state: 'closed', head, base });
  await expect(pulls.write({ ...command, revision: '2', action: 'reopen', requestId: 'reopen' }))
    .rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
});

async function ready(conflict = false) {
  const fixture = await connectedFixture();
  const { initial, git, binding, connector } = fixture;
  const runRef = 'factory/issue-1-local';
  git('checkout', '-qb', runRef);
  writeFileSync(join(fixture.root, 'README.md'), 'reviewed\n');
  git('commit', '-qam', 'Reviewed result');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  if (conflict) {
    writeFileSync(join(fixture.root, 'README.md'), 'different\n');
    git('commit', '-qam', 'Update base');
  }
  const baseSha = conflict ? git('rev-parse', 'main') : initial;
  const tracker = connector.tracker(binding);
  const pull: LocalPull = {
    schemaVersion: 1, key: '1', runId: 'local', issueKey: '1', title: 'Demo', body: '',
    headRef: runRef, headSha: head, baseRef: 'main', baseSha,
    reviewedHead: head, reviewedBase: baseSha, state: 'open', draft: false, mergedSha: null,
  };
  await tracker.publish(binding.head, 'pr', [jsonEntry('pull-requests/1.json', pull)]);
  const candidate = { runRef, headSha: head, targetRef: 'main', baseSha, epoch: 1 };
  const merger = createLocalMerger(binding, tracker, 'local', 1, '1');
  return { ...fixture, candidate, merger, head };
}

it('refuses a clean or linked checkout, then merges both reviewed tips once with no checkout changes', async () => {
  const { git, candidate, merger, initial, base, binding, db, head, connector, connectionId, owner } = await ready();
  await expect(merger.merge(candidate, 'occupied')).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  git('checkout', '-qb', 'idle');
  const other = join(base, 'linked');
  git('worktree', 'add', '-q', other, 'main');
  await expect(merger.merge(candidate, 'linked')).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  expect(git('rev-parse', 'main')).toBe(initial);
  git('worktree', 'remove', other);
  const { sha } = await merger.merge(candidate, 'merge');
  expect(git('rev-list', '--parents', '-1', 'main')).toBe(`${sha} ${initial} ${head}`);
  expect(git('show', 'main:README.md')).toBe('reviewed');
  expect(git('rev-parse', 'HEAD')).toBe(initial);
  expect(git('branch', '--show-current')).toBe('idle');
  const artifact = git('rev-parse', binding.artifactBranch);
  expect(JSON.parse(git('show', `${artifact}:pull-requests/1.json`))).toMatchObject({ state: 'merged', mergedSha: sha });
  // As if the process stopped after the write and before its confirmation.
  db.exec('DROP TRIGGER local_git_operations_confirmed_final');
  db.prepare("UPDATE local_git_operations SET state='prepared' WHERE intended_head=?").run(artifact);
  db.prepare('UPDATE local_git_bindings SET head=?').run(git('rev-parse', `${artifact}^`));
  expect(await merger.merge(candidate, 'merge')).toEqual({ sha });
  expect(git('rev-parse', binding.artifactBranch)).toBe(artifact);
  db.prepare("UPDATE local_git_operations SET state='prepared' WHERE intended_head=?").run(artifact);
  db.prepare('UPDATE local_git_bindings SET head=?').run(git('rev-parse', `${artifact}^`));
  expect((await connector.verify(connectionId, owner)).head).toBe(artifact);
});

it('identifies the exact integrated commit, not a deleted run branch or a lookalike change', async () => {
  const { git, candidate, merger, head } = await ready();
  git('branch', '-D', candidate.runRef);
  expect(await merger.observeIntegration(candidate)).toBe('unknown');
  git('cherry-pick', '--no-commit', head);
  git('commit', '-qm', 'Equivalent result');
  expect(await merger.observeIntegration(candidate)).toBe('unknown');
  git('merge', '-q', '--no-ff', '-m', 'manual', head);
  expect(await merger.observeIntegration(candidate)).toBe('merged');
});

it('holds off a competing git checkout during the last ref update', async () => {
  const { git, merger, candidate, initial } = await ready();
  git('checkout', '-qb', 'idle');
  const original = commands.gitText;
  let blocked = false;
  const spy = vi.spyOn(commands, 'gitText').mockImplementation(async (cwd, args, options) => {
    if (args[0] === 'update-ref') {
      const checkout = spawnSync('git', ['checkout', '-q', 'main'], { cwd, windowsHide: true, encoding: 'utf8' });
      blocked = checkout.status !== 0 && checkout.stderr.includes('index.lock');
    }
    return original(cwd, args, options);
  });
  try {
    await merger.merge(candidate, 'competing');
    expect(blocked).toBe(true);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    git('checkout', '-q', 'main');
    expect(git('status', '--porcelain')).toBe('');
  } finally { spy.mockRestore(); }
});

it('aborts publication if a new linked checkout registers after the initial occupancy check', async () => {
  const { git, merger, candidate, initial, base, binding } = await ready();
  git('checkout', '-qb', 'idle');
  const linked = join(base, 'arriving');
  const tracker = git('rev-parse', binding.artifactBranch);
  const original = commands.gitText;
  const spy = vi.spyOn(commands, 'gitText').mockImplementation(async (cwd, args, options) => {
    if (args[0] === 'update-ref') git('worktree', 'add', '-q', linked, 'main');
    return original(cwd, args, options);
  });
  try {
    await expect(merger.merge(candidate, 'register')).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  } finally { spy.mockRestore(); }
  expect(git('-C', linked, 'status', '--porcelain')).toBe('');
  expect(git('rev-parse', 'main')).toBe(initial);
  expect(git('rev-parse', binding.artifactBranch)).toBe(tracker);
  git('worktree', 'remove', linked);
  expect((await merger.merge(candidate, 'register')).sha).toBe(git('rev-parse', 'main'));
});

it('rejects a conflict without writing a merge or altering the index', async () => {
  const { git, root, candidate, merger } = await ready(true);
  git('checkout', '-qb', 'idle');
  const index = readFileSync(join(root, '.git', 'index'));
  await expect(merger.merge(candidate, 'conflicts')).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(git('rev-parse', 'main')).toBe(candidate.baseSha);
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
});

it('refuses a preview and merge when Git cannot represent the complete file comparison as UTF-8', async () => {
  const { git, candidate, merger, initial, binding, connector } = await ready();
  const source = createLocalSource(binding);
  await expect(mergeTree(binding, 'main', initial)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(mergeTree(binding, initial, 'e'.repeat(40))).rejects.toMatchObject({ code: 'LOCAL_GIT_UNAVAILABLE' });
  const path = Buffer.from([0xff, 0]);
  const blob = git('rev-parse', 'main:README.md');
  const tree = await commands.gitText(binding.root, ['mktree', '-z'], {
    input: Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), path]),
  });
  const head = git('commit-tree', tree, '-p', initial, '-m', 'Non-UTF-8 file');
  git('branch', '-f', candidate.runRef, head);
  const tracker = connector.tracker(binding);
  const current = await tracker.currentHead();
  const pr = JSON.parse(git('show', `${current}:pull-requests/1.json`));
  const tip = await tracker.publish(current, 'unrepresentable', [
    jsonEntry('pull-requests/1.json', { ...pr, headSha: head, reviewedHead: null, reviewedBase: null }),
  ]);
  expect(await source.compare(initial, head)).toEqual({ complete: false, files: [] });
  await expect(source.previewPullFile({ number: 1, url: '/runs/local', headRef: candidate.runRef, headSha: head,
    headRepoId: binding.repositoryId, baseRef: 'main', baseSha: initial, state: 'open', merged: false,
    draft: true, authorLogin: null }, 'unknown')).rejects.toMatchObject({ code: 'ACCESS_UNVERIFIED' });
  await expect(merger.pin({ ...candidate, headSha: head })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(await tracker.currentHead()).toBe(tip);
  expect(git('rev-parse', 'main')).toBe(initial);
});

it('refuses a dirty checkout and a concurrent switch after preparing the transaction without blocking later writes', async () => {
  const { git, root, db, merger, candidate, initial, binding } = await ready();
  const file = join(root, 'README.md');
  writeFileSync(file, 'not ready');
  await expect(merger.merge(candidate, 'dirty')).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  git('checkout', '-qb', 'idle');
  const old = git('rev-parse', binding.artifactBranch);
  db.function('switch_to_main', () => git('checkout', '-q', 'main'));
  db.exec(`CREATE TRIGGER checkout_race AFTER INSERT ON local_git_operations
    BEGIN SELECT switch_to_main(); END`);
  await expect(merger.merge(candidate, 'raced')).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  expect(git('branch', '--show-current')).toBe('main');
  expect(git('rev-parse', 'HEAD')).toBe(initial);
  expect(readFileSync(file, 'utf8')).toBe('not ready');
  expect(git('rev-parse', binding.artifactBranch)).toBe(old);
  expect(db.prepare("SELECT 1 FROM local_git_operations WHERE state='prepared'").get()).toBeUndefined();
});

it('records a manual fast-forward only once and rejects rewritten evidence', async () => {
  const { git, merger, candidate, binding, head, initial } = await ready();
  git('merge', '--ff-only', '-q', head);
  expect(await merger.observeIntegration(candidate)).toBe('merged');
  const tip = git('rev-parse', binding.artifactBranch);
  expect(JSON.parse(git('show', `${tip}:pull-requests/1.json`))).toMatchObject({ mergedSha: head });
  expect(await merger.observeIntegration(candidate)).toBe('merged');
  expect(git('rev-parse', binding.artifactBranch)).toBe(tip);
  await expect(merger.pin(candidate)).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  await expect(merger.merge(candidate, 'late')).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  git('checkout', '-q', '--detach');
  git('branch', '-f', 'main', initial);
  await expect(merger.observeIntegration(candidate)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
});

it('refuses changed targets and ownership epochs before moving any branch', async () => {
  const { git, candidate, merger } = await ready();
  git('commit', '--allow-empty', '-qm', 'Advance base');
  const advanced = git('rev-parse', 'main');
  git('checkout', '-q', '--detach');
  await expect(merger.merge(candidate, 'stale')).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  await expect(merger.merge({ ...candidate, epoch: 2 }, 'epoch')).rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
  await expect(merger.merge({ ...candidate, baseSha: advanced }, 'unreviewed')).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  expect(git('rev-parse', 'main')).toBe(advanced);
  expect(await merger.observeIntegration(candidate)).toBe('open');
  git('branch', '-d', 'main');
  expect(await merger.observeIntegration(candidate)).toBe('unknown');
});
