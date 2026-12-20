import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { connectedFixture } from './fixtures.js';

import { runService, writePlan, adopt } from './pulls.test-helper.js';

it('runs a local plan in a private clone with no repository token, upstream or runner', async () => {
  const fixture = await connectedFixture(openMigratedTestDb());
  const { owner, connector, connectionId, db, git, root, data, initial } = fixture;
  const issues = connector.workItems(connectionId, owner);
  await issues.create({ title: 'Document output', requestId: 'create' });
  writeFileSync(join(root, 'README.md'), 'user edit');
  writeFileSync(join(root, 'untracked.txt'), 'user draft');
  const index = readFileSync(join(root, '.git', 'index'));
  const { runs, launches, store } = runService(fixture);
  if (!runs.port.refresh || !runs.port.pull) throw new Error('Expected managed run operations');
  const options = await runs.port.options(owner, connectionId, {});
  expect(options.workModes.factory_managed.available).toBe(true);
  expect(options.workModes.byoc?.available).toBe(false);
  expect(options.workModes.github_managed.available).toBe(false);
  const start = { workItemKey: '1', startRequestId: 'run', copilotAccountId: 'model' };
  for (const workMode of ['byoc', 'github_managed'] as const) {
    await expect(runs.port.start(owner, connectionId, { ...start, workMode })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  }
  const { runId } = await runs.port.start(owner, connectionId, { ...start, workMode: 'factory_managed' });
  const artifact = connector.requireBinding(connectionId, owner).artifactBranch;
  const checkpoint = () => JSON.parse(git('show', `${artifact}:runs/${runId}.json`));
  expect(git('ls-tree', '-r', '--name-only', artifact)).toContain(`runs/${runId}.json`);
  expect(checkpoint()).toMatchObject({ provider: 'local_git', status: { state: 'planning' }, baseSha: initial });
  const firstHead = git('rev-parse', artifact);
  db.prepare('UPDATE runs SET remote_blob_sha=NULL,synced_snapshot_version=0 WHERE id=?').run(runId);
  await runs.localCheckpointWriter(owner, connectionId)!(runId, 1);
  expect(git('rev-parse', artifact)).toBe(firstHead);
  await runs.port.refresh(owner, runId);
  expect(launches).toHaveLength(1);
  const turn = launches[0]!;
  expect(readFileSync(join(turn.workspacePath, 'README.md'), 'utf8')).toBe('initial\n');
  expect(existsSync(join(turn.workspacePath, 'untracked.txt'))).toBe(false);
  expect(readFileSync(join(turn.workspacePath, '.git', 'config'), 'utf8')).not.toContain('url =');
  const { plan, dir } = writePlan(turn);
  store.updateLocalTurn(turn.sessionRowId, { status: 'completed', endedAt: Date.now() });
  await runs.port.refresh(owner, runId);
  expect(store.run(runId)?.state).toBe('awaiting_approval');
  expect(checkpoint()).toMatchObject({ status: { state: 'awaiting_approval' },
    history: [{ path: `history/${runId}/plans/1.json` }] });
  expect(JSON.parse(git('show', `${artifact}:history/${runId}/plans/1.json`)).plan).toEqual(plan);
  expect(store.run(runId)?.remoteBlobSha).toBe(git('rev-parse', `${artifact}:runs/${runId}.json`));
  const pull = (await issues.pullRequests())[0]!;
  expect(pull).toMatchObject({ key: '1', draft: true, url: `/runs/${runId}`, targetBranch: 'main' });
  expect(git('show', `${pull.sourceBranch}:docs/plans/issue-1/plan.md`)).toContain('Document the output');
  expect(git('rev-parse', 'HEAD')).toBe(initial);
  expect(git('remote')).toBe('');
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
  expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('user edit');
  expect((await runs.port.pull(owner, runId)).pull?.filesComplete).toBe(true);
  await runs.port.refresh(owner, runId);
  expect(await issues.pullRequests()).toHaveLength(1);

  const decision = { requestId: 'decision', revision: 1, decision: 'approve' as const };
  const linked = join(data, 'inspection');
  git('worktree', 'add', '-q', linked, artifact);
  await expect(runs.port.decide(owner, runId, decision)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  await expect(runs.port.refresh(owner, runId)).rejects.toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  expect(launches).toHaveLength(1);
  git('worktree', 'remove', linked);
  await runs.port.decide(owner, runId, decision);
  expect(JSON.parse(git('show', `${artifact}:history/${runId}/decisions/1.json`))).toMatchObject({
    revision: 1, decision: 'approve', headSha: git('rev-parse', pull.sourceBranch),
  });
  expect(launches).toHaveLength(1);
  await runs.port.refresh(owner, runId);
  expect(launches[1]?.passKind).toBe('implement_piece');
  writeFileSync(join(turn.workspacePath, 'README.md'), 'Output: example\n');
  store.updateLocalTurn(launches[1]!.sessionRowId, { status: 'completed', endedAt: Date.now() });
  await runs.port.refresh(owner, runId);
  const reviewedSha = git('rev-parse', pull.sourceBranch);
  await runs.port.refresh(owner, runId);
  expect(launches[2]?.passKind).toBe('review_piece');
  mkdirSync(join(dir, 'reviews'), { recursive: true });
  const verdict = { schemaVersion: 2, pieceId: 'p1', round: 1, headSha: reviewedSha, verdict: 'approve',
    criteriaChecks: [{ index: 1, status: 'pass', evidence: 'The example now includes output.' }], findings: [] };
  writeFileSync(join(dir, 'reviews', 'piece-p1-round-1.md'), `# Piece Review\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`\n`);
  store.updateLocalTurn(launches[2]!.sessionRowId, { status: 'completed', endedAt: Date.now() });
  await runs.port.refresh(owner, runId);
  const finalSha = git('rev-parse', pull.sourceBranch);
  expect(finalSha).not.toBe(reviewedSha);
  expect(JSON.parse(git('show', `${artifact}:history/${runId}/reviews/p1/1.json`))).toMatchObject({
    verdict, headSha: reviewedSha, documentSha: finalSha,
  });
  await runs.port.refresh(owner, runId);
  await runs.port.refresh(owner, runId);
  expect(checkpoint().status.state).toBe('ready_for_review');
  const checkpointBytes = git('show', `${artifact}:runs/${runId}.json`);
  expect(checkpointBytes).not.toContain(JSON.stringify(root).slice(1, -1));
  expect(checkpointBytes).not.toContain(JSON.stringify(data).slice(1, -1));
  expect(checkpointBytes).not.toContain('copilotAccountId');
  expect((await runs.port.pull(owner, runId)).pull).toMatchObject({ baseSha: initial, headSha: finalSha });
  // Fork at the reviewed tips. The original factory and the mirror now exercise independent merges.
  const manual = await adopt(fixture);
  async function integrateManually() {
    const preview = await manual.runs.port.takeoverPreview!(owner, runId);
    const local = { confirmed: true as const, artifactHead: preview.local!.artifactHead, targetSha: initial, runSha: finalSha };
    await manual.runs.port.takeover!(owner, runId, { requestId: 'recover', expectedBlobSha: preview.snapshotBlobSha,
      copilotAccountId: 'model', expectedEpoch: preview.epoch, local, intent: 'resume' });
    await manual.runs.port.act(owner, runId, { requestId: 'check', action: 'recheck' });
    manual.git('update-ref', 'refs/heads/main', finalSha, initial);
    manual.git('branch', '-D', pull.sourceBranch);
    await manual.runs.syncLocal!(owner, manual.connectionId);
    expect(manual.store.run(runId)?.state).toBe('completed');
    const manualItems = manual.connector.workItems(manual.connectionId, owner);
    expect((await manualItems.pullRequests())[0]?.state).toBe('merged');
    expect((await manualItems.issues())[0]?.state).toBe('open');
    expect(manual.launches).toEqual([]);
  }

  async function mergeAndRestore() {
    const candidate = { requestId: 'land', method: 'merge' as const, expectedHeadSha: finalSha,
      expectedBaseSha: initial, expectedEpoch: 1 };
    await expect(runs.port.merge!(owner, runId, candidate)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('user edit');
    git('checkout', '-qb', 'idle');
    await runs.port.merge!(owner, runId, { ...candidate, requestId: 'land-confirmed' });
    expect(checkpoint().status.state).toBe('completed');
    expect(git('show', 'main:README.md')).toBe('Output: example');
    expect(git('show', 'main:docs/plans/issue-1/reviews/piece-p1-round-1.md')).toContain(reviewedSha);
    expect(git('rev-parse', 'HEAD')).toBe(initial);
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('user edit');
    expect(launches.map(launch => launch.passKind)).toEqual(['planner_initial', 'implement_piece', 'review_piece']);
    const restored = await adopt(fixture);
    expect(restored.store.run(runId)).toMatchObject({ state: 'completed', syncMode: 'mirrored' });
    expect(restored.store.revisions(runId)).toEqual(store.revisions(runId));
    expect(restored.store.rounds(runId, 'p1')[0]?.verdict).toEqual(verdict);
    expect(restored.store.run(runId)?.pull?.url).toBe(`/runs/${runId}`);
    await expect(restored.runs.port.takeoverPreview!(owner, runId)).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  }
  const results = await Promise.allSettled([integrateManually(), mergeAndRestore()]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}, 300_000);
