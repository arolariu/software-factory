import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import * as commands from './git.js';
import { createLocalGitConnector } from './connector.js';
import { createLocalConnectionRecords } from '../../identity/module.js';
import { connectedFixture, localFixture, localInstance } from './fixtures.js';
import { commitRefs } from './refs.js';
import { createLocalSelections } from './selection.js';
import { jsonEntry } from './tracker.js';

it('isolates two copies after a failed first operation', async () => {
  const a = await localFixture(openMigratedTestDb());
  writeFileSync(join(a.root, 'README.md'), 'private');
  a.db.exec("UPDATE identities SET login='edited'");
  a.git('branch', 'private');
  const next = a.git('commit-tree', 'HEAD^{tree}', '-p', a.initial, '-m', 'new');
  await expect(commitRefs(a.repo, [{ ref: 'main', expected: a.initial, next }]))
    .rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  expect(existsSync(join(a.repo.gitDir, 'index.lock'))).toBe(false);
  const b = await localFixture(openMigratedTestDb());
  expect(a.repo.identity).not.toBe(b.repo.identity);
  expect(readFileSync(join(b.root, 'README.md'), 'utf8')).toBe('initial\n');
  expect(b.repo.branches).toEqual(['main']);
  expect(b.db.prepare('SELECT login FROM identities').get()).toEqual({ login: 'fixture' });
  expect(b.db.pragma('foreign_keys', { simple: true })).toBe(1);
  const { base, data } = localInstance(openMigratedTestDb());
  expect(existsSync(data)).toBe(true);
  expect(existsSync(join(base, 'project'))).toBe(false);
}, 30_000);

