import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createRuns } from '../../runs/module.js';
import { marker } from '../../runs/instructions/shared-instructions.js';
import { createRunStore } from '../../runs/store/store.js';
import type { LocalTurnLaunch } from '../../runs/runtimes/factory-managed/sessions/types.js';
import { connectedFixture, localFixture } from './fixtures.js';
import { createLocalGitConnector } from './connector.js';
import { createLocalSelections } from './selection.js';
import { createRunEffects } from '../../runs/store/run-effects.js';
import { jsonEntry } from './tracker.js';

function runService({ db, connector, data }: Pick<Awaited<ReturnType<typeof connectedFixture>>, 'db' | 'connector' | 'data'>) {
  const launches: LocalTurnLaunch[] = [];
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected hosted call'); };
  const runs = createRuns({
    db, cursorKey: Buffer.alloc(32), localGit: connector, fetcher: unsupported,
    options: { settings: () => ({ mode: 'all' }), workspacesRoot: join(data, 'workspaces') },
    identity: {
      repositoryContext: connector.resolve, readGrant: () => 'valid', readTokens: unsupported,
      readCopilotToken: async () => 'fixture', copilotLaunchAccount: (_, id) =>
        id === 'model' ? { id, identityId: 'inference' } : undefined,
      copilotAccounts: () => ({ defaultAccountId: 'model', items: [{
        id: 'model', host: 'github.com', accountLabel: 'Fixture', state: 'connected', entitlement: 'verified',
      }] }),
    },
    catalog: async () => ({ models: [{ id: 'gpt-5', name: 'Model', reasoning: [], defaultReasoning: null, policy: 'enabled' }] }),
    supervisor: { enqueue: (turn) => launches.push(turn), isLive: () => false, abortForRun: async () => {},
      abortAll: async () => {}, recoverInterrupted: () => 0 },
  });
  onTestFinished(() => runs.close());
  return { runs, launches, store: createRunStore(db) };
}

