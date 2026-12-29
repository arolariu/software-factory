import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createLocalGitConnector } from './connector.js';
import { createLocalConnectionRecords } from '../../identity/module.js';
import { connectedFixture, localFixture } from './fixtures.test-helper.js';
import { createLocalSelections } from './selection.js';
import { jsonEntry } from './tracker.js';
import * as trackerReads from './tracker.js';
import * as refs from './refs.js';

// Each test starts many Git processes, which is slow on Windows.
vi.setConfig({ testTimeout: 300_000 });

it('retries an observation after a confirmed concurrent tracker advancement', async () => {
  const { connector, owner, connectionId } = await connectedFixture();
  const original = trackerReads.listRecords;
  const spy = vi.spyOn(trackerReads, 'listRecords').mockImplementationOnce(async (...args) => {
    await connector.workItems(connectionId, owner).create({ title: 'Concurrent', requestId: 'second' });
    return original(...args);
  });
  try {
    const [items] = await connector.readSnapshot(connectionId, owner);
    expect(items).toMatchObject({ status: 'fulfilled', value: [{ title: 'Concurrent' }] });
  } finally { spy.mockRestore(); }
});

it('distinguishes a concurrent prepared ref update from confirmed tracker drift', async () => {
  const { db, connector, owner, connectionId, binding, git } = await connectedFixture();
  await connector.workItems(connectionId, owner).create({ title: 'Race', requestId: 'race' });
  const original = refs.branchHead;
  const spy = vi.spyOn(refs, 'branchHead').mockImplementationOnce(async (...args) => {
    db.exec(`DROP TRIGGER local_git_operations_confirmed_final;
      UPDATE local_git_operations SET state='prepared' WHERE request_id='issue:race'`);
    db.prepare('UPDATE local_git_bindings SET head=? WHERE connection_id=?').run(binding.head, connectionId);
    return original(...args);
  });
  try {
    await expect(connector.inspectSnapshot(connectionId, owner)).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' });
    expect(connector.list(owner)[0]?.access).toBe('checked');
  } finally { spy.mockRestore(); }
  await connector.verify(connectionId, owner);
  git('update-ref', `refs/heads/${binding.artifactBranch}`, binding.head);
  await expect(connector.inspectSnapshot(connectionId, owner)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  expect(connector.list(owner)[0]?.access).toBe('unchecked');
});

it('observes a prepared local operation without settling it or writing refs', async () => {
  const { db, connector, owner, connectionId, binding, git } = await connectedFixture();
  await connector.workItems(connectionId, owner).create({ title: 'Published', requestId: 'pending' });
  const showRefs = () => git('show-ref');
  const before = showRefs();
  const [issues, pulls] = await connector.readSnapshot(connectionId, owner);
  expect(issues).toMatchObject({ status: 'fulfilled', value: [{ title: 'Published' }] });
  expect(pulls).toEqual({ status: 'fulfilled', value: [] });
  db.exec(`DROP TRIGGER local_git_operations_confirmed_final;
    UPDATE local_git_operations SET state='prepared' WHERE request_id='issue:pending'`);
  const pending = () => db.prepare("SELECT state FROM local_git_operations WHERE request_id='issue:pending'").pluck().get();
  await expect(connector.readSnapshot(connectionId, owner)).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' });
  expect(pending()).toBe('prepared');
  expect(showRefs()).toBe(before);
  git('update-ref', `refs/heads/${binding.artifactBranch}`, binding.head);
  db.prepare('UPDATE local_git_bindings SET head=? WHERE connection_id=?').run(binding.head, connectionId);
  const prior = showRefs();
  await expect(connector.inspectSnapshot(connectionId, owner)).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_NEEDS_RECOVERY' });
  expect(showRefs()).toBe(prior);
  expect(pending()).toBe('prepared');
  git('update-ref', `refs/heads/${binding.artifactBranch}`,
    db.prepare("SELECT intended_head FROM local_git_operations WHERE request_id='issue:pending'").pluck().get() as string);
  await connector.verify(connectionId, owner);
  expect(pending()).toBe('confirmed');
  expect(showRefs()).toBe(before);
});

it('keeps stable identity and alias across a move, and does not replace its pinned lineage with a different copy', async () => {
  const { db, connector, owner, connectionId, initial, base, binding, git, root } = await connectedFixture();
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
});

it('uses a stable fallback artifact locator without a login and rejects a different directory at selection time', async () => {
  const { db, data, root, git, initial } = await localFixture();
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
});

it('does not adopt a tracker grafted onto project history or an unrelated branch receipt', async () => {
  const { git, binding, initial, root, owner, connector } = await connectedFixture();
  const { db, data } = await localFixture();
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
});

it('refuses an indirect target before creating a tracker, and rechecks changed Git configuration before writes', async () => {
  const { git, data, root, db, initial } = await localFixture();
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
});

it('does not initialize the artifact ref if the target changes after the last inspection', async () => {
  const { git, db, data, root, initial } = await localFixture();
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
});

it('will not adopt a tracker with missing issue records, counter rollback, or an unreferenced history entry', async () => {
  const fixture = await connectedFixture();
  const { connector, binding, initial, git, owner, root } = fixture;
  const tracker = connector.tracker(binding);
  const counter = jsonEntry('local/counters.json', { nextIssue: 2, nextPull: 1 });
  await tracker.publish(binding.head, 'gap', [counter]);
  async function importCopy() {
    const { db, data } = await localFixture();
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
});

it('binds the approved tips once, without an OAuth grant, and reconnects only to the same tracker', async () => {
  const { db, git, data, root, initial } = await localFixture();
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
});

it('holds writes when a local target or tracker disappears and never reinitializes it on reconnect', async () => {
  const { owner, connector, binding, git, initial, connectionId, root } = await connectedFixture();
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
});