it('verifies both bound tips together and reports tracker drift before a bad target', async () => {
  const { git, binding, connectionId, connector, owner } = await connectedFixture(openMigratedTestDb());
  const spy = vi.spyOn(commands, 'gitText');
  try {
    expect((await connector.verify(connectionId, owner)).head).toBe(binding.head);
    expect(spy.mock.calls.filter(([, args]) => args[0] === 'for-each-ref')).toHaveLength(1);
    git('branch', 'other');
    git('branch', '-f', binding.artifactBranch, 'other');
    git('symbolic-ref', 'refs/heads/main', 'refs/heads/other');
    await expect(connector.verify(connectionId, owner)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  } finally { spy.mockRestore(); }
}, 30_000);

it('keeps stable identity and alias across a move, and does not replace its pinned lineage with a different copy', async () => {
  const { db, connector, owner, connectionId, initial, base, binding, git, root } = await connectedFixture(openMigratedTestDb());
  const records = createLocalConnectionRecords(db);
  expect(() => records.owner('not-an-owner')).toThrow('ACCESS_DENIED');
  expect(() => records.attach('not-an-owner', binding.repositoryId, connectionId, 1, 'replacement')).toThrow('ACCESS_DENIED');
  expect(() => records.attach(owner.id, binding.repositoryId, 'wrong', 2, 'replacement')).toThrow('LOCAL_GIT_CHANGED');
  expect(() => records.retire(owner.id, 'not-a-connection')).toThrow('NOT_FOUND');
  const folder = join(base, 'copy.git');
  git('clone', '--mirror', '--no-local', '-q', root, folder);
  const item = await connector.workItems(connectionId, owner).create({ title: 'Keep me', requestId: 'keep' });
  const reconnect = { selectionId: await connector.selections.stageLocalSelection(owner.id, folder), targetBranch: 'main',
    expectedTargetSha: initial, expectedArtifactHead: binding.head, confirmed: true as const, connectionId, requestId: 'moved' };
  await expect(connector.connectLocal(owner, reconnect)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  expect((await connector.workItems(connectionId, owner).issue(item.key, 1, null)).issue.title).toBe('Keep me');
  expect(connector.requireBinding(connectionId, owner).generation).toBe(1);
}, 60_000);

it('uses a stable fallback artifact locator without a login and rejects a different directory at selection time', async () => {
  const { db, data, root, git, initial } = await localFixture(openMigratedTestDb());
  db.exec('UPDATE identities SET login=NULL');
  const selections = createLocalSelections(db, data);
  const connector = createLocalGitConnector(db, selections);
  const selectionId = await selections.stageLocalSelection('owner', root);
  const owner = { id: 'owner' };
  const { connectionId } = await connector.connectLocal(owner, { selectionId, targetBranch: 'main',
    expectedTargetSha: initial, expectedArtifactHead: null, requestId: 'alias', confirmed: true });
  const { artifactBranch } = connector.requireBinding(connectionId, owner);
  expect(artifactBranch).toMatch(/^software-factory-artifacts-owner-[a-f0-9]{8}$/);
  const next = await selections.stageLocalSelection('owner', root);
  expect((await selections.resolve('owner', { selectionId: next })).preview.artifactBranch).toBe(artifactBranch);
  db.prepare('UPDATE local_git_selections SET fs_identity=? WHERE id=?').run('old', next);
  await expect(selections.resolve('owner', { selectionId: next })).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  expect(git('rev-parse', 'HEAD')).toBe(initial);
}, 45_000);

it('does not adopt a tracker grafted onto project history or an unrelated branch receipt', async () => {
  const { git, binding, initial, root, owner, connector } = await connectedFixture(openMigratedTestDb());
  const { db, data } = localInstance(openMigratedTestDb());
  const selections = createLocalSelections(db, data);
  const fresh = createLocalGitConnector(db, selections);
  const selectionId = await selections.stageLocalSelection(owner.id, root);
  const adopt = (expectedArtifactHead: string) => fresh.connectLocal(owner, {
    selectionId, requestId: 'copy', targetBranch: 'main', expectedTargetSha: initial,
    expectedArtifactHead, confirmed: true,
  });
  const graft = git('commit-tree', `${binding.head}^{tree}`, '-p', initial, '-m', 'Non-orphan tracker');
  git('branch', '-f', binding.artifactBranch, graft);
  await expect(adopt(graft)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  git('branch', '-f', binding.artifactBranch, binding.head);
  const tip = await connector.tracker(binding).publish(binding.head, 'unlinked', [
    jsonEntry('local/branches/orphan.json', { ref: 'factory/issue-1-orphan', head: initial, base: initial, epoch: 1 }),
  ]);
  await expect(adopt(tip)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  expect(fresh.list(owner)).toEqual([]);
  expect(git('rev-parse', binding.artifactBranch)).toBe(tip);
}, 60_000);

it('refuses an indirect target before creating a tracker, and rechecks changed Git configuration before writes', async () => {
  const { git, data, root, db, initial } = await localFixture(openMigratedTestDb());
  const owner = { id: 'owner' };
  const selections = createLocalSelections(db, data);
  const connector = createLocalGitConnector(db, selections);
  git('symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
  const selectionId = await selections.stageLocalSelection(owner.id, root);
  const input = { selectionId, targetBranch: 'alias', expectedTargetSha: initial, expectedArtifactHead: null,
    requestId: 'indirect', confirmed: true as const };
  await expect(connector.connectLocal(owner, input)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  expect(git('branch', '--format=%(refname:short)')).not.toContain('software-factory-artifacts-');
  const { connectionId } = await connector.connectLocal(owner, { ...input, targetBranch: 'main', requestId: 'main' });
  const items = connector.workItems(connectionId, owner);
  const before = git('show-ref');
  git('config', 'remote.origin.promisor', 'true');
  await expect(connector.verify(connectionId, owner)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  await expect(items.create({ title: 'Blocked', requestId: 'changed' })).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  expect(git('show-ref')).toBe(before);
}, 60_000);

it('does not initialize the artifact ref if the target changes after the last inspection', async () => {
  const { git, db, data, root, initial } = await localFixture(openMigratedTestDb());
  const selections = createLocalSelections(db, data);
  const connector = createLocalGitConnector(db, selections);
  const selectionId = await selections.stageLocalSelection('owner', root);
  const next = git('commit-tree', 'HEAD^{tree}', '-p', initial, '-m', 'Owner update');
  db.function('move_target', () => git('update-ref', 'refs/heads/main', next, initial));
  db.exec(`CREATE TRIGGER race AFTER INSERT ON local_git_operations WHEN NEW.request_id='init:connect'
    BEGIN SELECT move_target(); END`);
  await expect(connector.connectLocal({ id: 'owner' }, { requestId: 'connect', selectionId, targetBranch: 'main',
    expectedTargetSha: initial, expectedArtifactHead: null, confirmed: true })).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  expect(git('rev-parse', 'main')).toBe(next);
  expect(git('branch', '--format=%(refname:short)')).toBe('main');
  expect(connector.list({ id: 'owner' })).toEqual([]);
}, 30_000);

it('will not adopt a tracker with missing issue records, counter rollback, or an unreferenced history entry', async () => {
  const fixture = await connectedFixture(openMigratedTestDb());
  const { connector, binding, initial, git, owner, root } = fixture;
  const tracker = connector.tracker(binding);
  const counter = jsonEntry('local/counters.json', { nextIssue: 2, nextPull: 1 });
  await tracker.publish(binding.head, 'gap', [counter]);
  async function importCopy() {
    const { db, data } = localInstance(openMigratedTestDb());
    const selections = createLocalSelections(db, data);
    const fresh = createLocalGitConnector(db, selections);
    const selectionId = await selections.stageLocalSelection(owner.id, root);
    await expect(fresh.connectLocal(owner, { selectionId, expectedTargetSha: initial, requestId: 'adopt',
      targetBranch: 'main', confirmed: true, expectedArtifactHead: git('rev-parse', binding.artifactBranch) }))
      .rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
    expect(fresh.list(owner)).toEqual([]);
  }
  await importCopy();
  await tracker.publish(await tracker.currentHead(), 'rollback', [
    jsonEntry('local/counters.json', { nextIssue: 1, nextPull: 1 }),
    jsonEntry('work-items/1.json', { key: '1' }),
  ]);
  await importCopy();
  await tracker.publish(await tracker.currentHead(), 'orphan', [jsonEntry('history/absent/plans/1.json', {})]);
  await importCopy();
}, 90_000);

it('binds the approved tips once, without an OAuth grant, and reconnects only to the same tracker', async () => {
  const { db, git, data, root, initial } = await localFixture(openMigratedTestDb());
  const owner = { id: 'owner' };
  const selections = createLocalSelections(db, data);
  const connector = createLocalGitConnector(db, selections);
  const selectionId = await selections.stageLocalSelection(owner.id, root);
  const input = { selectionId, targetBranch: 'main', expectedTargetSha: initial,
    expectedArtifactHead: null, requestId: 'first', confirmed: true as const };
  await expect(connector.connectLocal(owner, { ...input, expectedTargetSha: 'a'.repeat(40) }))
    .rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  expect(git('branch', '--format=%(refname:short)')).toBe('main');
  const connected = await connector.connectLocal(owner, input);
  expect(await connector.connectLocal(owner, input)).toEqual(connected);
  await expect(connector.connectLocal(owner, { ...input, targetBranch: 'other' })).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
  expect(() => selections.consume(owner.id, input.selectionId)).toThrow('NOT_FOUND');
  expect(selections.list(owner.id)).toEqual([]);
  expect(connector.resolve(connected.connectionId, owner)).toMatchObject({ provider: 'local_git', grantId: null });
  expect(connector.resolve(connected.connectionId, { id: 'other' })).toBeUndefined();
  expect(db.prepare('SELECT * FROM delegated_grants').all()).toEqual([]);
  const refs = git('show-ref');
  const tracker = git('rev-parse', 'software-factory-artifacts-fixture');
  const duplicate = { ...input, selectionId: await selections.stageLocalSelection(owner.id, root),
    expectedArtifactHead: tracker, requestId: 'duplicate' };
  await expect(connector.connectLocal(owner, duplicate)).rejects.toMatchObject({ code: 'CONNECTION_ACCOUNT_CONFLICT' });
  await expect(connector.connectLocal(owner, { ...duplicate, connectionId: 'different' }))
    .rejects.toMatchObject({ code: 'CONNECTION_ACCOUNT_CONFLICT' });
  await expect(connector.connectLocal(owner, { ...duplicate, expectedArtifactHead: null }))
    .rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  connector.disconnect(connected.connectionId, owner);
  expect(() => connector.disconnect(connected.connectionId, owner)).toThrow('NOT_FOUND');
  expect(() => connector.workItems(connected.connectionId, owner)).toThrow('NOT_FOUND');
  expect(connector.list(owner)).toEqual([]);
  expect(git('show-ref')).toBe(refs);
  db.exec("UPDATE identities SET login='renamed' WHERE id='actor'");
  const second = { ...input, selectionId: await selections.stageLocalSelection(owner.id, root),
    expectedArtifactHead: tracker, requestId: 'second' };
  expect(await connector.connectLocal(owner, second)).toEqual(connected);
  expect(connector.resolve(connected.connectionId, owner)?.generation).toBeGreaterThan(1);
  expect(connector.list(owner)).toMatchObject([{
    id: connected.connectionId, generation: connector.resolve(connected.connectionId, owner)?.generation,
  }]);
  expect(git('show-ref')).toBe(refs);
  connector.disconnect(connected.connectionId, owner);
  db.exec("UPDATE identities SET subject='100'; UPDATE management_owner SET subject='100'");
  await expect(connector.connectLocal(owner, { ...second, requestId: 'third',
    selectionId: await selections.stageLocalSelection(owner.id, root) })).rejects.toMatchObject({
    code: 'CONNECTION_ACCOUNT_CONFLICT',
  });
  expect(git('show-ref')).toBe(refs);
}, 60_000);

it('holds writes when a local target or tracker disappears and never reinitializes it on reconnect', async () => {
  const { owner, connector, binding, git, initial, connectionId, root } = await connectedFixture(openMigratedTestDb());
  const items = connector.workItems(connectionId, owner);
  git('checkout', '-qb', 'other');
  git('branch', '-d', 'main');
  await expect(connector.verify(connectionId, owner)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  git('branch', 'main', initial);
  const external = git('commit-tree', `${binding.head}^{tree}`, '-p', binding.head, '-m', 'Unrecognized');
  git('branch', '-f', binding.artifactBranch, external);
  await expect(connector.verify(connectionId, owner)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  expect(connector.list(owner)[0]?.access).toBe('unchecked');
  await expect(items.issues()).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  await expect(items.create({ title: 'Hold', requestId: 'dirty' })).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  git('branch', '-D', binding.artifactBranch);
  await expect(connector.verify(connectionId, owner)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  await expect(connector.connectLocal(owner, { connectionId, targetBranch: 'main', expectedTargetSha: initial,
    requestId: 'restore', confirmed: true, expectedArtifactHead: null,
    selectionId: await connector.selections.stageLocalSelection(owner.id, root) })).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  expect(git('branch', '--format=%(refname:short)')).not.toContain(binding.artifactBranch);
  git('branch', binding.artifactBranch, binding.head);
  git('branch', 'software-factory-artifacts-second', external);
  const selectionId = await connector.selections.stageLocalSelection(owner.id, root);
  await expect(connector.selections.resolve(owner.id, { selectionId })).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
}, 65_000);
