import { expect, it } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { marker } from '../../runs/instructions/shared-instructions.js';
import { connectedFixture } from './fixtures.js';
import { createRunEffects } from '../../runs/store/run-effects.js';
import { jsonEntry } from './tracker.js';

import { runService, writePlan, adopt } from './pulls.test-helper.js';

it('verifies superseded evidence publications in Git before permitting retirement', async () => {
  const fixture = await connectedFixture(openMigratedTestDb());
  const { connector, owner, connectionId, db } = fixture;
  const { runs, store, launches } = runService(fixture);
  await connector.workItems(connectionId, owner).create({ requestId: 'issue', title: 'Refresh images' });
  const { runId } = await runs.port.start(owner, connectionId, {
    workMode: 'factory_managed', workItemKey: '1', startRequestId: 'start', copilotAccountId: 'model',
  });
  await runs.port.refresh!(owner, runId);
  writePlan(launches[0]!);
  store.updateLocalTurn(launches[0]!.sessionRowId, { status: 'completed', endedAt: Date.now() });
  await runs.port.refresh!(owner, runId);
  const run = store.run(runId)!;
  const { host } = await connector.runHost(owner, connectionId, run);
  const effects = createRunEffects(db);
  for (const digest of ['a'.repeat(16), 'b'.repeat(16)]) {
    const subject = `pull-body:1:${digest}`;
    const effect = effects.reserve({ runId, pieceId: null, kind: 'update_pull_body', subject, generation: 1 });
    effects.begin(effect.id);
    await host.updatePull(1, { body: `Current evidence\n\n${marker(runId, subject)}` });
    effects.confirm(effect.id, digest);
  }
  await runs.port.decide(owner, runId, { requestId: 'approve', decision: 'approve', revision: 1 });
  const copy = await adopt(fixture);
  expect(copy.git('show', `${fixture.binding.artifactBranch}:pull-requests/1.json`)).not.toContain('pull-body:1:aaaaaaaaaaaaaaaa');
  expect(createRunEffects(copy.db).all(runId).filter((effect) => effect.kind === 'update_pull_body')).toHaveLength(2);
  const preview = await copy.runs.port.takeoverPreview!(owner, runId);
  const { targetSha, runSha, artifactHead } = preview.local!;
  await copy.runs.port.takeover!(owner, runId, { intent: 'stop', requestId: 'retire', expectedEpoch: preview.epoch,
    expectedBlobSha: preview.snapshotBlobSha, local: { confirmed: true, targetSha, runSha, artifactHead } });
  expect(copy.store.run(runId)?.state).toBe('stopped');
  expect(copy.launches).toHaveLength(0);
}, 150_000);

