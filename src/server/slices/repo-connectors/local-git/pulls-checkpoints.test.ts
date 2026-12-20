import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { LocalPull } from '../../../../shared/slices/artifacts/local-records.js';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { connectedFixture } from './fixtures.js';
import * as commands from './git.js';
import { jsonEntry } from './tracker.js';
import { validateCheckpointLinks } from './checkpoints.js';

import { runService } from './pulls.test-helper.js';

it('fences stale checkpoint writers and refuses to replace, drop or replay earlier history', async () => {
  const fixture = await connectedFixture(openMigratedTestDb());
  const { connector, owner, connectionId, binding, git, initial } = fixture;
  const { runs, store } = runService(fixture);
  await connector.workItems(connectionId, owner).create({ requestId: 'create', title: 'Guide' });
  const checkpoints = connector.checkpoints(binding);
  await expect(checkpoints.read('missing')).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  const { runId } = await runs.port.start(owner, connectionId, {
    workMode: 'factory_managed', workItemKey: '1', startRequestId: 'start', copilotAccountId: 'model',
  });
  const first = store.run(runId)!;
  store.appendRevision(runId, { summary: 'Add help', pieces: [{ id: 'help', title: 'Help', scope: 'CLI',
    acceptanceChecks: ['Shows usage'], dependsOn: [] }] }, { headSha: initial, outsideFiles: 0 });
  store.transition(runId, ['planning'], 'awaiting_approval');
  const text = vi.spyOn(commands, 'gitText');
  try {
    await runs.localCheckpointWriter(owner, connectionId)!(runId, first.snapshotVersion);
    const heads = text.mock.calls.filter(([, args]) => args[0] === 'ls-tree').map(([, args]) => args[2]);
    expect(heads).toHaveLength(2);
    expect(heads[0]).not.toBe(heads[1]);
  } finally { text.mockRestore(); }
  const { snapshot, history, headSha } = await checkpoints.read(runId);
  expect(history).toHaveLength(1);
  const next = { ...store.run(runId)!, snapshotVersion: snapshot.snapshotVersion + 1 };
  const write = (run: typeof next, entries = history) => checkpoints.write(run, () => ({
    summary: { ...snapshot, snapshotVersion: run.snapshotVersion }, history: entries,
  }));
  for (const stale of [first, { ...next, remoteBlobSha: null }, { ...next, ownerDeviceId: 'another' },
    { ...next, ownershipEpoch: 2 }]) {
    await expect(write(stale)).rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
  }
  await expect(write(next, [])).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  await expect(write(next, [{ ...history[0]!, bytes: Buffer.from('changed') }])).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  await expect(checkpoints.claim(runId, binding.head, Buffer.from('{}'), initial, snapshot.runRef, null))
    .rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
  expect(git('rev-parse', binding.artifactBranch)).toBe(headSha);
  expect((await checkpoints.read(runId)).history).toEqual(history);
}, 90_000);

it('reconciles an acknowledged Git checkpoint when startup has already advanced the local version', async () => {
  const fixture = await connectedFixture(openMigratedTestDb());
  const { connector, owner, connectionId, binding, db, git } = fixture;
  const { runs, store, launches } = runService(fixture);
  await connector.workItems(connectionId, owner).create({ requestId: 'issue', title: 'Interrupted' });
  const { runId } = await runs.port.start(owner, connectionId, {
    workMode: 'factory_managed', workItemKey: '1', startRequestId: 'start', copilotAccountId: 'model',
  });
  const first = store.run(runId)!;
  await runs.port.refresh!(owner, runId);
  const checkpoints = connector.checkpoints(binding);
  const published = await checkpoints.read(runId);
  expect(published.snapshot.snapshotVersion).toBeGreaterThan(first.syncedSnapshotVersion);
  db.prepare('UPDATE runs SET remote_blob_sha=?,synced_snapshot_version=? WHERE id=?')
    .run(first.remoteBlobSha, first.syncedSnapshotVersion, runId);
  runs.recoverInterrupted();
  const interrupted = store.run(runId)!;
  expect(interrupted.state).toBe('needs_attention');
  const write = runs.localCheckpointWriter(owner, connectionId)!;
  await write(runId, interrupted.snapshotVersion);
  const recovered = await checkpoints.read(runId);
  expect(recovered.snapshot.status.state).toBe('needs_attention');
  expect(store.run(runId)?.remoteBlobSha).toBe(recovered.blobSha);
  expect(git('rev-parse', `${binding.artifactBranch}^`)).toBe(published.headSha);
  expect(launches).toHaveLength(1);

  const version = recovered.snapshot.snapshotVersion;
  const newer = { ...recovered.snapshot, snapshotVersion: version + 1 };
  const foreign = await connector.tracker(binding).publish(recovered.headSha, 'other-write', [jsonEntry(`runs/${runId}.json`, newer)]);
  await expect(checkpoints.write({ ...store.run(runId)!, snapshotVersion: version + 2 }, () => ({
    summary: { ...newer, snapshotVersion: version + 2 }, history: [],
  }))).rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
  expect(git('rev-parse', binding.artifactBranch)).toBe(foreign);
}, 90_000);

