import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { LocalCounters } from '../../../../shared/slices/artifacts/local-records.js';
import { connectedFixture, localFixture } from './fixtures.js';
import * as commands from './git.js';
import { assertUnoccupied, branchHead, branchRef, commitRefs, isAncestor, observeHeads } from './refs.js';
import { createLocalGitStore } from './store.js';
import { createTracker, initialRecords, jsonEntry, listRecords, openTrackerView, readRecord, trackerPaths } from './tracker.js';

it('reads nine records in 4/4/1 groups and keeps each view pinned to its commit', async () => {
  const { binding, connector } = await connectedFixture(openMigratedTestDb());
  const tracker = connector.tracker(binding);
  const original = await openTrackerView(binding, binding.head);
  const keys = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const tip = await tracker.publish(binding.head, 'seed', keys.map(key =>
    jsonEntry(`work-items/${key}.json`, { nextIssue: key, nextPull: 1 })));
  const current = await openTrackerView(binding, tip);
  const spy = vi.spyOn(commands, 'gitBytes');
  try {
    expect(await listRecords(original, 'work-items/', LocalCounters)).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    const rows = await listRecords(current, 'work-items/', LocalCounters);
    expect(rows.map(row => row.nextIssue)).toEqual(keys);
    expect(spy.mock.calls.map(([, args]) => args[1])).toEqual(['--batch', '--batch', 'blob']);
    await expect(current.bytes(['work-items/10.json'])).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
    await expect(listRecords(current, 'manifest', LocalCounters)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  } finally { spy.mockRestore(); }
}, 60_000);

it('rejects ambiguous tracker paths before choosing a blob', async () => {
  const { repo, initial } = await localFixture(openMigratedTestDb());
  const tree = ['a', 'b'].map(id => `100644 blob ${id.repeat(40)}\tmanifest.json\0`).join('');
  const spy = vi.spyOn(commands, 'gitText').mockResolvedValueOnce(tree);
  try {
    await expect(openTrackerView(repo, initial)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  } finally { spy.mockRestore(); }
}, 30_000);

it('reads only exact direct refs and never reuses a prior observation', async () => {
  const { repo, initial, git } = await localFixture(openMigratedTestDb());
  git('branch', 'topic/child');
  const spy = vi.spyOn(commands, 'gitText');
  try {
    const first = await observeHeads(repo, ['main', 'topic']);
    expect([first('main'), first('topic')]).toEqual([initial, null]);
    expect(spy.mock.calls.filter(([, args]) => args[0] === 'for-each-ref')).toHaveLength(1);
    expect(() => first('unrequested')).toThrow('INVALID_REQUEST');
    expect(await branchHead(repo, 'later')).toBeNull();
    git('branch', 'later', initial);
    expect(await branchHead(repo, 'later')).toBe(initial);
    const next = git('commit-tree', 'HEAD^{tree}', '-p', initial, '-m', 'advance');
    git('branch', '-f', 'later', next);
    expect((await observeHeads(repo, ['later', 'later']))('later')).toBe(next);
    git('symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
    const pair = await observeHeads(repo, ['main', 'alias']);
    expect(pair('main')).toBe(initial);
    expect(() => pair('alias')).toThrow('LOCAL_GIT_UNSAFE');
    unlinkSync(join(repo.gitDir, 'HEAD'));
    await expect(observeHeads(repo, ['main'])).rejects.toMatchObject({ code: 'LOCAL_GIT_UNAVAILABLE' });
  } finally { spy.mockRestore(); }
});

it('creates an orphan, reconciles a lost response and never changes the checkout', async () => {
  const { db, git, root, repo, initial } = await localFixture(openMigratedTestDb());
  const artifactBranch = 'software-factory-artifacts-fixture';
  const target = { ...repo, ownerId: 'owner', repositoryId: '7cc6f49d-d28e-4500-9d41-a308a47ae88c',
    generation: 1, artifactBranch, connectionId: 'local', targetBranch: 'main' };
  const tracker = createTracker(db, target);
  const index = readFileSync(join(root, '.git', 'index'));
  writeFileSync(join(root, 'README.md'), 'not committed');
  const entries = initialRecords(target.repositoryId, 'fixture', '2'.repeat(64));
  const head = await tracker.publish(null, 'init', entries);
  expect(git('rev-list', '--parents', '-1', artifactBranch)).toBe(head);
  expect(git('ls-tree', '-r', '--name-only', head).split('\n')).toEqual(['local/counters.json', 'manifest.json']);
  expect((await tracker.readTracker(head)).manifest.repositoryId).toBe(target.repositoryId);
  db.exec("UPDATE local_git_operations SET state='prepared' WHERE request_id='init'");
  expect(await tracker.publish(null, 'init', entries)).toBe(head);
  expect(git('rev-list', '--count', artifactBranch)).toBe('1');
  expect(git('rev-parse', 'HEAD')).toBe(initial);
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
  expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('not committed');
  await expect(tracker.publish(null, 'different', entries)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
}, 30_000);

it('refuses occupied, symbolic and stale refs and does not partially apply a batch', async () => {
  const { repo, git, initial } = await localFixture(openMigratedTestDb());
  git('branch', 'other');
  git('symbolic-ref', 'refs/heads/indirect', 'refs/heads/other');
  const next = git('commit-tree', 'HEAD^{tree}', '-p', initial, '-m', 'new');
  for (const branch of ['main', 'indirect']) {
    await expect(commitRefs(repo, [{ ref: branch, expected: initial, next }])).rejects.toMatchObject({
      code: branch === 'main' ? 'LOCAL_GIT_CHECKED_OUT' : 'LOCAL_GIT_UNSAFE',
    });
  }
  await expect(commitRefs(repo, [
    { ref: 'other', expected: initial, next }, { ref: 'main', expected: next },
  ])).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  expect(git('rev-parse', 'other')).toBe(initial);
  expect(git('rev-parse', 'HEAD')).toBe(initial);
}, 30_000);

it('reconciles a prepared branch publication only when every written ref agrees with the receipt', async () => {
  const { db, git, binding, connector, owner, initial, connectionId } = await connectedFixture(openMigratedTestDb());
  const tracker = connector.tracker(binding);
  const store = createLocalGitStore(db);
  const next = git('commit-tree', 'HEAD^{tree}', '-p', initial, '-m', 'Run change');
  const mutation = () => tracker.write('push', ['work', next], async () => ({
    value: next, entries: [jsonEntry('local/branches/run.json', { head: next })],
    refs: [{ ref: 'work', expected: null, next }, { ref: 'main', expected: initial }],
  }));
  db.exec(`CREATE TRIGGER interrupted AFTER INSERT ON local_git_operations
    BEGIN UPDATE local_git_bindings SET head='${initial}'; END`);
  await expect(mutation()).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  db.exec('DROP TRIGGER interrupted');
  db.prepare('UPDATE local_git_bindings SET head=?').run(binding.head);
  expect(() => connector.disconnect(connectionId, owner)).toThrow('ARTIFACT_BRANCH_NEEDS_RECOVERY');
  await expect(tracker.publish(binding.head, 'other', [])).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' });
  git('branch', 'work', initial);
  await expect(tracker.reconcile()).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  git('branch', '-D', 'work');
  await tracker.reconcile();
  expect(store.operation(owner.id, 'push')?.state).toBe('failed');
  expect(git('rev-parse', binding.artifactBranch)).toBe(binding.head);
  const result = await mutation();
  expect(result.value).toBe(next);
  db.prepare("UPDATE local_git_operations SET state='prepared' WHERE request_id='push'").run();
  db.prepare('UPDATE local_git_bindings SET head=?').run(binding.head);
  git('branch', '-f', 'work', initial);
  await expect(mutation()).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  const external = git('commit-tree', `${result.head}^{tree}`, '-p', result.head, '-m', 'Unknown write');
  git('branch', '-f', binding.artifactBranch, external);
  await expect(tracker.reconcile()).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  await expect(mutation()).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  git('branch', '-f', binding.artifactBranch, result.head);
  git('branch', '-f', 'work', git('commit-tree', 'HEAD^{tree}', '-p', next, '-m', 'Fast forward'));
  await tracker.reconcile();
  expect(await tracker.currentHead()).toBe(result.head);
  expect(store.operation(owner.id, 'push')?.state).toBe('confirmed');
}, 90_000);

it('cannot reserve a write after its owner disconnects during preparation', async () => {
  const { db, connector, owner, connectionId, binding, root, git, initial } = await connectedFixture(openMigratedTestDb());
  const tracker = connector.tracker(binding);
  await expect(tracker.write('late', 'issue', async () => {
    connector.disconnect(connectionId, owner);
    return { entries: [jsonEntry('local/counters.json', { nextIssue: 2, nextPull: 1 })], value: '1' };
  })).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  expect(createLocalGitStore(db).pending(owner.id, binding.repositoryId)).toBeUndefined();
  expect(git('rev-parse', binding.artifactBranch)).toBe(binding.head);
  const result = await connector.connectLocal(owner, { requestId: 'restore', targetBranch: 'main',
    expectedArtifactHead: binding.head, expectedTargetSha: initial, confirmed: true,
    selectionId: await connector.selections.stageLocalSelection(owner.id, root) });
  expect(result.connectionId).toBe(connectionId);
  expect((await connector.workItems(connectionId, owner).create({ title: 'After reconnect', requestId: 'new' })).key).toBe('1');
}, 60_000);

it('refuses destructive record rewrites and malformed trees, and deduplicates identical bytes', async () => {
  const { git, binding, connector, db, initial } = await connectedFixture(openMigratedTestDb());
  const tracker = connector.tracker(binding);
  const record = jsonEntry('history/one/plans/1.json', { plan: 'First' });
  const tip = await tracker.publish(binding.head, 'first', [record]);
  expect(await tracker.publish(tip, 'same', [record])).toBe(tip);
  await expect(tracker.publish(tip, 'replace', [jsonEntry(record.path, { plan: 'Replacement' })]))
    .rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  await expect(tracker.publish(tip, 'duplicate', [record, record])).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(tracker.publish(tip, 'oversized', [{ ...record, bytes: Buffer.alloc(524_289) }]))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(git('rev-parse', binding.artifactBranch)).toBe(tip);
  await expect(createTracker(db, { ...binding, repositoryId: 'different' }).readTracker(tip))
    .rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  await expect(createTracker(db, { ...binding, generation: 2 }).currentHead()).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  expect(() => initialRecords('not-an-id', 'fixture', 'bad')).toThrow('INVALID_REQUEST');
  await expect(trackerPaths(binding, 'main')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(readRecord(binding, 'HEAD', 'manifest.json', LocalCounters)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(readRecord(binding, initial, 'manifest.json', LocalCounters)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNAVAILABLE' });
  await expect(trackerPaths(binding, initial)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  git('update-index', '--chmod=+x', 'README.md');
  git('commit', '-qm', 'Executable mode');
  await expect(trackerPaths(binding, git('rev-parse', 'HEAD'))).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  const malformed = await tracker.publish(tip, 'broken-json', [{ path: 'local/counters.json', bytes: Buffer.from('{') }]);
  await expect(tracker.readTracker(malformed)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
}, 75_000);

it('keeps Git locks intact and refuses invalid, non-fast-forward and ambiguous worktree updates', async () => {
  const { git, repo, initial } = await localFixture(openMigratedTestDb());
  for (const invalid of ['bad name', 'a..b', 'a@{0}', '-flag', 'trailing.', 'a/.b', 'a.lock', '']) {
    expect(() => branchRef(invalid)).toThrow('INVALID_REQUEST');
  }
  await expect(isAncestor(repo, 'HEAD', initial)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(isAncestor(repo, initial, 'a'.repeat(40))).rejects.toMatchObject({ code: 'LOCAL_GIT_UNAVAILABLE' });
  for (const change of [{ expected: 'HEAD' }, { expected: initial, next: 'HEAD' }]) {
    await expect(commitRefs(repo, [{ ref: 'work', ...change }])).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  }
  const next = git('commit-tree', 'HEAD^{tree}', '-p', initial, '-m', 'change');
  git('branch', 'work', next);
  await expect(commitRefs(repo, [{ ref: 'work', expected: next, next: initial }]))
    .rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  const indexLock = join(repo.gitDir, 'index.lock');
  writeFileSync(indexLock, 'owned by another process');
  await expect(commitRefs(repo, [{ ref: 'create', expected: null, next }])).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  expect(readFileSync(indexLock, 'utf8')).toBe('owned by another process');
  unlinkSync(indexLock);
  const linked = join(repo.gitDir, 'worktrees');
  writeFileSync(linked, 'unknown');
  await expect(assertUnoccupied(repo, ['create'])).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  unlinkSync(linked);
  mkdirSync(linked);
  writeFileSync(join(linked, 'partial'), 'not a worktree');
  await expect(assertUnoccupied(repo, ['create'])).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  expect(git('rev-parse', 'work')).toBe(next);
}, 45_000);
