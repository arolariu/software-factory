import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { connectedFixture } from './fixtures.js';

import { runService } from './pulls.test-helper.js';

it('resumes the original run only on the newly confirmed binding after a repository move', async () => {
  const fixture = await connectedFixture(openMigratedTestDb());
  const { connector, owner, connectionId, binding, git, initial, root, base } = fixture;
  const service = runService(fixture);
  const oldItems = connector.workItems(connectionId, owner);
  await oldItems.create({ requestId: 'issue', title: 'Move without losing a run' });
  const { runId } = await service.runs.port.start(owner, connectionId, {
    workMode: 'factory_managed', workItemKey: '1', startRequestId: 'start', copilotAccountId: 'model',
  });
  const writer = service.runs.localCheckpointWriter(owner, connectionId)!;
  await expect(writer(runId, 99)).rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
  const head = git('rev-parse', binding.artifactBranch);
  const next = join(base, 'moved');
  renameSync(root, next);
  await expect(service.runs.port.refresh!(owner, runId)).rejects.toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  expect(service.launches).toHaveLength(0);
  await connector.connectLocal(owner, { connectionId, requestId: 'move', targetBranch: 'main',
    selectionId: await connector.selections.stageLocalSelection(owner.id, next),
    expectedTargetSha: initial, expectedArtifactHead: head, confirmed: true });
  await expect(oldItems.create({ title: 'Stale', requestId: 'stale' })).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  await service.runs.port.refresh!(owner, runId);
  expect(service.store.run(runId)).toMatchObject({ state: 'planning', connectionGeneration: 2, ownershipEpoch: 1 });
  expect(service.launches).toHaveLength(1);
  expect(await connector.workItems(connectionId, owner).issues()).toHaveLength(1);
}, 90_000);

it('retries the initial planner from the base when the private checkout has never published a branch', async () => {
  const fixture = await connectedFixture(openMigratedTestDb());
  const { owner, connectionId, connector, initial } = fixture;
  const { runs, store, launches } = runService(fixture);
  const items = connector.workItems(connectionId, owner);
  await items.create({ requestId: 'create', title: 'Planning retry' });
  const { runId } = await runs.port.start(owner, connectionId, {
    workMode: 'factory_managed', workItemKey: '1', startRequestId: 'start', copilotAccountId: 'model',
  });
  await runs.port.refresh!(owner, runId);
  expect(store.workspace(runId)).toMatchObject({ headSha: initial, pushedSha: null });
  await runs.port.refresh!(owner, runId);
  expect(store.run(runId)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
  await runs.port.act(owner, runId, { requestId: 'retry', action: 'retry_planning' });
  await runs.port.refresh!(owner, runId);
  expect(launches.map((turn) => turn.passKind)).toEqual(['planner_initial', 'planner_initial']);
  expect(store.run(runId)).toMatchObject({ state: 'planning', pull: null });
  expect(await items.pullRequests()).toEqual([]);
}, 90_000);

it('plans from the issue revision in the first checkpoint rather than a later edit or closure', async () => {
  const fixture = await connectedFixture(openMigratedTestDb());
  const { connector, connectionId, owner, binding } = fixture;
  const { runs, launches } = runService(fixture);
  const items = connector.workItems(connectionId, owner);
  await items.create({ requestId: 'create', title: 'First title', body: 'First body' });
  await items.update('1', { requestId: 'before', expectedRevision: '1', changes: { title: 'Approved scope', body: 'Add CLI help' } });
  const { runId } = await runs.port.start(owner, connectionId, {
    workMode: 'factory_managed', workItemKey: '1', startRequestId: 'start', copilotAccountId: 'model',
  });
  await items.update('1', { requestId: 'after', expectedRevision: '2', changes: { title: 'Different scope', body: 'Change the output' } });
  await items.close('1', '3', 'close');
  await runs.port.refresh!(owner, runId);
  expect(launches[0]?.toolContext?.issueTitle).toBe('Approved scope');
  expect(launches[0]?.prompt.includes('Add CLI help')).toBe(true);
  expect(launches[0]?.prompt.includes('Change the output')).toBe(false);
  expect((await connector.checkpoints(binding).read(runId)).snapshot.issueRevision).toBe(2);
  expect((await items.issue('1', 1, null)).issue).toMatchObject({ title: 'Different scope', state: 'closed' });
}, 75_000);