it('rejects mismatched checkpoint links and imported snapshots outside their issue, pull, branch or history', async () => {
  const fixture = await connectedFixture(openMigratedTestDb());
  const { connector, owner, connectionId, binding, git, root, initial } = fixture;
  const { runs } = runService(fixture);
  await connector.workItems(connectionId, owner).create({ requestId: 'issue', title: 'Guide' });
  const { runId } = await runs.port.start(owner, connectionId, {
    workMode: 'factory_managed', workItemKey: '1', startRequestId: 'start', copilotAccountId: 'model',
  });
  const checkpoints = connector.checkpoints(binding);
  const { snapshot, headSha } = await checkpoints.read(runId);
  const issue = await connector.workItems(connectionId, owner).read(headSha, '1');
  const status = { ...snapshot.status, pull: { number: 1, headSha: initial, draft: true } };
  const withPull = { ...snapshot, status };
  const pull: LocalPull = { schemaVersion: 1, key: '1', issueKey: '1', runId, title: 'Guide', body: '',
    headRef: snapshot.runRef, headSha: initial, baseRef: 'main', baseSha: initial, draft: true,
    state: 'open', reviewedBase: null, reviewedHead: null, mergedSha: null };
  const branch = { ref: snapshot.runRef, head: initial, base: initial, epoch: 1 };
  expect(() => validateCheckpointLinks(withPull, issue, pull, branch)).not.toThrow();
  for (const invalid of [{ issueRevision: 2 }, { issueKey: '2' }]) {
    expect(() => validateCheckpointLinks({ ...withPull, ...invalid }, issue, pull, branch)).toThrow('LOCAL_GIT_DRIFT');
  }
  for (const invalid of [{ runId: 'other' }, { headRef: 'other' }, { baseRef: 'other' }, { issueKey: '2' }]) {
    expect(() => validateCheckpointLinks(withPull, issue, { ...pull, ...invalid }, branch)).toThrow('LOCAL_GIT_DRIFT');
  }
  for (const invalid of [{ ref: 'other' }, { head: headSha }, { epoch: 2 }]) {
    expect(() => validateCheckpointLinks(withPull, issue, pull, { ...branch, ...invalid })).toThrow('LOCAL_GIT_DRIFT');
  }
  expect(() => validateCheckpointLinks(withPull, issue, pull, null)).toThrow('LOCAL_GIT_DRIFT');
  git('checkout', '-qb', 'copy', headSha);
  const write = (file: string, record: unknown) => writeFileSync(join(root, file), JSON.stringify(record));
  const runPath = `runs/${runId}.json`;
  const expectDrift = async () => {
    git('add', '-A');
    git('commit', '-qm', 'Damaged copy');
    await expect(checkpoints.readAll(git('rev-parse', 'HEAD'), binding.head)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  };
  for (const change of [{ targetRef: 'other' }, { issueKey: '2' }]) {
    write(runPath, { ...snapshot, ...change });
    await expectDrift();
  }
  write(runPath, { ...snapshot, status });
  await expectDrift();
  mkdirSync(join(root, 'pull-requests'));
  write('local/counters.json', { nextIssue: 2, nextPull: 2 });
  const prPath = 'pull-requests/1.json';
  for (const change of [{ state: 'merged' }, {}]) {
    write(prPath, { ...pull, ...change });
    await expectDrift();
  }
  mkdirSync(join(root, 'local', 'branches'));
  const branchPath = `local/branches/${runId}.json`;
  write(branchPath, { ...branch, head: headSha });
  await expectDrift();
  write(branchPath, branch);
  mkdirSync(join(root, 'history', runId, 'plans'), { recursive: true });
  write(`history/${runId}/plans/1.json`, {});
  write(runPath, { ...snapshot, status, history: [{ path: 'history/other/plans/1.json', digest: 'a'.repeat(64) }] });
  await expectDrift();
  unlinkSync(join(root, 'history', runId, 'plans', '1.json'));
  await expectDrift();
  expect(git('rev-parse', binding.artifactBranch)).toBe(headSha);
}, 120_000);
