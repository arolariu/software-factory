import { expect, it } from 'vitest';
import { createLocalGitConnector } from './connector.js';
import { connectedFixture, localFixture } from './fixtures.js';
import { createLocalSelections } from './selection.js';
import { jsonEntry } from './tracker.js';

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
}, 90_000);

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
  expect(selections.list(owner.id)).toEqual([]);
  expect(connector.resolve(connected.connectionId, owner)).toMatchObject({ provider: 'local_git', grantId: null });
  expect(connector.resolve(connected.connectionId, { id: 'other' })).toBeUndefined();
  expect(db.prepare('SELECT * FROM delegated_grants').all()).toEqual([]);
  const refs = git('show-ref');
  const tracker = git('rev-parse', 'software-factory-artifacts-fixture');
  connector.disconnect(connected.connectionId, owner);
  expect(connector.list(owner)).toEqual([]);
  expect(git('show-ref')).toBe(refs);
  db.exec("UPDATE identities SET login='renamed' WHERE id='actor'");
  const second = { ...input, selectionId: await selections.stageLocalSelection(owner.id, root),
    expectedArtifactHead: tracker, requestId: 'second' };
  expect(await connector.connectLocal(owner, second)).toEqual(connected);
  expect(connector.resolve(connected.connectionId, owner)?.generation).toBeGreaterThan(1);
  expect(git('show-ref')).toBe(refs);
  connector.disconnect(connected.connectionId, owner);
  db.exec("UPDATE identities SET subject='100'; UPDATE management_owner SET subject='100'");
  await expect(connector.connectLocal(owner, { ...second, requestId: 'third',
    selectionId: await selections.stageLocalSelection(owner.id, root) })).rejects.toMatchObject({
    code: 'CONNECTION_ACCOUNT_CONFLICT',
  });
  expect(git('show-ref')).toBe(refs);
}, 60_000);