function writePlan(turn: LocalTurnLaunch) {
  const plan = {
    schemaVersion: 2, issueNumber: 1, summary: 'Document the output.', goal: 'Explain what the command prints.',
    constraints: ['Only documentation'], nonGoals: ['Code edits'], risks: [{ risk: 'Stale docs', mitigation: 'Review output' }],
    pieces: [{ id: 'p1', title: 'Document', scope: 'Explain the output.', targetPaths: ['README.md'],
      acceptanceChecks: ['Includes output'], verification: ['git diff --check'], dependsOn: [], visualEvidenceRequired: false }],
  };
  const dir = join(turn.workspacePath, 'docs', 'plans', 'issue-1');
  writeFileSync(join(dir, 'plan.md'), ['# Specification', '## Problem\nMissing help.', '## Goals\nSupply it.',
    '## Non-goals\nChanges to code.', '## Approach\n```mermaid\nflowchart LR\n  A --> B\n```',
    '## Risks\nStale help.', '## Pieces\nOne.', `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``].join('\n\n'));
  writeFileSync(join(dir, 'adr.md'), '# Decision\n## Context\nHelp.\n## Decision\nDocument it.\n## Alternatives\nNone.\n## Consequences\nClear output.\n');
  return { plan, dir };
}

async function adopt(fixture: Awaited<ReturnType<typeof connectedFixture>>) {
  const { owner, git, binding } = fixture;
  const { db, data, base } = await localFixture();
  const copy = join(base, 'copied.git');
  git('clone', '--mirror', '--no-local', '-q', fixture.root, copy);
  const selections = createLocalSelections(db, data);
  const connector = createLocalGitConnector(db, selections);
  const service = runService({ db, data, connector });
  const { connectionId } = await connector.connectLocal(owner, {
    selectionId: await selections.stageLocalSelection(owner.id, copy),
    targetBranch: 'main', expectedTargetSha: git('rev-parse', 'main'),
    expectedArtifactHead: git('rev-parse', binding.artifactBranch), requestId: 'adopt', confirmed: true,
  });
  return { ...service, db, connectionId, connector, git: (...args: string[]) => git(`--git-dir=${copy}`, ...args) };
}

it('resumes the original run only on the newly confirmed binding after a repository move', async () => {
  const fixture = await connectedFixture();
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

it('fences stale checkpoint writers and refuses to replace, drop or replay earlier history', async () => {
  const fixture = await connectedFixture();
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
  await runs.localCheckpointWriter(owner, connectionId)!(runId, first.snapshotVersion);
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
  const fixture = await connectedFixture();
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

it('retries the initial planner from the base when the private checkout has never published a branch', async () => {
  const fixture = await connectedFixture();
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

it('rebuilds a transferred unpublished planner at the original commit only after a scope recheck', async () => {
  const fixture = await connectedFixture();
  const { owner, connectionId, connector, initial } = fixture;
  const { runs, store, launches } = runService(fixture);
  await connector.workItems(connectionId, owner).create({ requestId: 'create', title: 'Rejected draft' });
  const { runId } = await runs.port.start(owner, connectionId, {
    workMode: 'factory_managed', workItemKey: '1', startRequestId: 'start', copilotAccountId: 'model',
  });
  await runs.port.refresh!(owner, runId);
  const planner = launches[0]!;
  writePlan(planner);
  writeFileSync(join(planner.workspacePath, 'unapproved.ts'), 'unapproved');
  store.updateLocalTurn(planner.sessionRowId, { status: 'completed', endedAt: Date.now() });
  await runs.port.refresh!(owner, runId);
  expect(store.scopeHold(runId)).toMatchObject({ cause: 'UNPUBLISHED', startSha: initial });

  const copy = await adopt(fixture);
  const { port } = copy.runs;
  const preview = await port.takeoverPreview!(owner, runId);
  const { artifactHead, targetSha, runSha } = preview.local!;
  await port.takeover!(owner, runId, {
    requestId: 'take', expectedEpoch: preview.epoch, expectedBlobSha: preview.snapshotBlobSha,
    copilotAccountId: 'model', intent: 'resume', local: { artifactHead, targetSha, runSha, confirmed: true },
  });
  expect(copy.store.workspace(runId)).toBeUndefined();
  const hold = copy.store.scopeHold(runId)!;
  await port.act(owner, runId, { action: 'recheck_scope', requestId: 'scope', holdId: hold.id });
  expect(copy.launches).toHaveLength(0);
  expect(copy.store.scopeHold(runId)).toBeNull();
  await port.refresh!(owner, runId);
  expect(copy.launches.map((turn) => turn.passKind)).toEqual(['planner_initial']);
  expect(copy.store.localTurn(copy.launches[0]!.sessionRowId)?.baseSha).toBe(initial);
  expect(existsSync(join(copy.launches[0]!.workspacePath, 'unapproved.ts'))).toBe(false);
}, 180_000);

it('plans from the issue revision in the first checkpoint rather than a later edit or closure', async () => {
  const fixture = await connectedFixture();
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

it('checkpoints a committed plan withdrawal before reporting the stale approval, but not a pure refusal', async () => {
  const fixture = await connectedFixture();
  const { connector, owner, connectionId, binding, git, initial } = fixture;
  const { runs, store, launches } = runService(fixture);
  await connector.workItems(connectionId, owner).create({ requestId: 'issue', title: 'Document the output' });
  const { runId } = await runs.port.start(owner, connectionId, {
    workMode: 'factory_managed', workItemKey: '1', startRequestId: 'start', copilotAccountId: 'model',
  });
  await runs.port.refresh!(owner, runId);
  writePlan(launches[0]!);
  store.updateLocalTurn(launches[0]!.sessionRowId, { status: 'completed', endedAt: Date.now() });
  await runs.port.refresh!(owner, runId);

  const checkpoints = connector.checkpoints(binding);
  const before = await checkpoints.read(runId);
  const approval = { requestId: 'approve', decision: 'approve', revision: 1 } as const;
  store.addActivity(runId, 'note', 'Pending checkpoint.');
  await expect(runs.port.decide(owner, runId, { ...approval, revision: 2 })).rejects.toThrow('PLAN_REVISION_CHANGED');
  expect(git('rev-parse', binding.artifactBranch)).toBe(before.headSha);

  git('update-ref', `refs/heads/${before.snapshot.runRef}`, initial, before.snapshot.status.pull!.headSha);
  await expect(runs.port.decide(owner, runId, approval)).rejects.toThrow('PLAN_REVISION_CHANGED');
  const current = store.run(runId)!;
  const after = await checkpoints.read(runId);
  expect(after.snapshot.status).toMatchObject({ state: 'needs_attention', attentionCode: 'PHASE_DIFF_INCOMPLETE' });
  expect(after.snapshot.snapshotVersion).toBe(current.snapshotVersion);
  expect(current.syncedSnapshotVersion).toBe(current.snapshotVersion);
  expect(after.snapshot.history).toEqual(before.snapshot.history);
  expect(store.pieces(runId)).toHaveLength(0);
}, 150_000);

it('verifies superseded evidence publications in Git before permitting retirement', async () => {
  const fixture = await connectedFixture();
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

it('rejects imported snapshots that point outside their issue, pull, branch or history', async () => {
  const fixture = await connectedFixture();
  const { connector, owner, connectionId, binding, git, root, initial } = fixture;
  const { runs } = runService(fixture);
  await connector.workItems(connectionId, owner).create({ requestId: 'issue', title: 'Guide' });
  const { runId } = await runs.port.start(owner, connectionId, {
    workMode: 'factory_managed', workItemKey: '1', startRequestId: 'start', copilotAccountId: 'model',
  });
  const checkpoints = connector.checkpoints(binding);
  const { snapshot, headSha } = await checkpoints.read(runId);
  git('checkout', '-qb', 'copy', headSha);
  const write = (file: string, record: unknown) => writeFileSync(join(root, file), JSON.stringify(record));
  const runPath = `runs/${runId}.json`;
  const expectDrift = async () => {
    git('add', '-A');
    git('commit', '-qm', 'Damaged copy');
    await expect(checkpoints.readAll(git('rev-parse', 'HEAD'), binding.head)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  };
  for (const change of [{ targetRef: 'other' }, { issueRevision: 2 }, { issueKey: '2' }]) {
    write(runPath, { ...snapshot, ...change });
    await expectDrift();
  }
  const status = { ...snapshot.status, pull: { number: 1, headSha: initial, draft: true } };
  write(runPath, { ...snapshot, status });
  await expectDrift();
  mkdirSync(join(root, 'pull-requests'));
  write('local/counters.json', { nextIssue: 2, nextPull: 2 });
  const pull = { schemaVersion: 1, key: '1', issueKey: '1', runId, title: 'Guide', body: '',
    headRef: snapshot.runRef, headSha: initial, baseRef: 'main', baseSha: initial, draft: true,
    state: 'open', reviewedBase: null, reviewedHead: null, mergedSha: null };
  const prPath = 'pull-requests/1.json';
  for (const change of [{ state: 'merged' }, { headRef: 'other' }, {}]) {
    write(prPath, { ...pull, ...change });
    await expectDrift();
  }
  mkdirSync(join(root, 'local', 'branches'));
  const branchPath = `local/branches/${runId}.json`;
  const branch = { ref: snapshot.runRef, head: initial, base: initial, epoch: 1 };
  for (const change of [{ ref: 'other' }, { head: headSha }, { epoch: 2 }]) {
    write(branchPath, { ...branch, ...change });
    await expectDrift();
  }
  write(branchPath, branch);
  mkdirSync(join(root, 'history', runId, 'plans'), { recursive: true });
  write(`history/${runId}/plans/1.json`, {});
  write(runPath, { ...snapshot, status, history: [{ path: 'history/other/plans/1.json', digest: 'a'.repeat(64) }] });
  await expectDrift();
  unlinkSync(join(root, 'history', runId, 'plans', '1.json'));
  await expectDrift();
  expect(git('rev-parse', binding.artifactBranch)).toBe(headSha);
}, 120_000);

it('transfers an unspent owner request through real Git without dispatching it on the new epoch', async () => {
  const fixture = await connectedFixture();
  const { owner, connector, connectionId, git, binding } = fixture;
  const { runs, launches, store } = runService(fixture);
  await connector.workItems(connectionId, owner).create({ title: 'Document output', requestId: 'create' });
  const { runId } = await runs.port.start(owner, connectionId,
    { workItemKey: '1', startRequestId: 'run', copilotAccountId: 'model', workMode: 'factory_managed' });
  const tick = () => runs.port.refresh!(owner, runId);
  const finish = (index: number) => store.updateLocalTurn(launches[index]!.sessionRowId, { status: 'completed', endedAt: Date.now() });
  await tick();
  const { dir } = writePlan(launches[0]!);
  finish(0);
  await tick();
  await runs.port.decide(owner, runId, { requestId: 'approve', revision: 1, decision: 'approve' });
  await tick();
  writeFileSync(join(launches[1]!.workspacePath, 'README.md'), 'Missing example\n');
  finish(1);
  await tick();
  await tick();
  const pieceId = 'p1';
  const round = store.rounds(runId, pieceId)[0]!;
  const verdict = { schemaVersion: 2, pieceId, round: 1, headSha: round.headSha, verdict: 'changes_requested',
    criteriaChecks: [{ index: 1, status: 'fail', evidence: 'No example.' }],
    findings: [{ criterionIndex: 1, severity: 'medium', path: 'README.md', summary: 'No output.', suggestion: 'Add it.' }] };
  mkdirSync(join(dir, 'reviews'), { recursive: true });
  writeFileSync(join(dir, 'reviews', 'piece-p1-round-1.md'), `# Review\n\nChecked output.\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`\n`);
  store.updatePiece(runId, pieceId, { roundsUsed: 2 });
  finish(2);
  await tick();
  await tick();
  const choice = store.reviewControl(runId, pieceId)!.decision!;
  await runs.port.act(owner, runId, { requestId: 'request', pieceId, action: 'request_fix_review',
    decisionId: choice.id, expectedHeadSha: choice.branchHeadSha, reviewAttempt: 1, guidance: 'Private direction.' });
  const archive = await connector.checkpoints(binding).read(runId);
  const path = `history/${runId}/piece-decisions/${pieceId}/${choice.id}.json`;
  expect(archive.snapshot.history.some((h) => h.path === path)).toBe(true);
  expect(git('show', `${binding.artifactBranch}:${path}`)).not.toContain('Private direction.');
  expect(JSON.stringify(archive.snapshot)).not.toContain('Private direction.');
  const copy = await adopt(fixture);
  const { port } = copy.runs;
  const preview = await port.takeoverPreview!(owner, runId);
  const local = { confirmed: true as const, artifactHead: preview.local!.artifactHead, targetSha: preview.local!.targetSha,
    runSha: preview.local!.runSha };
  await port.takeover!(owner, runId, { requestId: 'take', expectedBlobSha: preview.snapshotBlobSha,
    copilotAccountId: 'model', expectedEpoch: preview.epoch, local, intent: 'resume' });
  expect(copy.store.pieceDecisions(runId)).toEqual(store.pieceDecisions(runId));
  expect(copy.store.reviewControl(runId, pieceId)?.ownerCycles).toBe(1);
  await port.act(owner, runId, { requestId: 'recheck', action: 'recheck' });
  await port.refresh!(owner, runId);
  const refreshed = copy.store.reviewControl(runId, pieceId)!;
  expect(refreshed.decision).toMatchObject({ ownershipEpoch: 2, disposition: 'pending', guidance: null });
  expect(refreshed.decision?.id).not.toBe(choice.id);
  expect(copy.launches).toHaveLength(0);
  expect(copy.store.run(runId)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
}, 300_000);

it('runs a local plan in a private clone with no repository token, upstream or runner', async () => {
  const fixture = await connectedFixture();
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
  const synced = store.run(runId)!;
  store.markSnapshotSynced(runId, '0'.repeat(40), synced.syncedSnapshotVersion);
  await expect(runs.port.decide(owner, runId, decision)).rejects.toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  expect(store.pieces(runId)).toHaveLength(0);
  store.markSnapshotSynced(runId, synced.remoteBlobSha!, synced.syncedSnapshotVersion);
  const linked = join(data, 'inspection');
  git('worktree', 'add', '-q', linked, artifact);
  await expect(runs.port.decide(owner, runId, decision)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  expect(store.revisions(runId)[0]?.decision).toBe('approve');
  await expect(runs.port.refresh(owner, runId)).rejects.toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  expect(launches).toHaveLength(1);
  git('worktree', 'remove', linked);
  const receipt = await runs.port.decide(owner, runId, decision);
  expect(await runs.port.decide(owner, runId, decision)).toEqual(receipt);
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
  const manual = await adopt(fixture);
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
  expect(launches).toHaveLength(3);
  const restored = await adopt(fixture);
  expect(restored.store.run(runId)).toMatchObject({ state: 'completed', syncMode: 'mirrored' });
  expect(restored.store.revisions(runId)).toEqual(store.revisions(runId));
  expect(restored.store.rounds(runId, 'p1')[0]?.verdict).toEqual(verdict);
  expect(restored.store.run(runId)?.pull?.url).toBe(`/runs/${runId}`);
  await expect(restored.runs.port.takeoverPreview!(owner, runId)).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
}, 300_000);

it('imports an inert interrupted run, fences stale claims, reconciles one lost claim and retires explicitly', async () => {
  const fixture = await connectedFixture();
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