it('imports an inert interrupted run, fences stale claims, reconciles one lost claim and retires explicitly', async () => {
  const fixture = await connectedFixture(openMigratedTestDb());
  const { connector, owner, connectionId, binding, initial } = fixture;
  const origin = runService(fixture);
  const items = connector.workItems(connectionId, owner);
  await items.create({ title: 'Document output', requestId: 'create', body: 'Describe it' });
  await items.comment('1', { requestId: 'comment', expectedRevision: '1', body: 'Include an example' });
  const input = { workItemKey: '1', workMode: 'factory_managed' as const, copilotAccountId: 'model', startRequestId: 'run' };
  const { runId } = await origin.runs.port.start(owner, connectionId, input);
  await origin.runs.port.refresh!(owner, runId);
  const planner = origin.launches[0]!;
  writePlan(planner);
  origin.store.updateLocalTurn(planner.sessionRowId, { status: 'completed', endedAt: Date.now() });
  await origin.runs.port.refresh!(owner, runId);
  const source = origin.store.run(runId)!;
  const copy = await adopt(fixture);
  const { runs, store, launches, db, git } = copy;
  const { port } = runs;
  expect(store.run(runId)).toMatchObject({ syncMode: 'mirrored', state: 'awaiting_approval', ownershipEpoch: 1 });
  await port.refresh!(owner, runId);
  await runs.localCheckpointWriter(owner, copy.connectionId)!(runId, 1);
  expect(git('rev-parse', binding.artifactBranch)).toBe(fixture.git('rev-parse', binding.artifactBranch));
  expect(store.revisions(runId)).toEqual(origin.store.revisions(runId));
  const issue = await copy.connector.workItems(copy.connectionId, owner).issue('1', 20, null);
  expect(issue.description.content).toBe('Describe it');
  expect(issue.comments.items[0]?.body.content).toBe('Include an example');
  await runs.runNext();
  expect(launches).toEqual([]);
  await expect(port.start(owner, copy.connectionId, input)).rejects.toMatchObject({ code: 'RUN_ALREADY_ACTIVE' });
  const preview = await port.takeoverPreview!(owner, runId);
  const head = git('rev-parse', binding.artifactBranch);
  expect(preview.local).toMatchObject({ artifactHead: head, targetSha: initial, runSha: source.pull!.headSha });
  const claim = { requestId: 'recover', intent: 'resume' as const, expectedBlobSha: preview.snapshotBlobSha,
    expectedEpoch: 1, copilotAccountId: 'model' };
  await expect(port.takeover!(owner, runId, claim)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const local = { artifactHead: head, targetSha: initial, runSha: source.pull!.headSha, confirmed: true as const };
  await expect(port.takeover!(owner, runId, { ...claim, local, copilotAccountId: 'missing' }))
    .rejects.toMatchObject({ code: 'COPILOT_REAUTH_REQUIRED' });
  await expect(port.takeover!(owner, runId, { ...claim, local: { ...local, targetSha: 'a'.repeat(40) } }))
    .rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
  expect(git('rev-parse', binding.artifactBranch)).toBe(head);
  db.exec(`CREATE TRIGGER lost_claim BEFORE UPDATE OF sync_mode ON runs WHEN NEW.sync_mode='owned'
    BEGIN SELECT RAISE(ABORT,'interrupted claim'); END`);
  await expect(port.takeover!(owner, runId, { ...claim, local })).rejects.toThrow('interrupted claim');
  db.exec('DROP TRIGGER lost_claim');
  const claimedHead = git('rev-parse', binding.artifactBranch);
  expect(claimedHead).not.toBe(head);
  await runs.syncLocal!(owner, copy.connectionId);
  expect(store.run(runId)?.ownershipEpoch).toBe(2);
  await port.takeover!(owner, runId, { ...claim, local });
  await port.takeover!(owner, runId, { ...claim, local });
  expect(git('rev-parse', binding.artifactBranch)).toBe(claimedHead);
  expect(store.run(runId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2, state: 'needs_attention',
    attentionCode: 'LOCAL_SESSION_TRANSFERRED', resumeState: 'awaiting_approval' });
  expect(store.sessions(runId).every((session) => !session.active && !session.sessionId)).toBe(true);
  await port.act(owner, runId, { action: 'recheck', requestId: 'resume' });
  expect(store.run(runId)?.state).toBe('awaiting_approval');
  expect(launches).toHaveLength(0);
  await port.decide(owner, runId, { requestId: 'approve', revision: 1, decision: 'approve' });
  await port.refresh!(owner, runId);
  expect(launches.map((turn) => turn.passKind)).toEqual(['implement_piece']);
  expect(launches[0]?.workspacePath).not.toBe(planner.workspacePath);
  const retired = await adopt(fixture);
  await retired.runs.port.takeover!(owner, runId, { requestId: 'retire', expectedEpoch: 1,
    expectedBlobSha: preview.snapshotBlobSha, intent: 'stop', local });
  expect(retired.store.run(runId)).toMatchObject({ state: 'stopped', syncMode: 'owned', ownershipEpoch: 2 });
  expect(retired.launches).toHaveLength(0);
  expect(retired.git('rev-parse', preview.local!.runRef)).toBe(source.pull!.headSha);
  const next = await retired.runs.port.start(owner, retired.connectionId, { ...input, startRequestId: 'next' });
  expect(next.runId).not.toBe(runId);
  const missing = await adopt(fixture);
  missing.git('branch', '-D', preview.local!.runRef);
  await expect(missing.runs.port.takeoverPreview!(owner, runId)).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  expect(missing.store.run(runId)?.syncMode).toBe('mirrored');
  const changed = await adopt(fixture);
  const moved = changed.git('commit-tree', 'main^{tree}', '-p', initial, '-m', 'Advance target');
  changed.git('update-ref', 'refs/heads/main', moved, initial);
  await expect(changed.runs.port.takeover!(owner, runId, { ...claim, local }))
    .rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
  expect(changed.git('rev-parse', binding.artifactBranch)).toBe(head);
  expect(changed.launches).toHaveLength(0);

  const uncertain = await adopt(fixture);
  const localBinding = uncertain.connector.requireBinding(uncertain.connectionId, owner);
  const tracker = uncertain.connector.tracker(localBinding);
  const checkpoint = await uncertain.connector.checkpoints(localBinding).read(runId);
  const { effects } = checkpoint.snapshot;
  const push = effects.find((effect) => effect.kind === 'push_branch')!;
  const originalSubject = push.subject;
  Object.assign(push, { state: 'uncertain', providerRef: null, subject: `push:${preview.local!.runRef}:${'e'.repeat(40)}` });
  checkpoint.snapshot.snapshotVersion++;
  const pending = await tracker.publish(head, 'unproven', [jsonEntry(`runs/${runId}.json`, checkpoint.snapshot)]);
  await expect(uncertain.runs.port.takeoverPreview!(owner, runId)).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  expect(uncertain.git('rev-parse', binding.artifactBranch)).toBe(pending);
  push.subject = originalSubject;
  checkpoint.snapshot.snapshotVersion++;
  const proven = await tracker.publish(pending, 'proof', [jsonEntry(`runs/${runId}.json`, checkpoint.snapshot)]);
  const verified = await uncertain.runs.port.takeoverPreview!(owner, runId);
  expect(verified.local?.pendingEffects).toBe(1);
  await uncertain.runs.port.takeover!(owner, runId, { ...claim, expectedBlobSha: verified.snapshotBlobSha,
    local: { ...local, artifactHead: proven } });
  expect(createRunEffects(uncertain.db).find(runId, 'push_branch', originalSubject)?.state).toBe('confirmed');
  expect(uncertain.launches).toHaveLength(0);
}, 300_000);
