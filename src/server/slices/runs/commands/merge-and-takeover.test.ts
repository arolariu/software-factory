import { createHash } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { RunBranchSnapshot } from '../../../../shared/slices/artifacts/branch-metadata.js';
import type { LocalCheckpoint } from '../../../../shared/slices/artifacts/local-records.js';
import type { TakeoverRunDto } from '../../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import * as logger from '../../../core/telemetry/logger.js';
import { encodeCheckpoint } from '../local-checkpoint.js';
import { localReviewFixture } from '../local-checkpoint.test-helper.js';
import { createRunStore, type RunStore } from '../store/store.js';
import type { RunState, WorkMode } from '../types.js';
import { seedRun } from '../fake-ports.test-helper.js';
import { createTakeoverCommands, type RunTakeoverPort } from './merge-and-takeover.js';

type Remote = NonNullable<Awaited<ReturnType<RunTakeoverPort['readRemoteSnapshot']>>>;
type CommitInput = Parameters<RunTakeoverPort['commitSnapshot']>[2];
type Piece = RunBranchSnapshot['pieces'][number];
type Session = RunBranchSnapshot['sessions'][number];

const databases: SQLite.Database[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const EARLIER = '2026-12-10T11:00:00.000Z';
const alice = { id: 'alice' };
const here = { instanceId: 'device-local', deviceLabel: 'Home-PC', createdAt: 1, updatedAt: 1 };
const sha = (digit: string) => digit.repeat(40);
const gitBlobSha = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

function snapshot(runId: string, patch: Partial<RunBranchSnapshot> = {}): RunBranchSnapshot {
  return {
    schemaVersion: 1, kind: 'software-factory-run', runId, provider: 'github',
    repository: { repositoryId: '7', owner: 'org', name: 'repo', defaultBranch: 'main' },
    ownership: { deviceId: 'device-remote', deviceName: 'Work-Laptop', epoch: 1, claimedAt: EARLIER, lastHeartbeatAt: EARLIER },
    snapshotVersion: 2, updatedAt: EARLIER, createdAt: EARLIER, requester: { login: 'alice', githubId: '14' },
    workItem: { key: '42', parentIssueNumber: 42, title: 'Mirrored run', issueUrl: 'https://github.com/org/repo/issues/42' },
    config: {
      workMode: 'factory_managed', customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
      reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: { state: 'working', resumeState: null, attentionCode: null, attentionNote: null, pendingFeedback: null,
      planCorrectionUsed: false, pull: null },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [], conflictStage: null,
    conflictAttempts: [], effects: [], activity: [],
    ...patch,
  };
}

const piece = (pieceId: string, ordinal: number, state: Piece['state'], blocker: Piece['blocker'] = null): Piece => ({
  pieceId, ordinal, title: pieceId, scope: 'scope', acceptanceChecks: [], dependsOn: [], state, blocker,
  issueNumber: null, issueId: null, issueUrl: null, prNumber: null, prUrl: null, headSha: null, headRef: null,
  roundsUsed: 0, openFindings: null, checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null,
  assignedAt: null, attempts: 1, retryGuidance: null, closedPrs: [], updatedAt: EARLIER,
});

const session = (pieceId: string | null, role: Session['role']): Session => ({
  id: `${role}-${pieceId}`, pieceId, role, workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: null,
  sessionId: null, sessionUrl: null, headSha: null, pendingTurnId: null, providerState: null, observedAt: null,
  active: true, usageSource: null, usage: null, createdAt: EARLIER, updatedAt: EARLIER,
});

/** Adds a run that another device owns, as this device mirrors it. */
function mirror(store: RunStore, id: string, options: { state?: RunState; workMode?: WorkMode } = {}) {
  const { state = 'working', workMode = 'factory_managed' } = options;
  store.hydrateMirroredRun({
    run: {
      id, requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
      copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
      requesterLogin: 'alice', requesterGithubId: '14', workItemKey: '42', parentIssueNumber: 42, title: 'Mirrored run',
      issueUrl: 'https://github.com/org/repo/issues/42', workMode, customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
      reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 }, state, resumeState: null, attentionCode: null,
      attentionNote: null, pendingFeedback: null, planCorrectionUsed: false, pull: null, nextPollAt: NOW,
      createdAt: NOW - 60_000, updatedAt: NOW, ownerDeviceId: 'device-remote', ownerDeviceName: 'Work-Laptop',
      ownershipEpoch: 1, snapshotVersion: 2, remoteBlobSha: sha('b'),
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [], conflictStage: null,
    conflictAttempts: [], effects: [], activity: [],
  });
}

/**
 * A device that mirrors run `run-1` of issue 42 and can take it over through a fake port, which records its calls.
 * `port` says whether the run is on GitHub, in Classic Git or nowhere this device can reach.
 */
function world(options: { port?: 'github' | 'local' | 'none'; identity?: boolean; workMode?: WorkMode } = {}) {
  const { port = 'github', identity = true, workMode = 'factory_managed' } = options;
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
  `);
  const store = createRunStore(db, () => NOW);
  const calls: string[] = [];
  const commits: CommitInput[] = [];
  const state: {
    remote: Remote | null;
    onCommit?: (input: CommitInput) => void;
    /** Makes the port wait for these before it answers. */
    held: { validate?: Promise<void>; commit?: Promise<void> };
    /** What showing the run as it is now throws, if anything. */
    hydrateError?: Error;
  } = {
    remote: { snapshot: snapshot('run-1'), blobSha: sha('b'), headSha: sha('d') },
    held: {},
  };
  const fake: RunTakeoverPort = {
    async readRemoteSnapshot() { calls.push('read'); return structuredClone(state.remote); },
    inspectProvenance: () => Promise.reject(new Error('Takeover never inspects provenance.')),
    async commitSnapshot(_requester, _run, input) {
      calls.push('commit');
      commits.push(input);
      state.onCommit?.(input);
      await state.held.commit;
      return { commitSha: sha('e'), blobSha: gitBlobSha(input.bytes) };
    },
    validateAccount() {
      calls.push('validate');
      const connection = { connectionGeneration: 2 };
      return state.held.validate ? state.held.validate.then(() => connection) : connection;
    },
    hydrateRemote() {
      calls.push('hydrate');
      if (state.hydrateError) throw state.hydrateError;
    },
    recordCommitted() { calls.push('recorded'); },
  };
  const commands = createTakeoverCommands({
    store,
    owned: (_requester, runId) => store.run(runId)!,
    fingerprint: (kind, target, input) => JSON.stringify([kind, target, input]),
    instance: identity ? { get: () => here } : undefined,
    takeover: port === 'github' ? fake : undefined,
    localTakeover: port === 'local' ? () => fake : undefined,
    now: () => NOW,
  });
  mirror(store, 'run-1', { workMode });
  return { db, store, calls, commits, state, commands };
}

/** A request to resume `run-1` at epoch 1. Some tests change it into one the route would reject, to reach the command's own checks. */
const resume = (patch: Record<string, unknown> = {}) => ({
  requestId: 'req-1', expectedEpoch: 1, expectedBlobSha: sha('b'), copilotAccountId: 'copilot', intent: 'resume',
  ...patch,
}) as TakeoverRunDto;
const receipts = (db: SQLite.Database) => db.prepare('SELECT request_id FROM run_requests ORDER BY request_id').pluck().all();

/** A Classic Git run that another device exported, and what an owner who previewed it sends to take it over. */
function classicGit() {
  const { archive } = localReviewFixture();
  const proof = { artifactHead: archive.headSha, issueKey: '42', targetRef: 'main', targetSha: sha('7'),
    runRef: archive.snapshot.runRef, runSha: sha('8'), planRevision: 1, pendingEffects: 0 };
  const remote: Remote = { ...archive, local: proof };
  const claim = { confirmed: true as const, artifactHead: proof.artifactHead, targetSha: proof.targetSha, runSha: proof.runSha };
  const fields = { expectedEpoch: archive.snapshot.ownership.epoch, expectedBlobSha: archive.blobSha, local: claim };
  return { remote, claim, fields };
}

it('refuses a run that has finished, or that this device owns, before it asks anything', async () => {
  const { db, store, calls, commands } = world();
  mirror(store, 'run-done', { state: 'completed' });
  const owned = seedRun(db, store, { parentIssueNumber: 43 });
  for (const runId of ['run-done', owned.id]) {
    await expect(commands.takeover(alice, runId, resume())).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  }
  expect(calls).toEqual([]);
});

it('refuses on a device that cannot reach the run', async () => {
  const { commands } = world({ port: 'none' });
  await expect(commands.takeover(alice, 'run-1', resume())).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
});

it('refuses on a device without an identity before it asks anything', async () => {
  const { calls, commands } = world({ identity: false });
  await expect(commands.takeover(alice, 'run-1', resume())).rejects.toMatchObject({ code: 'TAKEOVER_UNAVAILABLE' });
  expect(calls).toEqual([]);
});

it('needs the owner to confirm the Classic Git claim they previewed', async () => {
  const { calls, commands } = world({ port: 'local' });
  const { claim } = classicGit();
  await expect(commands.takeover(alice, 'run-1', resume())).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(commands.takeover(alice, 'run-1', resume({ intent: 'stop', expectedBlobSha: undefined, local: claim })))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(calls).toEqual([]);
});

it('refuses a Classic Git claim for a run on GitHub', async () => {
  const { calls, commands } = world();
  const { claim } = classicGit();
  await expect(commands.takeover(alice, 'run-1', resume({ local: claim }))).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(calls).toEqual([]);
});

it('needs an account, except to stop a Classic Git run', async () => {
  const github = world();
  for (const intent of ['resume', 'stop'] as const) {
    await expect(github.commands.takeover(alice, 'run-1', resume({ intent, copilotAccountId: undefined })))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  }
  expect(github.calls).toEqual([]);

  const local = world({ port: 'local' });
  const { remote, fields } = classicGit();
  local.state.remote = remote;
  await expect(local.commands.takeover(alice, 'run-1', resume({ ...fields, copilotAccountId: undefined })))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(local.calls).toEqual([]);
  await local.commands.takeover(alice, 'run-1', resume({ ...fields, intent: 'stop', copilotAccountId: undefined }));
  expect(local.store.run('run-1')).toMatchObject({ syncMode: 'owned', state: 'stopping', ownershipEpoch: 2 });
});

it('resumes a run while another device runs the same issue', async () => {
  const { store, commands } = world();
  mirror(store, 'run-other');
  await commands.takeover(alice, 'run-1', resume());
  expect(store.run('run-1')).toMatchObject({ syncMode: 'owned', ownerDeviceId: 'device-local', ownershipEpoch: 2 });
  expect(store.run('run-other')).toMatchObject({ syncMode: 'mirrored' });
});

it('records a takeover as soon as its commit returns, so a resume of the same issue that answers then is refused', async () => {
  const { store, calls, commits, state, commands } = world();
  mirror(store, 'run-2');
  let release!: () => void;
  const answers = new Promise<void>((resolve) => { release = resolve; });
  state.held.commit = answers;
  const first = commands.takeover(alice, 'run-1', resume());
  await vi.waitFor(() => expect(commits).toHaveLength(1));
  state.held.validate = answers;
  const second = commands.takeover(alice, 'run-2', resume({ requestId: 'req-2' }));
  await vi.waitFor(() => expect(calls.filter((call) => call === 'validate')).toHaveLength(2));
  release();
  await first;
  await expect(second).rejects.toMatchObject({ code: 'RUN_ALREADY_ACTIVE' });
  expect(commits).toHaveLength(1);
  expect(store.run('run-2')).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 1 });
});

it('takes over a Classic Git run with a checkpoint and the proof the owner confirmed', async () => {
  const { store, calls, commits, state, commands } = world({ port: 'local' });
  const { remote, fields } = classicGit();
  state.remote = remote;
  await commands.takeover(alice, 'run-1', resume(fields));
  expect(calls).toEqual(['validate', 'read', 'commit', 'hydrate', 'recorded']);
  const [commit] = commits;
  expect(commit).toMatchObject({ local: remote.local, expectedHeadSha: remote.headSha });
  expect(commit!.snapshot.ownership).toMatchObject({ deviceId: 'device-local', deviceName: 'Local factory', epoch: 2 });
  expect(commit!.bytes).toEqual(encodeCheckpoint(commit!.snapshot as LocalCheckpoint));
  expect(store.run('run-1')).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2 });
});

it('refuses a Classic Git run that changed since the owner saw it, and logs the first thing that changed', async () => {
  const { remote, claim, fields } = classicGit();
  type Change = { status?: { state: string }; ownership?: { epoch?: number; deviceId?: string }; claim?: object };
  // In the order they are checked. Each case also has every change after it, so its own reason must win. Its own change
  // comes last, so that a later one doesn't replace it.
  const changes: [string, Change][] = [
    ['RUN_FINISHED', { status: { state: 'completed' } }],
    ['ARTIFACT_BRANCH_MOVED', { claim: { artifactHead: sha('1') } }],
    ['TARGET_BRANCH_MOVED', { claim: { targetSha: sha('2') } }],
    ['RUN_BRANCH_MOVED', { claim: { runSha: sha('3') } }],
    ['RUN_BRANCH_MOVED', { claim: { runSha: null } }],
    ['EPOCH_CHANGED', { ownership: { epoch: 2 } }],
    ['ALREADY_OWNED_HERE', { ownership: { deviceId: 'device-local' } }],
  ];
  for (const [index, [reason, own]] of changes.entries()) {
    const applied = [...changes.slice(index + 1).map(([, change]) => change), own];
    const status = Object.assign({}, remote.snapshot.status, ...applied.map((change) => change.status));
    const ownership = Object.assign({}, remote.snapshot.ownership, ...applied.map((change) => change.ownership));
    const local = Object.assign({}, claim, ...applied.map((change) => change.claim));
    const { calls, commits, state, commands } = world({ port: 'local' });
    state.remote = { ...remote, blobSha: sha('f'), snapshot: { ...remote.snapshot, status, ownership } };
    const log = vi.spyOn(logger, 'logEvent');
    await expect(commands.takeover(alice, 'run-1', resume({ ...fields, local })))
      .rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
    expect(log.mock.calls).toEqual([['warn', 'RUN_TAKEOVER_REFUSED', { 'run.id': 'run-1', 'reason.code': reason }]]);
    expect(calls).toEqual(['validate', 'read', 'hydrate']);
    expect(commits).toEqual([]);
    vi.restoreAllMocks();
  }
});

it('refuses a run that changed since the owner saw it, and logs what changed', async () => {
  const { status, ownership } = snapshot('run-1');
  const changes = [
    [{ status: { ...status, state: 'completed' } }, 'RUN_FINISHED'],
    [{ ownership: { ...ownership, epoch: 2 } }, 'EPOCH_CHANGED'],
    [{ ownership: { ...ownership, deviceId: 'device-local' } }, 'ALREADY_OWNED_HERE'],
    [{}, 'SNAPSHOT_CHANGED'],
  ] as const;
  for (const [change, reason] of changes) {
    const { store, calls, state, commands } = world();
    state.remote = { snapshot: snapshot('run-1', change), blobSha: sha('f'), headSha: sha('d') };
    const log = vi.spyOn(logger, 'logEvent');
    await expect(commands.takeover(alice, 'run-1', resume())).rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
    expect(log.mock.calls).toEqual([['warn', 'RUN_TAKEOVER_REFUSED', { 'run.id': 'run-1', 'reason.code': reason }]]);
    expect(calls).toEqual(['validate', 'read', 'hydrate']);
    expect(store.run('run-1')).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 1 });
    vi.restoreAllMocks();
  }
});

it('logs why it refused a changed run even when it cannot show the run as it is now', async () => {
  const { calls, commits, state, commands } = world({ port: 'local' });
  const { remote, fields } = classicGit();
  state.remote = { ...remote, blobSha: sha('f') };
  state.hydrateError = new ApiFailure('LOCAL_GIT_DRIFT');
  const log = vi.spyOn(logger, 'logEvent');
  await expect(commands.takeover(alice, 'run-1', resume(fields))).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  expect(log.mock.calls).toEqual([['warn', 'RUN_TAKEOVER_REFUSED', { 'run.id': 'run-1', 'reason.code': 'SNAPSHOT_CHANGED' }]]);
  expect(calls).toEqual(['validate', 'read', 'hydrate']);
  expect(commits).toEqual([]);
});

it('marks each piece whose agent the transfer stopped as failed, and leaves the others', async () => {
  const { commits, state, commands } = world();
  const pieces = [
    piece('in-review', 1, 'in_review'), piece('waiting', 2, 'in_review', 'agent_waiting'),
    piece('implementing', 3, 'implementing'), piece('held', 4, 'implementing', 'workflow_approval'),
    piece('reviewed', 5, 'filed'), piece('implemented', 6, 'filed'), piece('resolved', 7, 'filed'),
    piece('finished', 8, 'filed'), piece('idle', 9, 'filed'),
  ];
  const sessions = [session('reviewed', 'reviewer'), session('implemented', 'implementer'), session('resolved', 'resolver'),
    { ...session('finished', 'implementer'), active: false }];
  state.remote = { snapshot: snapshot('run-1', { pieces, sessions }), blobSha: sha('b'), headSha: sha('d') };
  await commands.takeover(alice, 'run-1', resume());
  const blockers = Object.fromEntries((commits[0]!.snapshot as RunBranchSnapshot).pieces.map((p) => [p.pieceId, p.blocker]));
  expect(blockers).toEqual({
    'in-review': 'reviewer_failed', waiting: 'reviewer_failed', implementing: 'implementer_failed', held: 'workflow_approval',
    reviewed: 'reviewer_failed', implemented: 'implementer_failed', resolved: null, finished: null, idle: null,
  });
  expect(commits[0]!.snapshot.sessions.map((s) => [s.active, s.updatedAt])).toEqual([
    [false, '2026-12-10T12:00:00.000Z'], [false, '2026-12-10T12:00:00.000Z'], [false, '2026-12-10T12:00:00.000Z'],
    [false, EARLIER],
  ]);
});

it('stops a factory-managed run without failing its pieces', async () => {
  const { commits, state, commands } = world();
  const remote = snapshot('run-1', { pieces: [piece('p1', 1, 'implementing')], sessions: [session('p1', 'implementer')] });
  state.remote = { snapshot: remote, blobSha: sha('b'), headSha: sha('d') };
  await commands.takeover(alice, 'run-1', resume({ intent: 'stop' }));
  const [commit] = commits;
  expect(commit!.commitMessage).toBe('Stop run run-1 from Home-PC (epoch 2)');
  expect(commit!.snapshot.status).toMatchObject({ state: 'stopping', attentionCode: null });
  expect(commit!.snapshot.pieces.map((p) => p.blocker)).toEqual([null]);
  expect(commit!.snapshot.sessions.map((s) => s.active)).toEqual([false]);
});

it('keeps the guidance of the owner unless the request clears it', async () => {
  const conflict = { attempt: 1, trigger: 'owner' as const, guidance: 'Keep both.', mergerModel: 'gpt-5', observedModel: null,
    expectedBaseSha: null, expectedHeadSha: sha('a'), state: 'completed' as const, outcome: 'failed' as const,
    problemCode: 'CONFLICT_CHECKS_FAILED', problemNote: null, createdAt: EARLIER, updatedAt: EARLIER };
  const base = snapshot('run-1');
  const remote = snapshot('run-1', {
    config: { ...base.config, customInstructions: 'Prefer small commits.' },
    status: { ...base.status, pendingFeedback: 'Split the docs.' },
    pieces: [{ ...piece('p1', 1, 'filed'), retryGuidance: 'Retry with tests.' }],
    conflictAttempts: [conflict],
  });
  const guidance = ({ snapshot: s }: CommitInput) => [s.config.customInstructions, s.status.pendingFeedback,
    s.pieces[0]!.retryGuidance, s.conflictAttempts[0]!.guidance];
  for (const clearGuidance of [false, true]) {
    const { commits, state, commands } = world();
    state.remote = { snapshot: remote, blobSha: sha('b'), headSha: sha('d') };
    await commands.takeover(alice, 'run-1', resume({ clearGuidance }));
    expect(guidance(commits[0]!)).toEqual(clearGuidance ? [null, null, null, null]
      : ['Prefer small commits.', 'Split the docs.', 'Retry with tests.', 'Keep both.']);
  }
});

it('resumes a GitHub-managed run without stopping its agents, which work on GitHub', async () => {
  const { commits, state, commands } = world({ workMode: 'github_managed' });
  const remote = snapshot('run-1', {
    config: { ...snapshot('run-1').config, workMode: 'github_managed' },
    pieces: [piece('p1', 1, 'implementing')],
    sessions: [{ ...session('p1', 'implementer'), workMode: 'github_managed' }],
  });
  state.remote = { snapshot: remote, blobSha: sha('b'), headSha: sha('d') };
  await commands.takeover(alice, 'run-1', resume());
  const [commit] = commits;
  expect(commit!.commitMessage).toBe('Take over run run-1 on Home-PC (epoch 2)');
  expect(commit!.snapshot.status).toMatchObject({ state: 'working', attentionCode: null });
  expect(commit!.snapshot.pieces.map((p) => p.blocker)).toEqual([null]);
  expect(commit!.snapshot.sessions.map((s) => s.active)).toEqual([true]);
});

it('records nothing more when the same request finished while it waited for the commit', async () => {
  const { store, calls, state, commands } = world();
  const signed = JSON.stringify(['takeover', 'run-1',
    { expectedEpoch: 1, expectedBlobSha: sha('b'), copilotAccountId: 'copilot', intent: 'resume', clearGuidance: false }]);
  state.onCommit = () => { store.recordRequest('alice', 'req-1', 'takeover', signed, 'run-1'); };
  await commands.takeover(alice, 'run-1', resume());
  expect(calls).toEqual(['validate', 'read', 'commit']);
  expect(store.run('run-1')).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 1 });
});

/**
 * A device whose earlier takeover of `run-1` to epoch 2 was saved and published, and whose response was lost.
 * GitHub now shows the run as `arrived`.
 */
function interrupted(arrived = { deviceId: 'device-local', epoch: 2, blobSha: sha('c') }) {
  const setup = world();
  setup.store.saveTakeoverIntent({
    runId: 'run-1', requesterId: 'alice', requestId: 'req-1', fingerprint: 'earlier', expectedEpoch: 1, targetEpoch: 2,
    expectedBlobSha: sha('b'), targetBlobSha: sha('c'), copilotAccountId: 'copilot', connectionGeneration: 2,
    intent: 'resume', clearGuidance: false, factoryManagedTransfer: true,
  });
  const ownership = { ...snapshot('run-1').ownership, deviceId: arrived.deviceId, epoch: arrived.epoch };
  setup.state.remote = { snapshot: snapshot('run-1', { ownership }), blobSha: arrived.blobSha, headSha: sha('d') };
  return setup;
}

it('finishes an earlier takeover only when the run shows it: owned here, at its epoch, with its snapshot', async () => {
  const others = [
    { deviceId: 'device-remote', epoch: 2, blobSha: sha('c') }, { deviceId: 'device-local', epoch: 3, blobSha: sha('c') },
    { deviceId: 'device-local', epoch: 2, blobSha: sha('f') },
  ];
  for (const arrived of others) {
    const { store, commands } = interrupted(arrived);
    await expect(commands.takeover(alice, 'run-1', resume({ requestId: 'req-2' })))
      .rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
    expect(store.getTakeoverIntent('run-1')).toBeUndefined();
    expect(store.run('run-1')).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 1 });
  }
});

it('takes over again when an earlier takeover never arrived', async () => {
  const { store, commits, commands } = interrupted({ deviceId: 'device-remote', epoch: 1, blobSha: sha('b') });
  await commands.takeover(alice, 'run-1', resume({ requestId: 'req-2' }));
  expect(commits).toHaveLength(1);
  expect(store.run('run-1')).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2 });
  expect(store.getTakeoverIntent('run-1')).toBeUndefined();
});

it('finishes an earlier takeover for a request that asks for the same, and refuses one that asks for more', async () => {
  const same = interrupted();
  await same.commands.takeover(alice, 'run-1', resume({ requestId: 'req-2' }));
  expect(receipts(same.db)).toEqual(['req-1', 'req-2']);

  const different = [{ expectedEpoch: 2 }, { expectedBlobSha: sha('9') }, { intent: 'stop' as const }, { copilotAccountId: 'other' }];
  for (const change of different) {
    const { db, calls, store, commands } = interrupted();
    await expect(commands.takeover(alice, 'run-1', resume({ requestId: 'req-2', ...change })))
      .rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
    expect(receipts(db)).toEqual(['req-1']);
    expect(calls).not.toContain('commit');
    expect(store.run('run-1')).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2 });
  }
});

it('reads an earlier takeover in the same turn as the account check answers', async () => {
  const { db, store, calls, commits, state, commands } = interrupted();
  let release!: () => void;
  state.held.validate = new Promise<void>((resolve) => { release = resolve; });
  const taking = commands.takeover(alice, 'run-1', resume({ requestId: 'req-2' }));
  expect(calls).toEqual(['validate']);
  release();
  // The account check answers in the second turn after the release. Another request settles the earlier takeover then.
  await Promise.resolve();
  await Promise.resolve();
  store.deleteTakeoverIntent('run-1');
  await taking;
  expect(receipts(db)).toEqual(['req-1', 'req-2']);
  expect(commits).toEqual([]);
  expect(store.run('run-1')).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2 });
});

it('keeps the intent when the commit fails for a reason other than a moved run', async () => {
  const { store, calls, state, commands } = world();
  state.onCommit = () => { throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED'); };
  await expect(commands.takeover(alice, 'run-1', resume())).rejects.toMatchObject({ code: 'ARTIFACT_BRANCH_DRIFTED' });
  expect(calls).toEqual(['validate', 'read', 'commit']);
  expect(store.getTakeoverIntent('run-1')).toMatchObject({ requestId: 'req-1', targetEpoch: 2 });
});

it('drops the intent when the run moved, unless the commit that moved it is ours', async () => {
  for (const arrived of ['other epoch', 'other snapshot'] as const) {
    const { store, calls, state, commands } = world();
    state.onCommit = (input) => {
      const committed = input.snapshot as RunBranchSnapshot;
      const ownership = { ...committed.ownership, epoch: arrived === 'other epoch' ? 3 : 2 };
      const blobSha = arrived === 'other snapshot' ? sha('f') : gitBlobSha(input.bytes);
      state.remote = { snapshot: { ...committed, ownership }, blobSha, headSha: sha('d') };
      throw new ApiFailure('RUN_STATE_CHANGED');
    };
    await expect(commands.takeover(alice, 'run-1', resume())).rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
    expect(calls).toEqual(['validate', 'read', 'commit', 'read']);
    expect(store.getTakeoverIntent('run-1')).toBeUndefined();
    expect(store.run('run-1')).toMatchObject({ syncMode: 'mirrored', ownershipEpoch: 1 });
  }

  const { db, store, calls, state, commands } = world();
  state.onCommit = (input) => {
    state.remote = { snapshot: input.snapshot as RunBranchSnapshot, blobSha: gitBlobSha(input.bytes), headSha: sha('d') };
    throw new ApiFailure('RUN_STATE_CHANGED');
  };
  await commands.takeover(alice, 'run-1', resume());
  expect(calls).toEqual(['validate', 'read', 'commit', 'read', 'hydrate', 'recorded']);
  expect(receipts(db)).toEqual(['req-1']);
  expect(store.getTakeoverIntent('run-1')).toBeUndefined();
  expect(store.run('run-1')).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2 });
});
