import { createHash, createHmac } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { StartRunDto } from '../../../../shared/slices/runs/schemas.js';
import { RUN_SNAPSHOT_MAX_BYTES, type RunBranchSnapshot } from '../../../../shared/slices/artifacts/branch-metadata.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from '../store/run-effects.js';
import { createRunStore, type NewRun, type RunStore } from '../store/store.js';
import { createActivityEventBus, type ActivityStreamMessage } from '../activity/bus.js';
import { createActivityIngest } from '../activity/ingest.js';
import { createRunEngine } from '../engine/engine.js';
import type { RunCapabilities } from '../capabilities.js';
import { createRunCommands, type RemoteRunSnapshot } from './commands.js';
import { branchSync, checkedRun, pendingPiece } from './checked-run.test-helper.js';
import { hydrateRunSnapshot } from '../snapshot-hydrator.js';
import { pieceActions, runActions } from '../states.js';
import { RunAccessLost, runLimits, type Plan, type WorkMode } from '../types.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function database() {
  const db = openMigratedTestDb();
  databases.push(db);
  return db;
}

const alice = { id: 'alice' };
const requestKey = new Uint8Array(32).fill(7);
const plan: Plan = {
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'import cursor', acceptanceChecks: ['tests over 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'docs', acceptanceChecks: [], dependsOn: ['p1'] },
  ],
};
const newRun = (issue: number, patch: Partial<NewRun> = {}): NewRun => ({
  requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
  copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
  requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issue), parentIssueNumber: issue,
  title: 'Fix pagination on large imports', issueUrl: `https://github.com/org/repo/issues/${issue}`, workMode: 'factory_managed',
  planner: { model: 'gpt-5', reasoningEffort: 'high' }, implementer: { model: 'gpt-5', reasoningEffort: 'high' },
  reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
  merger: { model: 'gpt-5', reasoningEffort: null },
  ...patch,
});
const bob = { requesterId: 'bob', connectionId: 'bob-conn', identityId: 'bob-identity', requesterLogin: 'bob', requesterGithubId: '15' };
const startRun = (patch: Partial<StartRunDto> = {}): StartRunDto => ({
  startRequestId: 'start-1', workItemKey: '42', copilotAccountId: 'copilot', workMode: 'factory_managed', ...patch,
});

function fixture() {
  const db = database();
  db.exec(`
    INSERT INTO users VALUES ('alice'), ('bob');
    INSERT INTO identities (id,user_id,provider,issuer,subject)
      VALUES ('identity','alice','github','github.com','14'), ('bob-identity','bob','github','github.com','15');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('conn','repo','alice','identity',1), ('bob-conn','repo','bob','bob-identity',1);
  `);
  const clock = { now: 1_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const grants = new Map<string, 'valid' | 'denied' | 'unverified'>([['conn', 'valid'], ['bob-conn', 'valid']]);
  const admitted: StartRunDto[] = [];
  const capabilities: RunCapabilities = {
    options: () => Promise.reject(new Error('Commands never read run options.')),
    async admit(_requester, _connectionId, input) {
      admitted.push(input);
      await Promise.resolve();
      return newRun(Number(input.workItemKey), { customInstructions: input.customInstructions?.trim() || null });
    },
    offered: () => true,
  };
  let operations = 0;
  const commands = createRunCommands({
    store, effects, capabilities, access: (connectionId) => grants.get(connectionId) ?? 'denied', requestKey,
    newId: () => `operation-${++operations}`, now: () => clock.now,
  });
  return { db, clock, store, effects, grants, admitted, commands };
}

// A run whose planner proposed the given number of revisions and awaits the requester.
function awaiting(store: RunStore, revisions = 1, workMode: WorkMode = 'factory_managed') {
  const runId = store.createRun(newRun(42, { workMode }));
  const planner = store.addSession({
    runId, pieceId: null, role: 'planner', workMode, model: 'gpt-5', reasoningEffort: 'high',
    sessionId: 'planner-1', headSha: null, pendingTurnId: null,
  });
  for (let revision = 1; revision <= revisions; revision++) {
    if (revision > 1) store.decideRevision(runId, revision - 1, 'request_changes', 'Split the docs');
    store.appendRevision(runId, plan);
  }
  store.transition(runId, ['planning'], 'awaiting_approval');
  return { runId, planner };
}

// A run working on filed pieces with their sub-issues.
function working(store: RunStore) {
  const runId = store.createRun(newRun(42));
  store.createPieces(runId, plan);
  store.updatePiece(runId, 'p1', { state: 'filed', issueNumber: 57, issueId: 'I_57', issueUrl: 'https://github.com/org/repo/issues/57' });
  store.updatePiece(runId, 'p2', { state: 'blocked', issueNumber: 58, issueId: 'I_58', issueUrl: 'https://github.com/org/repo/issues/58' });
  store.transition(runId, ['planning'], 'working');
  return runId;
}
const session = (runId: string, pieceId: string, role: 'implementer' | 'reviewer') => ({
  runId, pieceId, role, workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: null, sessionId: `${role}-${pieceId}`,
  headSha: role === 'reviewer' ? 'abc123' : null, pendingTurnId: 'turn-1',
} as const);

it('replays a start and rejects a changed reuse', async () => {
  const { db, admitted, commands, store } = fixture();
  const input = startRun({ customInstructions: 'Prefer focused tests.' });
  const accepted = await commands.start(alice, 'conn', input);
  expect(accepted).toEqual({ runId: expect.stringMatching(/^[0-9a-f-]{36}$/), state: 'planning' });
  expect(await commands.start(alice, 'conn', input)).toEqual(accepted);
  expect(admitted).toEqual([input]);
  expect(store.run(accepted.runId)?.customInstructions).toBe('Prefer focused tests.');
  const fingerprint = createHmac('sha256', requestKey).update(JSON.stringify(['start', 'conn', input])).digest('hex');
  expect(db.prepare('SELECT fingerprint FROM run_requests WHERE request_id=?').pluck().get('start-1')).toBe(fingerprint);

  await expect(commands.start(alice, 'conn', startRun({ workItemKey: '43' }))).rejects.toThrow('REQUEST_ID_REUSED');
  await expect(commands.start(alice, 'conn', startRun({ ...input, customInstructions: 'Choose another design.' })))
    .rejects.toThrow('REQUEST_ID_REUSED');
  await expect(commands.start(alice, 'conn-other', input)).rejects.toThrow('REQUEST_ID_REUSED');
  expect(admitted).toHaveLength(1);

  const duplicate = startRun({ startRequestId: 'start-2', workItemKey: '44' });
  const [first, second] = await Promise.all([commands.start(alice, 'conn', duplicate), commands.start(alice, 'conn', duplicate)]);
  expect(second).toEqual(first);
});

it('returns RUN_ALREADY_ACTIVE for a second run on the issue', async () => {
  const { db, commands } = fixture();
  await commands.start(alice, 'conn', startRun());
  await expect(commands.start(alice, 'conn', startRun({ startRequestId: 'start-2' }))).rejects.toThrow('RUN_ALREADY_ACTIVE');
  expect(db.prepare('SELECT request_id FROM run_requests').pluck().all()).toEqual(['start-1']);
});

it('rejects a stale revision with PLAN_REVISION_CHANGED', async () => {
  const { store, commands } = fixture();
  const { runId } = awaiting(store, 2);
  await expect(commands.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'approve' })).rejects.toThrow('PLAN_REVISION_CHANGED');
  expect(store.run(runId)?.state).toBe('awaiting_approval');
  expect(store.revisions(runId).at(-1)?.decision).toBeNull();
});

it('closes request changes after revision 3', () => {
  const { store, commands } = fixture();
  const { runId } = awaiting(store, 3);
  const changes = { requestId: 'decision-1', revision: 3, decision: 'request_changes', feedback: 'Split it further' } as const;
  expect(() => commands.decide(alice, runId, changes)).toThrow('PLAN_DECISION_CLOSED');
  expect(store.run(runId)).toMatchObject({ state: 'awaiting_approval', pendingFeedback: null });
});

it.each(['factory_managed', 'github_managed', 'byoc'] as const)('approves only the published %s revision and replays after the head moves', async (mode) => {
  const { clock, store, commands, runId, ports, pull, approve, changes } = checkedRun(database(), alice.id, mode);
  clock.now = 2_000;
  const accepted = await commands.decide(alice, runId, approve);
  expect(accepted).toEqual({ operationId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  expect(store.run(runId)).toMatchObject({ state: 'working', nextPollAt: 2_000 });
  expect(store.pieces(runId).map(({ pieceId, state, dependsOn }) => [pieceId, state, dependsOn])).toEqual([
    ['p1', 'pending', []], ['p2', 'pending', ['p1']],
  ]);
  expect(store.revisions(runId)).toMatchObject([{ revision: 1, decision: 'approve', feedback: null, decidedAt: 2_000 }]);
  expect(store.activeSession(runId, 'planner', null)).toBeUndefined();
  expect(ports.calls).toContain('github.pullFiles');
  ports.copilot.commit(pull.number, { 'src/p1.ts': 'later' });
  ports.calls.length = 0;
  expect(await commands.decide(alice, runId, approve)).toEqual(accepted);
  expect(() => commands.decide(alice, runId, { ...approve, decision: 'reject' })).toThrow('REQUEST_ID_REUSED');
  await expect(commands.decide(alice, runId, { ...approve, requestId: 'decision-2' })).rejects.toThrow('PLAN_DECISION_CLOSED');
  expect(ports.calls).toEqual([]);
  expect(changes).toEqual([runId]);
});

it.each(['moved', 'incomplete', 'renamed', 'different plan', 'invalid documents', 'missing PR', 'reported drift'])(
  'withdraws a stale plan without creating pieces or an approval receipt: %s', async (drift) => {
    const db = database();
    const { runId, commands, ports, pull, initial, paths, store, approve, changes } = checkedRun(db);
    const tree = ports.state.files.get(initial)!;
    if (drift === 'moved') ports.copilot.commit(pull.number, { 'src/p1.ts': 'outside' });
    if (drift === 'incomplete') pull.complete = false;
    if (drift === 'renamed') pull.files[0]!.previousPath = 'src/removed.ts';
    if (drift === 'different plan') tree.set(paths.plan, tree.get(paths.plan)!.replace('Encode the offset.', 'Do something else.'));
    if (drift === 'invalid documents') tree.delete(paths.adr);
    if (drift === 'missing PR') ports.state.pulls.length = 0;
    if (drift === 'reported drift') ports.fault('github.pull', 'refuse', 'PULL_HEAD_CHANGED');
    await expect(commands.decide(alice, runId, approve)).rejects.toThrow('PLAN_REVISION_CHANGED');
    expect(store.run(runId)?.state).toBe('needs_attention');
    expect(store.revisions(runId)[0]?.decision).toBeNull();
    expect(store.pieces(runId)).toEqual([]);
    expect(store.scopeHold(runId)).toMatchObject({
      pass: 'planner_revise', baseSha: pull.baseSha, startSha: initial, pullNumber: pull.number,
    });
    expect(changes).toEqual([runId]);
    expect(db.prepare('SELECT COUNT(*) FROM run_requests').pluck().get()).toBe(0);
  },
);

it('a scope recheck uses the original base, applies once with its receipt and never publishes', async () => {
  const { runId, commands, ports, pull, initial, paths, store, approve, changes, effects } = checkedRun(database());
  const original = ports.state.files.get(initial)!.get(paths.plan)!;
  const offending = ports.copilot.commit(pull.number, { 'src/addition.ts': 'outside' });
  await expect(commands.decide(alice, runId, approve)).rejects.toThrow('PLAN_REVISION_CHANGED');
  const hold = store.scopeHold(runId)!;
  expect(hold.observedHeadSha).toBe(offending);
  const input = { action: 'recheck_scope', holdId: hold.id, requestId: 'scope' } as const;
  await expect(commands.act(alice, runId, { ...input, holdId: 'stale' })).rejects.toThrow('ACTION_UNAVAILABLE');
  ports.calls.length = 0;
  const receipt = await commands.act(alice, runId, input);
  expect(store.scopeHold(runId)?.paths).toContain('src/addition.ts');
  const corrected = ports.copilot.commit(pull.number, { 'src/addition.ts': null, [paths.plan]: `${original}\n` });
  pull.files = pull.files.filter(({ path }) => path !== 'src/addition.ts');
  expect(await commands.act(alice, runId, input)).toEqual(receipt);
  expect(store.run(runId)?.state).toBe('needs_attention');
  const retry = { ...input, requestId: 'scope-next' };
  const cleared = await commands.act(alice, runId, retry);
  expect(store.scopeHold(runId)).toBeNull();
  expect(store.run(runId)?.state).toBe('awaiting_approval');
  expect(store.revisions(runId).at(-1)).toMatchObject({ revision: 2, decision: null, headSha: corrected });
  expect(store.pieces(runId)).toEqual([]);
  expect(effects.all(runId)).toEqual([]);
  expect(ports.calls.every((call) => /^github\.(pull|pullFiles|compareAncestry|compare|fileAt)$/.test(call))).toBe(true);
  expect(await commands.act(alice, runId, retry)).toEqual(cleared);
  expect(changes).toHaveLength(3);
  await expect(commands.decide(alice, runId, approve)).rejects.toThrow('PLAN_REVISION_CHANGED');
  await commands.decide(alice, runId, { ...approve, revision: 2 });
  expect(store.run(runId)?.state).toBe('working');
});

it('does not approve a superseding revision with an unchanged plan', async () => {
  const { runId, commands, ports, pull, paths, store, approve, plan } = checkedRun(database());
  store.decideRevision(runId, 1, 'request_changes', 'Clarify scope.');
  const headSha = ports.copilot.commit(pull.number, { [paths.adr]: `${ports.state.files.get(pull.headSha)!.get(paths.adr)}\n` });
  store.setPull(runId, pull);
  store.appendRevision(runId, plan, { headSha, outsideFiles: 0 });
  await expect(commands.decide(alice, runId, { ...approve, revision: 2 })).rejects.toThrow('PLAN_REVISION_CHANGED');
  expect(store.scopeHold(runId)).toMatchObject({ pass: 'planner_revise', startSha: headSha });
  expect(store.pieces(runId)).toEqual([]);
});

it('keeps rate limits retryable and cannot approve without a comparison base', async () => {
  const { commands, runId, approve, store, ports, pull } = checkedRun(database(), alice.id, 'github_managed', null);
  ports.fault('github.pull', 'refuse', 'RATE_LIMITED');
  await expect(commands.decide(alice, runId, approve)).rejects.toThrow('RATE_LIMITED');
  expect(store.run(runId)?.state).toBe('awaiting_approval');
  delete pull.baseSha;
  await expect(commands.decide(alice, runId, approve)).rejects.toThrow('PLAN_REVISION_CHANGED');
  expect(store.scopeHold(runId)?.cause).toBe('PHASE_DIFF_INCOMPLETE');
  expect(store.pieces(runId)).toEqual([]);
});

it.each(['github_managed', 'factory_managed', 'byoc'] as const)(
  'never substitutes the live PR base or a later planner for a missing %s launch SHA', async (mode) => {
    const { commands, runId, approve, store, ports, pull, session } = checkedRun(database(), alice.id, mode, null);
    const later = store.addSession({ ...session, pieceId: null, role: 'planner', headSha: pull.baseSha! });
    store.updateSession(later.id, { active: false });
    await expect(commands.decide(alice, runId, approve)).rejects.toThrow('PLAN_REVISION_CHANGED');
    const hold = store.scopeHold(runId)!;
    expect(hold).toMatchObject({ baseSha: null, cause: 'PHASE_DIFF_INCOMPLETE' });
    await commands.act(alice, runId, { action: 'recheck_scope', requestId: 'recheck', holdId: hold.id });
    expect(store.scopeHold(runId)).toEqual(hold);
    expect(store.run(runId)?.state).toBe('needs_attention');
    expect(store.revisions(runId)[0]?.decision).toBeNull();
    expect(store.pieces(runId)).toEqual([]);
    expect(ports.calls).not.toContain('github.compare');
  },
);

it('does not treat a symbolic ref as a recorded planning commit', async () => {
  const { commands, runId, approve, store, ports } = checkedRun(database(), alice.id, 'github_managed', 'main');
  await expect(commands.decide(alice, runId, approve)).rejects.toThrow('PLAN_REVISION_CHANGED');
  expect(store.scopeHold(runId)).toMatchObject({ baseSha: null, cause: 'PHASE_DIFF_INCOMPLETE' });
  expect(ports.calls).not.toContain('github.compareAncestry');
});

it.each(['idle', 'timed_out'] as const)('retains synchronous rejection but refuses approval with an active %s planner row', async (providerState) => {
  const { commands, runId, approve, store, session } = checkedRun(database());
  const planner = store.addSession({ ...session, pieceId: null, role: 'planner', headSha: null });
  store.updateSession(planner.id, { providerState });
  await expect(commands.decide(alice, runId, approve)).rejects.toThrow('PLAN_REVISION_CHANGED');
  const reject = { ...approve, decision: 'reject' } as const;
  expect(() => commands.decide(alice, runId, { ...reject, revision: 2 })).toThrow('PLAN_REVISION_CHANGED');
  commands.decide(alice, runId, reject);
  expect(store.activeSession(runId, 'planner', null)).toBeUndefined();
  expect(store.run(runId)?.state).toBe('rejected');
  expect(() => commands.decide(alice, runId, { ...reject, requestId: 'late' })).toThrow('PLAN_DECISION_CLOSED');
});

it('checks the original planning baseline again when applying the command', async () => {
  const { runId, commands, ports, pull, store, approve } = checkedRun(database());
  vi.spyOn(ports.github, 'pullFiles').mockImplementationOnce(async () => {
    store.upsertWorkspace({
      runId, branchName: pull.headRef, workspacePath: 'workspace', baseSha: 'b'.repeat(40), state: 'ready',
    });
    return { complete: true, files: pull.files };
  });
  await expect(commands.decide(alice, runId, approve)).rejects.toThrow('PLAN_REVISION_CHANGED');
  expect(store.pieces(runId)).toEqual([]);
  store.decideRevision(runId, 1, 'reject', null);
  await expect(commands.decide(alice, runId, approve)).rejects.toThrow('PLAN_DECISION_CLOSED');
});

it('a later hold wins a scope recheck race', async () => {
  const { runId, commands, ports, pull, store, approve } = checkedRun(database());
  pull.complete = false;
  await expect(commands.decide(alice, runId, approve)).rejects.toThrow('PLAN_REVISION_CHANGED');
  const held = store.scopeHold(runId)!;
  pull.complete = true;
  vi.spyOn(ports.github, 'pullFiles').mockImplementationOnce(async () => {
    store.setScopeHold(runId, { ...held, id: 'newer' });
    return { complete: true, files: pull.files };
  });
  await expect(commands.act(alice, runId, { action: 'recheck_scope', requestId: 'scope', holdId: held.id }))
    .rejects.toThrow('ACTION_UNAVAILABLE');
  expect(store.scopeHold(runId)?.id).toBe('newer');
});

it('never releases an unpublished scope hold against a replaced workspace', async () => {
  const { runId, commands, pull, initial, store, ports } = checkedRun(database(), alice.id, 'factory_managed');
  store.upsertWorkspace({ runId, workspacePath: 'workspace', branchName: pull.headRef, headSha: initial, state: 'ready' });
  store.setScopeHold(runId, {
    id: 'h1', pass: 'planner_revise', sessionRowId: null, pieceId: null, attempt: null, startSha: initial,
    observedHeadSha: initial, branchName: pull.headRef, baseSha: null, pullNumber: pull.number, cause: 'UNPUBLISHED', paths: [],
  });
  store.block(runId, 'needs_attention', 'PHASE_SCOPE_INVALID');
  const input = { action: 'recheck_scope', requestId: 'scope', holdId: 'h1' } as const;
  ports.fault('github.pull', 'refuse', 'PULL_HEAD_CHANGED');
  await expect(commands.act(alice, runId, input)).rejects.toThrow('ACTION_UNAVAILABLE');
  await expect(commands.act(alice, runId, input, async () => {
    store.updateWorkspace(runId, { headSha: 'c'.repeat(40) });
  })).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(store.scopeHold(runId)?.id).toBe('h1');
});

it('releasing one scope hold cannot release a different piece blocker', async () => {
  const { runId, commands, pull, initial, store, plan } = checkedRun(database());
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  store.transition(runId, ['awaiting_approval'], 'working');
  store.updatePiece(runId, 'p2', { state: 'failed', blocker: 'implementer_failed' });
  store.setScopeHold(runId, {
    id: 'h1', pass: 'implement_piece', sessionRowId: null, pieceId: 'p1', attempt: null, startSha: initial,
    observedHeadSha: initial, branchName: pull.headRef, baseSha: null, pullNumber: pull.number,
    cause: 'APPROVED_HEAD_CHANGED', paths: [],
  });
  store.block(runId, 'needs_attention', 'PHASE_SCOPE_INVALID');
  expect(() => commands.act(alice, runId, { action: 'skip_piece', pieceId: 'p2', requestId: 'skip' })).toThrow('ACTION_UNAVAILABLE');
  await commands.act(alice, runId, { action: 'recheck_scope', requestId: 'scope', holdId: 'h1' });
  expect(store.scopeHold(runId)).toBeNull();
  expect(store.run(runId)).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECES_BLOCKED' });
});

it.each(['revision', 'stop', 'generation', 'planner', 'epoch', 'access', 'effect'] as const)(
  'does not approve if %s changes during a provider read', async (change) => {
    const db = database();
    const { runId, commands, ports, pull, store, approve, access, effects, plan, session } = checkedRun(db);
    vi.spyOn(ports.github, 'pullFiles').mockImplementationOnce(async () => {
      expect(db.inTransaction).toBe(false);
      if (change === 'revision') store.appendRevision(runId, plan, { headSha: pull.headSha, outsideFiles: 0 });
      if (change === 'stop') commands.stop(alice, runId);
      if (change === 'generation') store.advanceGeneration(runId, 2);
      if (change === 'planner') store.addSession({ ...session, role: 'planner', headSha: pull.headSha, pieceId: null });
      if (change === 'epoch') db.prepare('UPDATE runs SET ownership_epoch=2 WHERE id=?').run(runId);
      if (change === 'access') access.grant = 'denied';
      if (change === 'effect') effects.begin(effects.reserve({
        runId, pieceId: null, kind: 'post_comment', subject: 'uncertain', generation: 1,
      }).id);
      return { complete: true, files: pull.files };
    });
    await expect(commands.decide(alice, runId, approve)).rejects.toThrow(change === 'access' ? 'NOT_FOUND' : 'PLAN_REVISION_CHANGED');
    expect(store.pieces(runId)).toEqual([]);
    expect(store.revisions(runId)[0]?.decision).toBeNull();
    expect(store.scopeHold(runId)).toBeNull();
  },
);

it('does not use a missing engine or missing approval SHA as permission to approve', async () => {
  const { runId, commands, approve, deps, store } = checkedRun(database());
  const { withCurrentRun: _engine, ...withoutEngine } = deps;
  await expect(createRunCommands(withoutEngine).decide(alice, runId, approve)).rejects.toThrow('ACTION_UNAVAILABLE');
  store.appendRevision(runId, plan);
  await expect(commands.decide(alice, runId, { ...approve, revision: 2 })).rejects.toThrow('PLAN_REVISION_CHANGED');
  expect(store.pieces(runId)).toEqual([]);
});

it.each(['github_managed', 'factory_managed', 'byoc'] as const)('a lost response is replayed even after the head moves (%s)', async (mode) => {
  const db = database();
  const { commands, changes, deps, runId, ports, pull, fix, store, pieceId, control } = await pendingPiece(db, alice.id, true, mode);
  const input = { ...fix, guidance: 'Guard the boundary.' };
  const sessions = store.sessions(runId);
  const first = await commands.act(alice, runId, input);
  expect(store.reviewControl(runId, pieceId)).toEqual({
    ...control, ownerCycles: 1, version: control.version + 1,
    decision: { ...control.decision, disposition: 'requested', guidance: input.guidance },
  });
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'in_review', roundsUsed: 2, openFindings: 2 });
  expect(store.rounds(runId, pieceId)[0]?.state).toBe('posted');
  expect(store.sessions(runId)).toEqual(sessions);
  expect(store.run(runId)).toMatchObject({ state: 'working', nextPollAt: deps.now(), attentionCode: null });
  ports.copilot.commit(pull.number, { 'src/p1.ts': 'a later change' });
  ports.calls.length = 0;
  const restarted = createRunCommands({ ...deps, store: createRunStore(db) });
  const replay = await restarted.act(alice, runId, input);
  expect(replay.operationId).toBe(first.operationId);
  expect(await restarted.act(alice, runId, { guidance: input.guidance, ...fix })).toEqual(first);
  await expect(restarted.act(alice, runId, { ...input, guidance: 'Different' })).rejects.toThrow('REQUEST_ID_REUSED');
  await expect(restarted.act(alice, runId, { ...input, requestId: 'second' })).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(ports.calls).toEqual([]);
  expect(changes).toEqual([runId]);
  expect(store.pieceDecisions(runId)).toEqual([{
    id: fix.decisionId, runId, pieceId, requestId: 'fix', action: 'request_fix', reviewAttempt: 1, ownershipEpoch: 1,
    reviewedSha: control.decision!.reviewedSha, branchHeadSha: fix.expectedHeadSha, version: control.version,
    reason: 'fix_limit', evidenceDigest: control.decision!.evidenceDigest, decidedAt: deps.now(),
  }]);
  expect(JSON.stringify(store.activity(runId, 12))).not.toMatch(/Guard the boundary|Skips a row|cursor-check/);
});

it('refuses a fix that fits as a request but has no room for the claimed session', async () => {
  const { commands, runId, ports, store, pieceId, head, recheck, fix } = await pendingPiece(database());
  ports.state.statuses.set(head, Array.from({ length: 32 }, (_, index) => ({
    context: `offset-${index}`, state: 'error' as const, url: `https://example.test/${'x'.repeat(1_880)}`,
  })));
  await commands.act(alice, runId, recheck);
  const pending = store.reviewControl(runId, pieceId)!.decision!;
  const bytes = Buffer.byteLength(JSON.stringify({ ...pending, disposition: 'requested', guidance: '' }));
  const guidance = 'a'.repeat(65_536 - bytes);
  expect(guidance.length).toBeLessThanOrEqual(4_000);
  const input = { ...fix, decisionId: pending.id, guidance };
  await expect(commands.act(alice, runId, input)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(store.reviewControl(runId, pieceId)?.ownerCycles).toBe(0);
  await commands.act(alice, runId, { ...input, guidance: 'Use the original evidence.' });
  expect(store.reviewControl(runId, pieceId)?.ownerCycles).toBe(1);
});

it('serializes two different request IDs for a decision and replays the winner', async () => {
  const { commands, changes, runId, fix, store, pieceId } = await pendingPiece(database());
  const results = await Promise.allSettled([fix, { ...fix, requestId: 'other' }, fix].map((input) =>
    commands.act(alice, runId, input)));
  expect(results).toMatchObject([
    { status: 'fulfilled' }, { status: 'rejected', reason: { code: 'ACTION_UNAVAILABLE' } }, { status: 'fulfilled' },
  ]);
  expect(results[0]).toEqual(results[2]);
  expect(store.reviewControl(runId, pieceId)).toMatchObject({
    ownerCycles: 1, decision: { disposition: 'requested', claimedSessionId: null, guidance: null },
  });
  expect(store.pieceDecisions(runId)).toHaveLength(1);
  expect(changes).toEqual([runId]);
});

it('replays a queued approval before a second ownership probe, but never grants a new action on an outage', async () => {
  const db = database();
  const { runId, store, effects, ports, deps, approve } = checkedRun(db);
  let probes = 0;
  const engine = createRunEngine({
    store, effects, access: { open: async () => ports },
    verifyOwnershipBeforeWrite: async () => {
      expect(db.inTransaction).toBe(false);
      return ++probes === 1 ? 'owned' : 'unverified';
    },
  });
  const commands = createRunCommands({ ...deps, withCurrentRun: engine.withCurrentRun });
  const [first, replay] = await Promise.all([commands.decide(alice, runId, approve), commands.decide(alice, runId, approve)]);
  expect(replay).toEqual(first);
  expect(probes).toBe(1);
  await expect(commands.act(alice, runId, { action: 'recheck_scope', holdId: 'h', requestId: 'new' }))
    .rejects.toThrow('TEMPORARILY_UNAVAILABLE');
});

it.each(['denied', 'mirrored'] as const)('will not replay a queued receipt after local access becomes %s', async (loss) => {
  const db = database();
  const { deps, runId, access, accept } = await pendingPiece(db);
  const commands = createRunCommands({
    ...deps, onRunChanged() {
      if (loss === 'denied') access.grant = 'denied';
      else db.prepare("UPDATE runs SET sync_mode='mirrored' WHERE id=?").run(runId);
    },
  });
  const [first, replay] = await Promise.allSettled([commands.act(alice, runId, accept), commands.act(alice, runId, accept)]);
  expect(first.status).toBe('fulfilled');
  expect(replay).toMatchObject({ status: 'rejected', reason: { code: loss === 'denied' ? 'NOT_FOUND' : 'RUN_MIRRORED' } });
});

it('acceptance retains the exact review, failed checks and unresolved count and does not bypass another blocker', async () => {
  const { commands, runId, accept, store, pieceId, control, verdict, effects } = await pendingPiece(database());
  store.updatePiece(runId, 'p2', { state: 'failed', blocker: 'implementer_failed' });
  const before = store.pieces(runId)[1];
  await commands.act(alice, runId, accept);
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'ready', openFindings: 2, checks: 'failed', roundsUsed: 2 });
  expect(store.pieces(runId)[1]).toEqual(before);
  expect(store.rounds(runId, pieceId)[0]).toMatchObject({ state: 'concluded', verdict });
  expect(store.reviewControl(runId, pieceId)?.decision).toEqual({ ...control.decision, disposition: 'accepted' });
  expect(store.pieceDecisions(runId)).toMatchObject([{ id: accept.decisionId, action: 'accept' }]);
  expect(store.run(runId)).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECES_BLOCKED' });
  expect(effects.all(runId)).toEqual([]);
});

it('rechecks replace the decision and may remove a failure but cannot clear a structured finding', async () => {
  const { commands, runId, accept, recheck, store, pieceId, head, ports, control } = await pendingPiece(database());
  ports.state.statuses.set(head, [{ context: 'cursor-check', state: 'success', url: null }]);
  const first = await commands.act(alice, runId, recheck);
  const after = store.reviewControl(runId, pieceId)!;
  expect(after).toMatchObject({ automaticClosed: true, ownerCycles: 0, version: control.version + 1,
    decision: { disposition: 'pending', failingChecks: [], branchHeadSha: head } });
  expect(after.decision!.id).not.toBe(recheck.decisionId);
  expect(after.decision!.evidenceDigest).not.toBe(control.decision!.evidenceDigest);
  expect(store.run(runId)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'in_review', openFindings: 1, checks: 'passed', checksPassed: 1 });
  expect(store.rounds(runId, pieceId)[0]?.state).toBe('posted');
  expect(await commands.act(alice, runId, recheck)).toEqual(first);
  await expect(commands.act(alice, runId, accept)).rejects.toThrow('ACTION_UNAVAILABLE');
  await commands.act(alice, runId, { ...accept, decisionId: after.decision!.id });
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'ready', openFindings: 1 });
  expect(store.run(runId)?.state).toBe('working');
  expect(store.pieceDecisions(runId)).toMatchObject([
    { id: recheck.decisionId, action: 'recheck', version: control.version },
    { id: after.decision!.id, action: 'accept', version: after.version },
  ]);
});

it('concludes a checks-only review on a clear recheck without dispatch or any effect', async () => {
  const { commands, runId, store, pieceId, ports, recheck, head, effects } = await pendingPiece(database(), alice.id, false);
  const sessions = store.sessions(runId);
  ports.state.statuses.set(head, [{ context: 'cursor-check', state: 'success', url: null }]);
  await commands.act(alice, runId, recheck);
  expect(store.reviewControl(runId, pieceId)).toMatchObject({ automaticClosed: true, decision: null, ownerCycles: 0 });
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'ready', openFindings: 0, checks: 'passed' });
  expect(store.pieces(runId)[1]?.state).toBe('pending');
  expect(store.run(runId)?.state).toBe('working');
  expect(store.rounds(runId, pieceId)[0]?.state).toBe('concluded');
  expect(store.sessions(runId)).toEqual(sessions);
  expect(effects.all(runId)).toEqual([]);
  expect(ports.calls.every((call) => /^github\.(pull|fileAt|compare|compareAncestry|checkRuns|statuses|workflowRuns)$/.test(call))).toBe(true);
});

it('rechecks the evidence behind an unrelated failure instead of carrying the classification forward', async () => {
  const { commands, runId, store, ports: { state }, pieceId, recheck, initial, head } = await pendingPiece(database(), alice.id, false);
  const failure = {
    name: 'style', appId: 5, checkRunId: 23, diagnosticDigest: 'f'.repeat(64), sourceRule: 'trailing_whitespace',
    path: 'src/legacy.ts', location: { startLine: 1, endLine: 1, startColumn: null, endColumn: null },
  } as const;
  for (const tree of state.files.values()) tree.set(failure.path, 'trailing \n');
  state.statuses.delete(head);
  state.checkRuns.set(head, [{ id: 23, name: 'style', appId: 5, status: 'completed', conclusion: 'failure', url: null }]);
  state.failureEvidence.set(initial, [{ ...failure, checkRunId: 15 }]);
  state.failureEvidence.set(head, [failure]);
  await commands.act(alice, runId, recheck);
  const current = store.reviewControl(runId, pieceId)!.decision!;
  expect(current.reason).toBe('unrelated_failures');
  expect(current.failingChecks[0]?.unrelated).toEqual({ beforeRef: `${initial}:15`, afterRef: `${head}:23` });
  state.failureEvidence.delete(initial);
  await commands.act(alice, runId, { ...recheck, requestId: 'again', decisionId: current.id });
  const updated = store.reviewControl(runId, pieceId)!.decision!;
  expect(updated.reason).not.toBe('unrelated_failures');
  expect(updated.failingChecks[0]?.unrelated).toBeUndefined();
  expect(store.pieces(runId)[0]?.roundsUsed).toBe(2);
});

it.each(['head', 'reported drift', 'checks', 'approval', 'pending', 'missing verdict', 'failed read'] as const)(
  'decision tied to evidence: %s cannot be silently accepted or spent', async (drift) => {
    const { commands, runId, fix, recheck, store, pieceId, ports, pull, head, control, effects } = await pendingPiece(database());
    if (drift === 'head') ports.copilot.commit(pull.number, { 'src/p1.ts': 'changed' });
    if (drift === 'reported drift') ports.fault('github.pull', 'refuse', 'PULL_HEAD_CHANGED');
    if (drift === 'checks') ports.state.statuses.set(head, [{ context: 'other', state: 'failure', url: null }]);
    if (drift === 'pending') ports.state.statuses.get(head)!.push({ context: 'extra', state: 'pending', url: null });
    if (drift === 'approval') ports.state.workflowRuns.push({
      id: 'gated', headSha: head, pullNumbers: [pull.number], status: 'action_required',
      event: 'pull_request', conclusion: 'action_required', url: null,
    });
    if (drift === 'missing verdict') ports.state.files.delete(head);
    if (drift === 'failed read') ports.fault('github.statuses', 'refuse', 'PROVIDER_ERROR');
    const action = drift === 'approval' || drift === 'pending' ? recheck : fix;
    await expect(commands.act(alice, runId, action)).rejects.toThrow('ACTION_UNAVAILABLE');
    expect(store.pieceDecisions(runId)).toEqual([]);
    expect(store.pieces(runId)[0]?.state).toBe('in_review');
    const current = store.reviewControl(runId, pieceId)!;
    expect(current.ownerCycles).toBe(0);
    if (drift === 'head' || drift === 'reported drift') {
      expect(current.decision).toBeNull();
      expect(store.rounds(runId, pieceId)[0]?.state).toBe('discarded');
      expect(store.run(runId)?.state).toBe('working');
    } else if (drift === 'checks') {
      expect(current.decision?.id).not.toBe(control.decision!.id);
      expect(current.decision).toMatchObject({ disposition: 'pending', failingChecks: [{ name: 'other' }] });
    } else {
      expect(store.run(runId)?.state).toBe('needs_attention');
      expect(current.decision?.disposition).toBe('pending');
    }
    expect(ports.calls).not.toContain('github.approveWorkflowRun');
    expect(effects.all(runId)).toEqual([]);
  },
);

it.each(['piece', 'review', 'session', 'control', 'ownership', 'access', 'offered', 'stopping', 'effect', 'binding'] as const)(
  'refuses to spend if %s changes during the read, without a receipt or decision', async (race) => {
    const db = database();
    const { commands, runId, accept, store, effects, ports, pieceId, control, head, access, reviewer, pull } = await pendingPiece(db);
    const statuses = ports.github.statuses;
    vi.spyOn(ports.github, 'statuses').mockImplementationOnce(async (sha) => {
      expect(db.inTransaction).toBe(false);
      if (race === 'piece') store.updatePiece(runId, pieceId, { blocker: 'reviewer_failed' });
      if (race === 'review') store.addRound({ runId, pieceId, reviewerSession: reviewer.id, headSha: head });
      if (race === 'session') store.updateSession(reviewer.id, { active: true });
      if (race === 'control') store.saveReviewControl(runId, pieceId, control.version, { ...control, version: control.version + 1 });
      if (race === 'ownership') db.prepare('UPDATE runs SET ownership_epoch=2 WHERE id=?').run(runId);
      if (race === 'access') access.grant = 'unverified';
      if (race === 'offered') access.offered = false;
      if (race === 'stopping') commands.stop(alice, runId);
      if (race === 'binding') store.setPull(runId, { ...pull, headSha: 'f'.repeat(40) });
      if (race === 'effect') effects.begin(effects.reserve({ runId, pieceId, generation: 1, kind: 'post_comment', subject: 'uncertain' }).id);
      return statuses(sha);
    });
    await expect(commands.act(alice, runId, accept)).rejects.toThrow(race === 'access' ? 'ACCESS_UNVERIFIED' : 'ACTION_UNAVAILABLE');
    expect(store.pieceDecisions(runId)).toEqual([]);
    expect(store.reviewControl(runId, pieceId)?.decision?.disposition).toBe('pending');
    expect(db.prepare('SELECT COUNT(*) FROM run_requests WHERE request_id=?').pluck().get(accept.requestId)).toBe(0);
  },
);

it('does not spend a superseded or misaddressed review, even with a valid decision ID', async () => {
  const db = database();
  const { commands, runId, ports, store, fix, accept, recheck, pieceId, reviewer, head } = await pendingPiece(db);
  await expect(commands.act(alice, runId, { ...fix, guidance: 'a\0b' })).rejects.toThrow('INVALID_REQUEST');
  for (const input of [
    { ...accept, pieceId: 'p2' }, { ...fix, reviewAttempt: 3 }, { ...recheck, expectedHeadSha: '1'.repeat(40) },
    { ...fix, decisionId: 'retired' },
  ]) await expect(commands.act(alice, runId, input)).rejects.toThrow('ACTION_UNAVAILABLE');
  store.updateSession(reviewer.id, { active: true });
  await expect(commands.act(alice, runId, fix)).rejects.toThrow('ACTION_UNAVAILABLE');
  store.updateSession(reviewer.id, { active: false });
  store.addRound({ runId, pieceId, reviewerSession: reviewer.id, headSha: head });
  await expect(commands.act(alice, runId, recheck)).rejects.toThrow('ACTION_UNAVAILABLE');
  db.prepare("UPDATE runs SET sync_mode='mirrored' WHERE id=?").run(runId);
  await expect(commands.act(alice, runId, accept)).rejects.toThrow('RUN_MIRRORED');
  expect(store.pieceDecisions(runId)).toEqual([]);
  expect(ports.calls).toEqual([]);
});

it('does not authorize a mismatched check disclosure, native reference or open count', async () => {
  const { runId, commands, store, control, fix, pieceId, pull, ports } = await pendingPiece(database());
  const decision = control.decision!;
  store.updatePiece(runId, pieceId, { openFindings: 1 });
  await expect(commands.act(alice, runId, fix)).rejects.toThrow('ACTION_UNAVAILABLE');
  store.updatePiece(runId, pieceId, { openFindings: 2 });
  store.saveReviewControl(runId, pieceId, control.version, {
    ...control, version: control.version + 1, decision: { ...decision, nativeReview: {
      pullNumber: pull.number, headSha: pull.headSha, providerRef: 'unknown', findingCount: 0,
    } },
  });
  await expect(commands.act(alice, runId, fix)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(ports.calls).toEqual([]);
  store.saveReviewControl(runId, pieceId, control.version + 1, {
    ...control, version: control.version + 2, decision: { ...decision, failingChecks: [
      { name: 'different', outcome: 'error', url: null },
    ] },
  });
  await expect(commands.act(alice, runId, fix)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(store.pieceDecisions(runId)).toEqual([]);
});

it('requires the same retired reviewer even if no control version changed', async () => {
  const db = database();
  const { commands, runId, ports, fix, reviewer, store } = await pendingPiece(db);
  const statuses = ports.github.statuses;
  vi.spyOn(ports.github, 'statuses').mockImplementationOnce(async (sha) => {
    db.prepare('UPDATE run_sessions SET session_id=? WHERE id=?').run('other', reviewer.id);
    return statuses(sha);
  });
  await expect(commands.act(alice, runId, fix)).rejects.toThrow('ACTION_UNAVAILABLE');
  db.prepare('UPDATE run_sessions SET head_sha=? WHERE id=?').run('a'.repeat(40), reviewer.id);
  await expect(commands.act(alice, runId, fix)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(store.pieceDecisions(runId)).toEqual([]);
});

it('refuses an incomplete stored review rather than interpreting missing findings as none', async () => {
  const db = database();
  const { commands, runId, store, recheck } = await pendingPiece(db);
  db.prepare("UPDATE run_review_rounds SET verdict_json=json_remove(verdict_json,'$.findings') WHERE run_id=?").run(runId);
  await expect(commands.act(alice, runId, recheck)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(store.pieceDecisions(runId)).toEqual([]);
  expect(store.pieces(runId)[0]?.state).toBe('in_review');
});

it('does not release a second pending owner decision when accepting the current piece', async () => {
  const { commands, runId, store, control, accept } = await pendingPiece(database());
  store.updatePiece(runId, 'p2', { state: 'in_review' });
  store.saveReviewControl(runId, 'p2', null, { ...control, decision: { ...control.decision!, id: 'pending-p2' } });
  await commands.act(alice, runId, accept);
  expect(store.run(runId)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
  expect(store.reviewControl(runId, 'p2')?.decision?.id).toBe('pending-p2');
});

it('preserves activity, choice and receipt atomicity if a control or receipt write loses', async () => {
  const { commands, changes, runId, fix, store, pieceId, control } = await pendingPiece(database());
  const events: string[] = [];
  store.setActivityBus({ publish: (event) => events.push(event.title), notifyFinalized() {} });
  vi.spyOn(store, 'saveReviewControl').mockReturnValueOnce(false);
  await expect(commands.act(alice, runId, fix)).rejects.toThrow('ACTION_UNAVAILABLE');
  vi.spyOn(store, 'recordRequest').mockImplementationOnce(() => { throw new ApiFailure('REQUEST_ID_REUSED'); });
  await expect(commands.act(alice, runId, fix)).rejects.toThrow('REQUEST_ID_REUSED');
  expect(store.reviewControl(runId, pieceId)).toEqual(control);
  expect(store.run(runId)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
  expect(store.pieceDecisions(runId)).toEqual([]);
  expect(changes).toEqual([]);
  expect(events).toEqual([]);
  await commands.act(alice, runId, fix);
  expect(events.length).toBeGreaterThan(0);
});

it('a pending decision or authorization bars generic retry and skip even underneath another hold', async () => {
  const { commands, store, runId, fix, pieceId } = await pendingPiece(database());
  for (const state of ['pending', 'requested']) {
    if (state === 'requested') await commands.act(alice, runId, fix);
    const run = store.run(runId)!;
    store.block(runId, 'needs_auth', 'ACCESS_LOST');
    store.updatePiece(runId, pieceId, { blocker: 'reviewer_failed' });
    for (const action of ['retry_piece', 'retry_review', 'skip_piece'] as const) {
      expect(() => commands.act(alice, runId, { action, requestId: action, pieceId })).toThrow('ACTION_UNAVAILABLE');
    }
    store.transition(runId, ['needs_auth'], run.state, { attentionCode: run.attentionCode });
    store.updatePiece(runId, pieceId, { blocker: null });
  }
});

it('requests changes on the planner that wrote the plan', () => {
  const { store, commands } = fixture();
  const { runId, planner } = awaiting(store);
  expect(() => commands.decide(alice, runId, {
    requestId: 'decision-blank', revision: 1, decision: 'request_changes', feedback: '   \n\t  ',
  })).toThrow('INVALID_REQUEST');
  commands.decide(alice, runId, { requestId: 'decision-1', revision: 1, decision: 'request_changes', feedback: '  Split the docs  ' });
  expect(store.run(runId)).toMatchObject({ state: 'planning', pendingFeedback: 'Split the docs' });
  expect(store.revisions(runId)).toMatchObject([{ decision: 'request_changes', feedback: 'Split the docs' }]);
  expect(store.activeSession(runId, 'planner', null)?.id).toBe(planner.id);
});

it('rejecting ends the run and releases the planner', () => {
  const { store, commands } = fixture();
  const { runId } = awaiting(store, 3);
  commands.decide(alice, runId, { requestId: 'decision-1', revision: 3, decision: 'reject' });
  expect(store.run(runId)?.state).toBe('rejected');
  expect(store.revisions(runId).at(-1)).toMatchObject({ decision: 'reject', feedback: null });
  expect(store.activeSession(runId, 'planner', null)).toBeUndefined();
  expect(store.pieces(runId)).toEqual([]);
});

it('returns PIECE_BUSY while the implementer is active', () => {
  const { store, commands } = fixture();
  const runId = working(store);
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  const implementer = store.addSession(session(runId, 'p1', 'implementer'));
  const retry = { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' };
  expect(() => commands.act(alice, runId, retry)).toThrow('PIECE_BUSY');
  store.updateSession(implementer.id, { active: false });
  commands.act(alice, runId, retry);
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'pending', blocker: null, issueNumber: 57 });

  store.updatePiece(runId, 'p1', { state: 'in_review', blocker: 'reviewer_failed', prNumber: 61, headSha: 'abc123' });
  const reviewer = store.addSession(session(runId, 'p1', 'reviewer'));
  const review = { requestId: 'action-2', action: 'retry_review', pieceId: 'p1' };
  expect(() => commands.act(alice, runId, review)).toThrow('PIECE_BUSY');
  store.updateSession(reviewer.id, { active: false });
  commands.act(alice, runId, review);
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'in_review', blocker: null });
});

it('resets a factory-managed piece to pending with cleared blocker and optional guidance on retry_piece', () => {
  const { clock, store, commands } = fixture();
  const runId = working(store);
  store.updatePiece(runId, 'p1', {
    state: 'revising', blocker: 'implementer_failed', roundsUsed: 1, attempts: 2, assignedAt: 1_200,
  });
  clock.now = 3_000;
  commands.act(alice, runId, {
    requestId: 'action-1', action: 'retry_piece', pieceId: 'p1', guidance: '  Fix edge case  ',
  });
  expect(store.pieces(runId)[0]).toMatchObject({
    pieceId: 'p1', state: 'pending', blocker: null, retryGuidance: 'Fix edge case', roundsUsed: 1, attempts: 2, assignedAt: 1_200,
  });
  expect(store.run(runId)?.nextPollAt).toBe(3_000);
});

it('retrying a GitHub-managed piece asks Copilot to implement it again', () => {
  const { store, commands } = fixture();
  const runId = store.createRun(newRun(42, { workMode: 'github_managed' }));
  store.createPieces(runId, plan);
  store.transition(runId, ['planning'], 'working');
  // The session of a fix failed. A pending piece gets its implement request again, under its next attempt.
  store.updatePiece(runId, 'p1', { state: 'revising', blocker: 'implementer_failed', roundsUsed: 1, attempts: 1, assignedAt: 1_500 });
  commands.act(alice, runId, { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' });
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'pending', blocker: null, roundsUsed: 1, attempts: 1, assignedAt: 1_500 });
});

it('supports retry_conflicts and retry_visual_evidence for factory_managed runs', () => {
  const { store, commands } = fixture();
  const runId = store.createRun(newRun(42, {
    workMode: 'factory_managed',
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    merger: { model: 'auto', reasoningEffort: null },
  }));
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, {
    outcome: 'failed', attempts: 2, expectedBaseSha: 'base-1', expectedHeadSha: 'head-1',
    problemCode: 'CONFLICT_RESOLUTION_FAILED',
  });
  store.transition(runId, ['planning'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_FAILED', attentionNote: 'Failed.',
  });

  commands.act(alice, runId, { requestId: 'fm-conflict-1', action: 'retry_conflicts', guidance: 'Keep new parser' });
  expect(store.run(runId)?.state).toBe('resolving_conflicts');
  expect(store.conflictAttempts(runId)).toMatchObject([{
    attempt: 1, trigger: 'owner', guidance: 'Keep new parser', mergerModel: 'gpt-5',
  }]);

  store.transition(runId, ['resolving_conflicts'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Missing screenshots.',
  });
  commands.act(alice, runId, {
    requestId: 'fm-visual-1', action: 'retry_visual_evidence', guidance: '  Use the dark theme route  ',
  });
  expect(store.run(runId)?.pendingFeedback).toBe('Use the dark theme route');
  expect(store.activeSession(runId, 'resolver', null)).toMatchObject({
    workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high',
    headSha: 'head-1', pendingTurnId: 'mention:visual-evidence:43:1',
  });
});

it('persists trimmed guidance on retry_planning and retry_review', () => {
  const { store, commands } = fixture();
  const planRunId = store.createRun(newRun(99, { workMode: 'factory_managed' }));
  store.transition(planRunId, ['planning'], 'needs_attention', {
    attentionCode: 'PLANNING_FAILED',
    attentionNote: 'Should we keep SQLite?',
  });
  commands.act(alice, planRunId, {
    requestId: 'plan-guidance-1',
    action: 'retry_planning',
    guidance: '  Yes, keep SQLite.  ',
  });
  expect(store.run(planRunId)).toMatchObject({
    state: 'planning',
    pendingFeedback: 'Yes, keep SQLite.',
  });

  // Retrying planning again with additional guidance appends to existing pendingFeedback.
  store.transition(planRunId, ['planning'], 'needs_attention', {
    attentionCode: 'PLANNING_FAILED',
    attentionNote: 'One more question?',
  });
  commands.act(alice, planRunId, {
    requestId: 'plan-guidance-2',
    action: 'retry_planning',
    guidance: 'Also keep migrations forward-only.',
  });
  expect(store.run(planRunId)?.pendingFeedback).toBe('Yes, keep SQLite.\n\nAlso keep migrations forward-only.');

  // Retrying planning when existing pendingFeedback is already 4,000 chars preserves the COMPLETE newest answer.
  const fullExisting = 'O'.repeat(4_000);
  store.transition(planRunId, ['planning'], 'needs_attention', {
    attentionCode: 'PLANNING_FAILED',
    attentionNote: 'Need confirmation?',
    pendingFeedback: fullExisting,
  });
  const newestAnswer = 'Use OAuth2 with PKCE.';
  commands.act(alice, planRunId, {
    requestId: 'plan-guidance-3',
    action: 'retry_planning',
    guidance: newestAnswer,
  });
  const combined = store.run(planRunId)?.pendingFeedback ?? '';
  expect(combined.length).toBeLessThanOrEqual(4_000);
  expect(combined.endsWith(`\n\n${newestAnswer}`)).toBe(true);

  const workRunId = working(store);
  store.updatePiece(workRunId, 'p1', {
    state: 'in_review',
    blocker: 'reviewer_failed',
    prNumber: 61,
    headSha: 'abc123',
  });
  commands.act(alice, workRunId, {
    requestId: 'review-guidance-1',
    action: 'retry_review',
    pieceId: 'p1',
    guidance: '  Focus on error paths.  ',
  });
  expect(store.pieces(workRunId)[0]).toMatchObject({
    pieceId: 'p1',
    blocker: null,
    retryGuidance: 'Focus on error paths.',
  });

  // GitHub-managed runs reject unsupported guidance on retry_planning, retry_review, and retry_visual_evidence.
  const ghRunId = store.createRun(newRun(101, { workMode: 'github_managed' }));
  store.transition(ghRunId, ['planning'], 'needs_attention', { attentionCode: 'PLANNING_FAILED' });
  expect(() => commands.act(alice, ghRunId, {
    requestId: 'gh-plan-g', action: 'retry_planning', guidance: 'Ignored?',
  })).toThrow('INVALID_REQUEST');

  store.setPull(ghRunId, { number: 102, url: 'https://github.com/org/repo/pull/102', headSha: 'h1' });
  store.transition(ghRunId, ['needs_attention'], 'needs_attention', { attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  expect(() => commands.act(alice, ghRunId, {
    requestId: 'gh-vis-g', action: 'retry_visual_evidence', guidance: 'Ignored?',
  })).toThrow('INVALID_REQUEST');

  store.createPieces(ghRunId, plan);
  store.transition(ghRunId, ['needs_attention'], 'working');
  store.updatePiece(ghRunId, 'p1', { state: 'in_review', blocker: 'reviewer_failed', prNumber: 102, headSha: 'h1' });
  expect(() => commands.act(alice, ghRunId, {
    requestId: 'gh-rev-g', action: 'retry_review', pieceId: 'p1', guidance: 'Ignored?',
  })).toThrow('INVALID_REQUEST');
});

it('increments factory_managed visual-evidence retry attempts 1, 2, 3 across retired local sessions', () => {
  const { store, commands } = fixture();
  const runId = store.createRun(newRun(42, {
    workMode: 'factory_managed',
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
  }));
  const baseSha = 'a'.repeat(40);
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: baseSha });
  store.transition(runId, ['planning'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Missing screenshots.',
  });

  // Unrelated retired conflict resolver session must NOT increment visual-evidence attempt count.
  const conflictSession = store.addSession({
    runId, pieceId: null, role: 'resolver', workMode: 'factory_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: null, headSha: baseSha, pendingTurnId: 'resolve_conflicts',
  });
  store.addLocalTurn({ sessionRowId: conflictSession.id, runId, passKind: 'resolve_conflicts', baseSha });
  store.updateSession(conflictSession.id, { active: false, pendingTurnId: null });

  const runVisualAttempt = (requestId: string, expectedAttempt: number) => {
    commands.act(alice, runId, { requestId, action: 'retry_visual_evidence' });
    const queued = store.activeSession(runId, 'resolver', null)!;
    expect(queued.pendingTurnId).toBe(`mention:visual-evidence:43:${expectedAttempt}`);
    // Simulate factory-managed visual recovery replacing the queued retry with a local turn, then retiring it.
    store.updateSession(queued.id, { active: false, pendingTurnId: null });
    const launched = store.addSession({
      runId, pieceId: null, role: 'resolver', workMode: 'factory_managed',
      model: 'gpt-5', reasoningEffort: 'high', sessionId: null, headSha: baseSha, pendingTurnId: 'fix_visual_evidence',
    });
    store.addLocalTurn({ sessionRowId: launched.id, runId, passKind: 'fix_visual_evidence', baseSha });
    store.updateSession(launched.id, { active: false, pendingTurnId: null });
  };

  runVisualAttempt('fm-ve-1', 1);
  runVisualAttempt('fm-ve-2', 2);
  runVisualAttempt('fm-ve-3', 3);

  const labels = store.activity(runId, 10).map((row) => row.label);
  expect(labels).toContain('Requested Copilot visual-evidence retry 1');
  expect(labels).toContain('Requested Copilot visual-evidence retry 2');
  expect(labels).toContain('Requested Copilot visual-evidence retry 3');
});

it('retries planning from scratch', () => {
  const { store, commands } = fixture();
  const runId = store.createRun(newRun(42));
  const planner = store.addSession({
    runId, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high',
    sessionId: 'planner-1', headSha: null, pendingTurnId: 'turn-2',
  });
  store.transition(runId, ['planning'], 'planning', { planCorrectionUsed: true });
  store.block(runId, 'needs_attention', 'PLAN_INVALID', 'The plan had no pieces.');
  const retry = { requestId: 'action-1', action: 'retry_planning' };
  commands.act(alice, runId, retry);
  expect(store.run(runId)).toMatchObject({
    state: 'planning', attentionCode: null, attentionNote: null, planCorrectionUsed: false, resumeState: null,
  });
  expect(store.sessions(runId)).toMatchObject([{ id: planner.id, active: false }]);
  expect(() => commands.act(alice, runId, { ...retry, requestId: 'action-2' })).toThrow('ACTION_UNAVAILABLE');

  store.block(runId, 'needs_attention', 'PLANNING_FAILED');
  commands.act(alice, runId, { ...retry, requestId: 'action-3' });
  expect(store.run(runId)?.state).toBe('planning');

  store.block(runId, 'needs_attention', 'LOCAL_SESSION_TIMEOUT', 'Planning timed out.');
  commands.act(alice, runId, { ...retry, requestId: 'action-4' });
  expect(store.run(runId)).toMatchObject({ state: 'planning', attentionCode: null, attentionNote: null, planCorrectionUsed: false });

  store.block(runId, 'needs_attention', 'WORKSPACE_DIVERGED', 'Remote branch diverged. Retry planning or stop the run.');
  commands.act(alice, runId, { ...retry, requestId: 'action-5' });
  expect(store.run(runId)).toMatchObject({ state: 'planning', attentionCode: null, attentionNote: null, planCorrectionUsed: false });
});

it('keeps the planner when planning is retried while it waits for the requester', () => {
  const { store, commands } = fixture();
  const runId = store.createRun(newRun(42));
  const planner = store.addSession({
    runId, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high',
    sessionId: 'planner-1', headSha: null, pendingTurnId: 'turn-1',
  });
  store.transition(runId, ['planning'], 'planning', { planCorrectionUsed: true });
  store.block(runId, 'needs_attention', 'PLANNER_WAITING');
  commands.act(alice, runId, { requestId: 'action-1', action: 'retry_planning' });
  expect(store.run(runId)).toMatchObject({
    state: 'planning', attentionCode: null, attentionNote: null, planCorrectionUsed: true, resumeState: null,
  });
  expect(store.sessions(runId)).toMatchObject([{ id: planner.id, active: true, pendingTurnId: 'turn-1' }]);
});

it('recheck releases failed effects and resumes the run', () => {
  const { clock, store, effects, commands } = fixture();
  const runId = working(store);
  const reserve = (kind: 'create_issue' | 'post_comment', subject: string) => {
    const effect = effects.reserve({ runId, pieceId: null, kind, subject, generation: 1 });
    effects.begin(effect.id);
    return effect.id;
  };
  const failed = reserve('create_issue', 'issue:p2');
  effects.fail(failed, 'ACCESS_DENIED');
  const uncertain = reserve('post_comment', 'comment:plan');
  effects.uncertain(uncertain, 'PROVIDER_ERROR');
  store.updatePiece(runId, 'p1', { blocker: 'effect_uncertain' });
  store.block(runId, 'needs_recovery', 'EFFECT_FAILED', 'GitHub refused: create issue for piece p2');
  clock.now = 4_000;

  commands.act(alice, runId, { requestId: 'action-1', action: 'recheck' });
  expect(effects.find(runId, 'create_issue', 'issue:p2')).toMatchObject({ state: 'reserved', problemCode: null });
  expect(effects.find(runId, 'post_comment', 'comment:plan')).toMatchObject({ state: 'uncertain', problemCode: 'PROVIDER_ERROR' });
  expect(store.pieces(runId)[0]?.blocker).toBeNull();
  expect(store.run(runId)).toMatchObject({ state: 'working', attentionCode: null, attentionNote: null, nextPollAt: 4_000 });
  expect(() => commands.act(alice, runId, { requestId: 'action-2', action: 'recheck' })).toThrow('ACTION_UNAVAILABLE');

  store.updatePiece(runId, 'p2', { blocker: 'effect_uncertain' });
  commands.act(alice, runId, { requestId: 'action-3', action: 'recheck' });
  expect(store.pieces(runId)[1]?.blocker).toBeNull();
  expect(store.run(runId)?.state).toBe('working');
});

it('rechecks a failed conflict stage without exceeding its copied attempt limit', () => {
  const { clock, store, commands } = fixture();
  const runId = working(store);
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, {
    outcome: 'failed', attempts: 3, problemCode: 'CONFLICT_RESOLUTION_TIMEOUT', expectedHeadSha: 'head-1',
  });
  store.transition(runId, ['working'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT', attentionNote: 'Resolution timed out.',
  });

  commands.act(alice, runId, { requestId: 'action-conflict', action: 'recheck' });

  expect(store.run(runId)).toMatchObject({ state: 'resolving_conflicts', attentionCode: null, nextPollAt: clock.now });
  expect(store.conflictStage(runId)).toMatchObject({
    outcome: 'running', attempts: 3, expectedHeadSha: 'head-1', expectedBaseSha: null, problemCode: null,
    manualRecheck: true, deadlineAt: clock.now + runLimits.conflictStageMs,
  });
});

it('preserves the expected base while Recheck follows an outstanding resolver', () => {
  const { store, commands } = fixture();
  const runId = working(store);
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, {
    outcome: 'failed', attempts: 1, problemCode: 'CONFLICT_RESOLUTION_TIMEOUT',
    expectedBaseSha: 'base-1', expectedHeadSha: 'head-1',
  });
  store.addSession({
    runId, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'auto', reasoningEffort: null,
    sessionId: 'resolver-task', headSha: 'head-1', pendingTurnId: 'mention:resolve-conflicts:43:1:base-1:head-1',
  });
  store.transition(runId, ['working'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT', attentionNote: 'Resolution timed out.',
  });

  commands.act(alice, runId, { requestId: 'action-conflict-outstanding', action: 'recheck' });

  expect(store.conflictStage(runId)).toMatchObject({
    outcome: 'running', attempts: 1, expectedBaseSha: 'base-1', expectedHeadSha: 'head-1', manualRecheck: true,
  });
});

it('re-launches only a failed GitHub conflict stage and records one immutable owner attempt', () => {
  const { clock, store, effects, commands } = fixture();
  const runId = store.createRun(newRun(42, {
    workMode: 'github_managed', merger: { model: 'claude-sonnet-4', reasoningEffort: null },
  }));
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, {
    outcome: 'failed', attempts: 3, expectedBaseSha: 'base-1', expectedHeadSha: 'head-1',
    problemCode: 'CONFLICT_CHECKS_FAILED',
  });
  store.transition(runId, ['planning'], 'needs_attention', {
    attentionCode: 'CONFLICT_CHECKS_FAILED', attentionNote: 'Required checks failed.',
  });
  const failedEffect = effects.reserve({
    runId, pieceId: null, kind: 'post_comment', subject: 'mention:resolve-conflicts:43:3:base-1:head-1', generation: 1,
  });
  effects.begin(failedEffect.id);
  effects.fail(failedEffect.id, 'PROVIDER_ERROR');
  const unrelatedEffect = effects.reserve({
    runId, pieceId: null, kind: 'post_comment', subject: 'comment:decision:1', generation: 1,
  });
  effects.begin(unrelatedEffect.id);
  effects.fail(unrelatedEffect.id, 'PROVIDER_ERROR');
  const request = {
    requestId: 'retry-conflicts-1', action: 'retry_conflicts',
    guidance: '  Prefer preserving the asynchronous implementation.  ',
  } as const;

  const accepted = commands.act(alice, runId, request);
  expect(commands.act(alice, runId, request)).toEqual(accepted);
  expect(effects.find(runId, 'post_comment', 'mention:resolve-conflicts:43:3:base-1:head-1')?.state).toBe('reserved');
  expect(effects.find(runId, 'post_comment', 'comment:decision:1')?.state).toBe('failed');
  expect(store.run(runId)).toMatchObject({
    state: 'resolving_conflicts', attentionCode: null, attentionNote: null,
    nextPollAt: clock.now,
  });
  expect(store.conflictStage(runId)).toMatchObject({
    outcome: 'running', attempts: 0, expectedBaseSha: null, expectedHeadSha: 'head-1',
    problemCode: null,
  });
  expect(store.conflictAttempts(runId)).toEqual([{
    runId, attempt: 1, trigger: 'owner', guidance: 'Prefer preserving the asynchronous implementation.',
    mergerModel: 'claude-sonnet-4', observedModel: null, expectedBaseSha: 'base-1', expectedHeadSha: 'head-1',
    state: 'requested', outcome: null, problemCode: null, problemNote: null, createdAt: clock.now, updatedAt: clock.now,
  }]);
  expect(store.activity(runId, 10).map(({ label }) => label))
    .toContain('Conflict resolution retry 1 requested with owner guidance');
  expect(effects.find(runId, 'post_comment', failedEffect.subject)).toMatchObject({ state: 'reserved', problemCode: null });
});

it('numbers later conflict relaunches separately and refuses an active resolver or uncertain request', () => {
  const { store, effects, commands } = fixture();
  const runId = store.createRun(newRun(42, { workMode: 'github_managed' }));
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.startConflictStage(runId, 'head-1');
  const fail = () => {
    store.updateConflictStage(runId, {
      outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED', expectedHeadSha: 'head-1',
    });
    store.transition(runId, ['planning', 'resolving_conflicts'], 'needs_attention', {
      attentionCode: 'CONFLICT_RESOLUTION_FAILED',
    });
  };
  fail();
  commands.act(alice, runId, { requestId: 'retry-1', action: 'retry_conflicts' });
  store.updateConflictStage(runId, {
    outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED', expectedHeadSha: 'head-1',
  });
  store.transition(runId, ['resolving_conflicts'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_FAILED',
  });
  commands.act(alice, runId, { requestId: 'retry-2', action: 'retry_conflicts' });
  expect(store.conflictAttempts(runId).map(({ attempt, trigger, guidance }) => ({ attempt, trigger, guidance }))).toEqual([
    { attempt: 1, trigger: 'owner', guidance: null }, { attempt: 2, trigger: 'owner', guidance: null },
  ]);

  store.updateConflictStage(runId, {
    outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED', expectedHeadSha: 'head-1',
  });
  store.transition(runId, ['resolving_conflicts'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_FAILED',
  });
  const resolver = store.addSession({
    runId, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'gpt-5',
    reasoningEffort: null, sessionId: 'resolver-1', headSha: 'head-1', pendingTurnId: 'mention:resolve-conflicts:43:2:base:head-1',
  });
  expect(() => commands.act(alice, runId, { requestId: 'retry-active', action: 'retry_conflicts' }))
    .toThrow('PIECE_BUSY');
  store.updateSession(resolver.id, { active: false });
  const effect = effects.reserve({
    runId, pieceId: null, kind: 'post_comment', subject: 'mention:resolve-conflicts:43:3:base:head-1', generation: 1,
  });
  effects.begin(effect.id);
  effects.uncertain(effect.id, 'PROVIDER_ERROR');
  expect(() => commands.act(alice, runId, { requestId: 'retry-uncertain', action: 'retry_conflicts' }))
    .toThrow('ACTION_UNAVAILABLE');
  expect(store.conflictAttempts(runId)).toHaveLength(2);
});

it('rejects mutating commands on mirrored runs with RUN_MIRRORED and blocks duplicate starts when a mirrored run is active', async () => {
  const { store, commands } = fixture();
  const mirroredId = 'run-mirrored-cmd';
  store.hydrateMirroredRun({
    run: {
      id: mirroredId,
      requesterId: 'alice',
      connectionId: 'conn',
      repoId: 'repo',
      identityId: 'identity',
      connectionGeneration: 1,
      copilotAccountId: '',
      repoOwner: 'org',
      repoName: 'repo',
      providerRepoId: '7',
      defaultBranch: 'main',
      requesterLogin: 'alice',
      requesterGithubId: '14',
      workItemKey: '42',
      parentIssueNumber: 42,
      title: 'Mirrored run on device B',
      issueUrl: 'https://github.com/org/repo/issues/42',
      workMode: 'github_managed',
      customInstructions: null,
      planner: { model: 'gpt-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
      state: 'awaiting_approval',
      resumeState: null,
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: null,
      planCorrectionUsed: false,
      pull: { number: 84, url: 'https://github.com/org/repo/pull/84', headSha: 'a'.repeat(40), draft: true },
      nextPollAt: 1_000,
      createdAt: 1_000,
      updatedAt: 1_000,
      ownerDeviceId: 'device-b',
      ownerDeviceName: 'MacBook-Pro',
      ownershipEpoch: 1,
      snapshotVersion: 1,
      remoteBlobSha: 'b'.repeat(40),
    },
    revisions: [{
      runId: mirroredId, revision: 1, plan, headSha: 'a'.repeat(40), outsideFiles: 0,
      decision: null, feedback: null, decidedAt: null, createdAt: 1_000,
    }],
    pieces: [],
    sessions: [],
    reviewRounds: [],
    costCheckpoints: [],
    conflictStage: null,
    conflictAttempts: [],
    effects: [],
    activity: [],
  });

  await expect(commands.decide(alice, mirroredId, { requestId: 'm-dec', revision: 1, decision: 'approve' }))
    .rejects.toThrow('RUN_MIRRORED');
  expect(() => commands.act(alice, mirroredId, { requestId: 'm-act', action: 'recheck' }))
    .toThrow('RUN_MIRRORED');
  expect(() => commands.stop(alice, mirroredId))
    .toThrow('RUN_MIRRORED');
  await expect(commands.start(alice, 'conn', startRun({ startRequestId: 'm-start', workItemKey: '42' })))
    .rejects.toThrow('RUN_ALREADY_ACTIVE');
});

it('rejects conflict relaunches without a retryable stage or pull request', () => {
  const { store, commands } = fixture();
  const runId = store.createRun(newRun(42, { workMode: 'github_managed' }));
  store.transition(runId, ['planning'], 'needs_attention', { attentionCode: 'CONFLICT_RESOLUTION_FAILED' });
  expect(() => commands.act(alice, runId, { requestId: 'retry-no-pull', action: 'retry_conflicts' }))
    .toThrow('ACTION_UNAVAILABLE');
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  expect(() => commands.act(alice, runId, { requestId: 'retry-no-stage', action: 'retry_conflicts' }))
    .toThrow('ACTION_UNAVAILABLE');
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, { outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED' });
  store.transition(runId, ['needs_attention'], 'needs_attention', { attentionCode: 'PULL_CLOSED' });
  expect(() => commands.act(alice, runId, { requestId: 'retry-closed', action: 'retry_conflicts' }))
    .toThrow('ACTION_UNAVAILABLE');
});

it('does not offer recheck when migrated pull evidence has no pull number to re-read', () => {
  const { db, store, commands } = fixture();
  const runId = working(store);
  store.transition(runId, ['working'], 'needs_attention', {
    attentionCode: 'PULL_HEAD_INVALID', attentionNote: 'Invalid recorded head.',
  });

  db.prepare("UPDATE runs SET pull_number=NULL,pull_url=NULL,pull_head_sha=NULL WHERE id=?").run(runId);

  expect(() => commands.act(alice, runId, { requestId: 'action-invalid-head', action: 'recheck' }))
    .toThrow('ACTION_UNAVAILABLE');
  expect(store.run(runId)).toMatchObject({ state: 'needs_attention', pull: null });
  expect(store.conflictStage(runId)).toBeUndefined();
});

it('previews takeover with lazy provenance, live-device warning, and neutralized guidance', async () => {
  const { db, clock, store, effects } = fixture();
  clock.now = Date.parse('2026-12-10T12:00:00.000Z');
  const mirroredId = 'run-preview-1';
  const hydrateMirrored = (state: 'working' | 'completed' = 'working') => {
    store.hydrateMirroredRun({
      run: {
        id: mirroredId,
        requesterId: 'alice',
        connectionId: 'conn',
        repoId: 'repo',
        identityId: 'identity',
        connectionGeneration: 1,
        copilotAccountId: '',
        repoOwner: 'org',
        repoName: 'repo',
        providerRepoId: '7',
        defaultBranch: 'main',
        requesterLogin: 'alice',
        requesterGithubId: '14',
        workItemKey: '42',
        parentIssueNumber: 42,
        title: 'Mirrored run',
        issueUrl: 'https://github.com/org/repo/issues/42',
        workMode: 'github_managed',
        customInstructions: 'Check edge cases',
        planner: { model: 'claude-sonnet-5', reasoningEffort: null },
        implementer: { model: 'gpt-5', reasoningEffort: null },
        reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
        merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        state,
        resumeState: null,
        attentionCode: null,
        attentionNote: null,
        pendingFeedback: 'Split piece 2',
        planCorrectionUsed: false,
        pull: null,
        nextPollAt: clock.now,
        createdAt: clock.now - 60_000,
        updatedAt: clock.now,
        ownerDeviceId: 'device-remote',
        ownerDeviceName: 'Work-Laptop',
        ownershipEpoch: 2,
        snapshotVersion: 3,
        remoteBlobSha: 'b'.repeat(40),
      },
      revisions: [],
      pieces: [],
      sessions: [],
      reviewRounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [],
      effects: [],
      activity: [],
    });
  };
  hydrateMirrored();

  let heartbeatIso = '2026-12-10T11:58:00.000Z';
  let provenance: { verified: boolean; reason: 'verified_owner' | 'unsigned_commit' | 'different_author' } = {
    verified: false, reason: 'unsigned_commit',
  };
  let remoteAvailable = true;

  const makeRemoteSnapshot = () => ({
    schemaVersion: 1 as const,
    kind: 'software-factory-run' as const,
    runId: mirroredId,
    provider: 'github' as const,
    repository: { repositoryId: '7', owner: 'org', name: 'repo', defaultBranch: 'main' },
    ownership: {
      deviceId: 'device-remote',
      deviceName: 'Work-Laptop',
      epoch: 2,
      claimedAt: '2026-12-10T11:50:00.000Z',
      lastHeartbeatAt: heartbeatIso,
    },
    snapshotVersion: 3,
    updatedAt: '2026-12-10T09:00:00.000Z',
    createdAt: '2026-12-10T08:00:00.000Z',
    requester: { login: 'alice', githubId: '14' },
    workItem: { key: '42', parentIssueNumber: 42, title: 'Mirrored run', issueUrl: 'https://github.com/org/repo/issues/42' },
    config: {
      workMode: 'github_managed' as const,
      customInstructions: 'Prefer small PRs @someone',
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'gpt-5', reasoningEffort: null },
      reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state: 'working' as const,
      resumeState: null,
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: 'Split piece 2',
      planCorrectionUsed: false,
      pull: null,
    },
    revisions: [],
    pieces: [{
      pieceId: 'p1', ordinal: 1, title: 'Piece one', scope: 'scope', acceptanceChecks: [], dependsOn: [],
      state: 'implementing' as const, blocker: null, issueNumber: null, issueId: null, issueUrl: null,
      prNumber: null, prUrl: null, headSha: null, headRef: null, roundsUsed: 0, openFindings: null,
      checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null, assignedAt: null,
      attempts: 1, retryGuidance: 'Keep API compatible', closedPrs: [], updatedAt: '2026-12-10T11:58:00.000Z',
    }],
    sessions: [],
    reviewRounds: [],
    costCheckpoints: [],
    conflictStage: null,
    conflictAttempts: [{
      attempt: 1, trigger: 'owner' as const, guidance: 'Keep async merge path', mergerModel: 'gpt-5',
      observedModel: null, expectedBaseSha: null, expectedHeadSha: 'a'.repeat(40),
      state: 'completed' as const, outcome: 'failed' as const, problemCode: 'CONFLICT_CHECKS_FAILED',
      problemNote: null, createdAt: '2026-12-10T11:55:00.000Z', updatedAt: '2026-12-10T11:56:00.000Z',
    }],
    effects: [],
    activity: [],
  });

  const capabilities: RunCapabilities = {
    options: () => Promise.reject(new Error('unused')),
    admit: () => Promise.reject(new Error('unused')),
    offered: () => true,
  };
  const provenanceCommitShas: string[] = [];
  const commands = createRunCommands({
    store, effects, capabilities, access: () => 'valid', requestKey,
    instance: { get: () => ({ instanceId: 'device-local', deviceLabel: 'Home-PC', createdAt: 1, updatedAt: 1 }) },
    takeover: {
      readRemoteSnapshot: async () => remoteAvailable ? { snapshot: makeRemoteSnapshot(), blobSha: 'c'.repeat(40), headSha: 'd'.repeat(40) } : null,
      inspectProvenance: async (_req, _run, commitSha) => {
        provenanceCommitShas.push(commitSha);
        return provenance;
      },
      commitSnapshot: async () => ({ commitSha: 'e'.repeat(40), blobSha: 'f'.repeat(40) }),
      validateAccount: () => ({ connectionGeneration: 1 }),
      hydrateRemote: () => {},
      recordCommitted: () => {},
    },
    now: () => clock.now,
  });

  // Review Focus #1: unsigned commit reports provenanceVerified: false, reason: 'UNSIGNED_COMMIT' + liveDeviceWarning: true + exact commit SHA & blob SHA
  const unsignedPreview = await commands.takeoverPreview(alice, mirroredId);
  expect(provenanceCommitShas).toEqual(['d'.repeat(40)]);
  expect(unsignedPreview).toMatchObject({
    runId: mirroredId,
    state: 'working',
    workMode: 'github_managed',
    ownerDeviceName: 'Work-Laptop',
    epoch: 2,
    snapshotBlobSha: 'c'.repeat(40),
    lastSnapshotAt: '2026-12-10T11:58:00.000Z',
    liveDeviceWarning: true,
    provenanceVerified: false,
    provenanceReason: 'UNSIGNED_COMMIT',
    models: { planner: 'claude-sonnet-5', implementer: 'gpt-5', reviewer: 'claude-sonnet-4', merger: 'gpt-5' },
    pendingFeedback: 'Split piece 2',
    pieceRetryGuidance: [{ pieceId: 'p1', title: 'Piece one', guidance: 'Keep API compatible' }],
    conflictGuidance: 'Keep async merge path',
  });
  expect(unsignedPreview.customInstructions).not.toContain('@someone');

  // Verified commit + stale heartbeat (>5 min old): lastSnapshotAt tracks ownership.lastHeartbeatAt, not hours-old updatedAt
  heartbeatIso = '2026-12-10T11:50:00.000Z';
  provenance = { verified: true, reason: 'verified_owner' };
  const verifiedPreview = await commands.takeoverPreview(alice, mirroredId);
  expect(verifiedPreview).toMatchObject({
    lastSnapshotAt: '2026-12-10T11:50:00.000Z',
    liveDeviceWarning: false,
    provenanceVerified: true,
    provenanceReason: null,
  });

  // Unavailable when branch / snapshot unavailable or run is owned locally
  remoteAvailable = false;
  await expect(commands.takeoverPreview(alice, mirroredId)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  remoteAvailable = true;
  const ownedId = store.createRun(newRun(99));
  await expect(commands.takeoverPreview(alice, ownedId)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  expect(db).toBeDefined();
});

async function transferFixture(
  phase: 'pending' | 'requested' | 'uncertain' | 'confirmed' | 'deferred' | 'hold' | 'accepted',
  edit?: (snapshot: RunBranchSnapshot) => void,
) {
  const db = database();
  const f = await pendingPiece(db);
  const { runId, ports, pieceId, fix } = f;
  if (phase === 'accepted') await f.commands.act(alice, runId, f.accept);
  else if (phase !== 'pending' && phase !== 'hold') await f.commands.act(alice, runId, { ...fix, guidance: 'Private direction.' });
  if (phase === 'uncertain' || phase === 'deferred' || phase === 'confirmed') {
    if (phase !== 'confirmed') ports.fault('github.createComment', phase === 'uncertain' ? 'lose' : 'rate_limit');
    await createRunEngine({ store: f.store, effects: f.effects, access: { open: async () => ports }, now: f.deps.now })
      .refreshRun(runId);
  }
  if (phase === 'hold') {
    f.store.setScopeHold(runId, { id: 'old-hold', pass: 'review_piece', pieceId, sessionRowId: f.reviewer.id,
      attempt: 1, startSha: f.code, baseSha: null, observedHeadSha: f.head, pullNumber: f.pull.number,
      branchName: f.pull.headRef, cause: 'PHASE_SCOPE_INVALID', paths: ['extra.ts'] });
    f.store.transition(runId, ['needs_attention'], 'needs_attention', { attentionCode: 'PHASE_SCOPE_INVALID' });
  }
  const { snapshot } = branchSync(db).serializeRunForBranch(runId)!;
  edit?.(snapshot);
  const { store, effects, clock } = fixture();
  const now = () => clock.now;
  const engine = createRunEngine({ store, effects, access: { open: async () => ports, openRepository: async () => ports.github }, now });
  const hydrate = ({ snapshot, blobSha }: RemoteRunSnapshot) => {
    if (snapshot.provider !== 'github') throw new Error('Expected a hosted snapshot');
    return hydrateRunSnapshot({
      snapshot, store, blobSha, localInstanceId: 'destination', requesterId: alice.id,
      connection: { id: 'conn', repoId: 'repo', generation: 1, identityId: 'identity', grantId: 'grant',
        provider: 'github', repositoryId: '7', scope: '5', target: { host: 'github.com', scope: 'org', name: 'repo', project: null } },
    });
  };
  const origin = { snapshot, blobSha: 'a'.repeat(40), headSha: 'b'.repeat(40) };
  let remote: RemoteRunSnapshot = origin;
  expect(hydrate(origin)).toBe('inserted');
  const commands = createRunCommands({
    ...f.deps, store, effects, now, withCurrentRun: engine.withCurrentRun,
    instance: { get: () => ({ instanceId: 'destination', deviceLabel: 'Other', createdAt: 1, updatedAt: 1 }) },
    takeover: {
      async readRemoteSnapshot() { return remote; },
      openRepository: async () => ports.github,
      validateAccount() {
        if (f.access.grant !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
        return { connectionGeneration: 1 };
      },
      async inspectProvenance() { return { verified: true, reason: 'verified_owner' }; },
      async commitSnapshot(_, _run, { snapshot, bytes }) {
        if (snapshot.provider !== 'github') throw new Error('Expected hosted metadata');
        const blobSha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        remote = { snapshot, blobSha, headSha: 'c'.repeat(40) };
        return { blobSha, commitSha: remote.headSha };
      },
      hydrateRemote: (_, _run, value) => { hydrate(value); }, recordCommitted: () => {},
    },
  });
  const claim = () => commands.takeover(alice, runId, {
    intent: 'resume', requestId: 'takeover', expectedEpoch: 1, expectedBlobSha: origin.blobSha, copilotAccountId: 'copilot',
  });
  const tick = async () => { clock.now += 120_000; await engine.refreshRun(runId); };
  ports.calls.length = 0;
  return { f, store, effects, commands, claim, tick, hydrate, origin, remote: () => remote.snapshot };
}

it('transfers while an owner fix is claimed and settles the exact mention without a duplicate offer', async () => {
  const { f, store, effects, commands, claim, tick, remote } = await transferFixture('uncertain');
  const { runId, pieceId, fix, ports } = f;
  const claimed = f.store.reviewControl(runId, pieceId)!.decision!;
  expect(claimed.disposition).toBe('claimed');
  await claim();
  expect(store.run(runId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2 });
  expect(remote().pieces[0]?.reviewControl?.decision?.claimedSessionId).toBe(claimed.claimedSessionId);
  expect(store.reviewControl(runId, pieceId)?.decision).toEqual({ ...claimed, guidance: null });
  ports.fault('github.findCommentByMarker', 'refuse', 'PROVIDER_ERROR');
  await tick();
  expect(effects.unsettled(runId)[0]?.state).toBe('uncertain');
  expect(store.reviewControl(runId, pieceId)?.decision?.disposition).toBe('claimed');
  await expect(commands.act(alice, runId, fix)).rejects.toThrow('ACTION_UNAVAILABLE');
  await tick();
  expect(effects.find(runId, 'post_comment', `mention:fix:${pieceId}:1:owner:${fix.decisionId}`)?.state).toBe('confirmed');
  expect(store.pieces(runId)[0]).toMatchObject({ state: 'revising', roundsUsed: 2 });
  expect(store.activeSession(runId, 'implementer', pieceId)?.id).toBe(claimed.claimedSessionId);
  const duplicateOffers = ports.calls.filter((c) => c === 'github.createComment').length;
  expect(duplicateOffers).toBe(0);
  expect(store.reviewControl(runId, pieceId)?.ownerCycles).toBe(1);
});

it.each(['confirmed', 'uncertain'] as const)('follows the %s owner mention even when its transferred session lacks a turn marker', async (phase) => {
  const { f, store, effects, claim, tick, commands } = await transferFixture(phase, (s) => {
    s.sessions.find((row) => row.active && row.role === 'implementer')!.pendingTurnId = null;
  });
  const { runId, pieceId, fix, ports } = f;
  const subject = `mention:fix:p1:1:owner:${fix.decisionId}`;
  const task = ports.copilot.newTask(f.pull.number, 'in_progress');
  await claim();
  await tick();
  await tick();
  expect(effects.find(runId, 'post_comment', subject)?.state).toBe('confirmed');
  expect(store.reviewControl(runId, pieceId)?.decision).toMatchObject({ disposition: 'claimed', id: fix.decisionId });
  expect(store.activeSession(runId, 'implementer', pieceId)).toMatchObject({
    sessionId: task, pendingTurnId: subject, providerState: 'in_progress',
  });
  expect(store.pieces(runId)[0]?.state).toBe('revising');
  await expect(commands.act(alice, runId, { ...fix, requestId: 'another' })).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(ports.calls).not.toContain('github.createComment');
});

it.each(['pending', 'requested', 'deferred'] as const)('revalidates a transferred %s decision instead of replaying consent', async (phase) => {
  const { f, store, commands, claim, tick } = await transferFixture(phase);
  const { runId, pieceId, ports, fix } = f;
  await claim();
  await expect(commands.act(alice, runId, fix)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(store.reviewControl(runId, pieceId)?.decision?.ownershipEpoch).toBe(1);
  await tick();
  const next = store.reviewControl(runId, pieceId)!;
  expect(next).toMatchObject({ automaticClosed: true, ownerCycles: phase === 'pending' ? 0 : 1,
    decision: { disposition: 'pending', guidance: null, ownershipEpoch: 2 } });
  expect(next.decision?.id).not.toBe(fix.decisionId);
  expect(ports.calls).toContain('github.pull');
  expect(ports.calls).not.toContain('github.createComment');
  expect(store.activeSession(runId, 'implementer', pieceId)).toBeUndefined();
  expect(store.run(runId)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
  await expect(commands.act(alice, runId, { ...fix, requestId: 'another' })).rejects.toThrow('ACTION_UNAVAILABLE');
  if (phase !== 'pending') {
    await expect(commands.act(alice, runId, { ...fix, decisionId: next.decision!.id })).rejects.toThrow('REQUEST_ID_REUSED');
  }
  await commands.act(alice, runId, { ...fix, requestId: 'fresh', decisionId: next.decision!.id });
  await tick();
  expect(ports.calls.filter((c) => c === 'github.createComment')).toHaveLength(1);
});

it('rotates the hold identity, not the original scope endpoints or cause, on takeover', async () => {
  const { f, store, commands, claim, tick, remote } = await transferFixture('hold');
  const { runId, ports } = f;
  await claim();
  const hold = store.scopeHold(runId);
  expect(hold).not.toBeNull();
  expect(hold?.id).not.toBe('old-hold');
  expect(hold).toEqual({ ...f.store.scopeHold(runId), id: hold!.id });
  expect(remote().phaseHold).toEqual(hold);
  await expect(commands.act(alice, runId, { action: 'recheck_scope', requestId: 'old', holdId: 'old-hold' }))
    .rejects.toThrow('ACTION_UNAVAILABLE');
  await tick();
  expect(store.run(runId)?.attentionCode).toBe('PHASE_SCOPE_INVALID');
  expect(ports.calls).not.toContain('github.createComment');
});

it.each(['older', 'replaced'] as const)('never claims a superseded snapshot over a more recent mirror of the same epoch (%s)', async (why) => {
  const { f, store, origin, hydrate, claim, remote } = await transferFixture('requested');
  const newer = structuredClone(origin);
  if (why === 'older') newer.snapshot.snapshotVersion++;
  newer.blobSha = 'f'.repeat(40);
  if (why === 'older') expect(hydrate(newer)).toBe('updated');
  else {
    origin.snapshot.status.attentionNote = 'Edited without advancing the version';
    origin.blobSha = newer.blobSha;
  }
  const expected = store.run(f.runId)?.remoteBlobSha;
  await expect(claim()).rejects.toThrow('RUN_STATE_CHANGED');
  expect(store.run(f.runId)).toMatchObject({ syncMode: 'mirrored', remoteBlobSha: expected });
  expect(store.getTakeoverIntent(f.runId)).toBeUndefined();
  expect(remote().ownership.epoch).toBe(1);
});

it('refuses a replacement legacy snapshot with lost progress before writing the takeover', async () => {
  const { f, store, origin, claim, remote } = await transferFixture('pending', (s) => {
    delete s.pieces[0]!.reviewControl;
    s.status.attentionCode = null;
    s.status.state = 'working';
    s.status.resumeState = null;
  });
  origin.blobSha = 'c'.repeat(40);
  origin.snapshot.snapshotVersion++;
  origin.snapshot.pieces[0]!.roundsUsed = 0;
  await expect(claim()).rejects.toThrow('RUN_STATE_CHANGED');
  expect(remote().ownership.epoch).toBe(1);
  expect(store.getTakeoverIntent(f.runId)).toBeUndefined();
  expect(store.pieces(f.runId)[0]?.roundsUsed).toBe(2);
});

it.each(['matching', 'substitution', 'access lost', 'reauthorization', 'new mirror'] as const)(
  'checks a first-seen acceptance against the original published verdict before takeover (%s)', async (change) => {
    const { f, store, claim, remote, hydrate, origin } = await transferFixture('accepted', (s) => {
      if (change === 'substitution') s.reviewRounds[0]!.verdict!.findings[0]!.summary = 'Different finding.';
      s.status.pull!.headSha = 'd'.repeat(40);
    });
    const read = f.ports.github.fileAt;
    const reads = vi.spyOn(f.ports.github, 'fileAt').mockImplementation(async (path, sha) => {
      if (change === 'access lost') f.access.grant = 'unverified';
      if (change === 'reauthorization') throw new RunAccessLost('REAUTH_REQUIRED');
      if (change === 'new mirror') {
        const newer = structuredClone(origin);
        newer.snapshot.snapshotVersion++;
        newer.blobSha = 'e'.repeat(40);
        expect(hydrate(newer)).toBe('updated');
      }
      return read(path, sha);
    });
    if (change === 'matching') {
      await claim();
      expect(store.run(f.runId)?.syncMode).toBe('owned');
      expect(store.reviewControl(f.runId, f.pieceId)?.decision?.disposition).toBe('accepted');
    } else {
      const reason = { substitution: 'TAKEOVER_UNAVAILABLE', 'access lost': 'ACCESS_UNVERIFIED',
        reauthorization: 'GRANT_REAUTH_REQUIRED', 'new mirror': 'RUN_STATE_CHANGED' };
      await expect(claim()).rejects.toThrow(reason[change]);
      expect(remote().ownership.epoch).toBe(1);
      expect(store.run(f.runId)?.syncMode).toBe('mirrored');
    }
    expect(reads).toHaveBeenCalledWith('docs/plans/issue-42/reviews/piece-p1-round-1.md', f.head);
    expect(f.ports.calls).not.toContain('github.createComment');
  },
);

it('withdraws an unspent transferred choice on a new head without claiming the owner fixed it', async () => {
  const { f, store, claim, tick } = await transferFixture('pending');
  await claim();
  const next = f.ports.copilot.commit(f.pull.number, { 'src/p1.ts': 'corrected' });
  await tick();
  expect(store.reviewControl(f.runId, f.pieceId)).toMatchObject({ ownerCycles: 0, decision: null, automaticClosed: true });
  expect(store.rounds(f.runId, f.pieceId)[0]?.state).toBe('discarded');
  expect(store.run(f.runId)?.pull?.headSha).toBe(next);
  expect(f.ports.calls).not.toContain('github.createComment');
});

it('restores a scope hold instead of retaining a stale pending action after an out-of-scope push', async () => {
  const { f, store, claim, tick } = await transferFixture('pending');
  await claim();
  const offending = f.ports.copilot.commit(f.pull.number, { [f.paths.plan]: 'out of scope' });
  await tick();
  expect(store.scopeHold(f.runId)).toMatchObject({ startSha: f.head, observedHeadSha: offending, pass: 'fix_piece' });
  expect(store.reviewControl(f.runId, f.pieceId)).toMatchObject({ automaticClosed: true, decision: null });
  expect(f.ports.calls).not.toContain('github.createComment');
});

it('executes takeover with CAS commit, idempotent replay, stale epoch check, clearGuidance, factory_managed transfer, and collision stop', async () => {
  const { clock, store, effects } = fixture();
  clock.now = Date.parse('2026-12-10T12:00:00.000Z');
  const mirroredId = 'run-takeover-1';

  const makeSnapshot = (overrides: {
    runId?: string;
    epoch?: number;
    version?: number;
    state?: 'working' | 'completed';
    workMode?: 'github_managed' | 'factory_managed';
  } = {}) => ({
    schemaVersion: 1 as const,
    kind: 'software-factory-run' as const,
    runId: overrides.runId ?? mirroredId,
    provider: 'github' as const,
    repository: { repositoryId: '7', owner: 'org', name: 'repo', defaultBranch: 'main' },
    ownership: {
      deviceId: 'device-remote',
      deviceName: 'Work-Laptop',
      epoch: overrides.epoch ?? 1,
      claimedAt: '2026-12-10T11:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T11:59:00.000Z',
    },
    snapshotVersion: overrides.version ?? 2,
    updatedAt: '2026-12-10T11:59:00.000Z',
    createdAt: '2026-12-10T11:00:00.000Z',
    requester: { login: 'alice', githubId: '14' },
    workItem: { key: '42', parentIssueNumber: 42, title: 'Mirrored run', issueUrl: 'https://github.com/org/repo/issues/42' },
    config: {
      workMode: overrides.workMode ?? 'factory_managed',
      customInstructions: 'Untrusted instruction',
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'gpt-5', reasoningEffort: null },
      reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state: overrides.state ?? 'working',
      resumeState: null,
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: 'Untrusted feedback',
      planCorrectionUsed: false,
      pull: null,
    },
    revisions: [],
    pieces: [{
      pieceId: 'p1', ordinal: 1, title: 'Piece one', scope: 'scope', acceptanceChecks: [], dependsOn: [],
      state: 'implementing' as const, blocker: null, issueNumber: null, issueId: null, issueUrl: null,
      prNumber: null, prUrl: null, headSha: null, headRef: null, roundsUsed: 0, openFindings: null,
      checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null, assignedAt: null,
      attempts: 1, retryGuidance: 'Untrusted piece guidance', closedPrs: [], updatedAt: '2026-12-10T11:58:00.000Z',
    }],
    sessions: [{
      id: 'sess-fm-1', pieceId: 'p1', role: 'implementer' as const, workMode: 'factory_managed' as const,
      model: 'gpt-5', reasoningEffort: null, sessionId: 'local-sdk-1', sessionUrl: null, headSha: null,
      pendingTurnId: null, providerState: 'in_progress' as const, observedAt: '2026-12-10T11:58:00.000Z',
      active: true, usageSource: null, usage: null, createdAt: '2026-12-10T11:50:00.000Z', updatedAt: '2026-12-10T11:58:00.000Z',
    }],
    reviewRounds: [],
    costCheckpoints: [],
    conflictStage: null,
    conflictAttempts: [{
      attempt: 1, trigger: 'owner' as const, guidance: 'Untrusted conflict guidance', mergerModel: 'gpt-5',
      observedModel: null, expectedBaseSha: null, expectedHeadSha: 'a'.repeat(40),
      state: 'completed' as const, outcome: 'failed' as const, problemCode: 'CONFLICT_CHECKS_FAILED',
      problemNote: null, createdAt: '2026-12-10T11:55:00.000Z', updatedAt: '2026-12-10T11:56:00.000Z',
    }],
    effects: [{
      id: 'eff-1', pieceId: 'p1', kind: 'post_comment' as const, subject: 'comment:1',
      state: 'in_flight' as const, providerRef: null, problemCode: null, attempts: 1,
      reservedAt: '2026-12-10T11:57:00.000Z', updatedAt: '2026-12-10T11:58:00.000Z',
    }],
    activity: [],
  });

  const hydrateMirroredRun = (id: string, workMode: 'github_managed' | 'factory_managed', epoch = 1) => {
    store.hydrateMirroredRun({
      run: {
        id,
        requesterId: 'alice',
        connectionId: 'conn',
        repoId: 'repo',
        identityId: 'identity',
        connectionGeneration: 1,
        copilotAccountId: '',
        repoOwner: 'org',
        repoName: 'repo',
        providerRepoId: '7',
        defaultBranch: 'main',
        requesterLogin: 'alice',
        requesterGithubId: '14',
        workItemKey: '42',
        parentIssueNumber: 42,
        title: 'Mirrored run',
        issueUrl: 'https://github.com/org/repo/issues/42',
        workMode,
        customInstructions: 'Untrusted instruction',
        planner: { model: 'claude-sonnet-5', reasoningEffort: null },
        implementer: { model: 'gpt-5', reasoningEffort: null },
        reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
        merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        state: 'working',
        resumeState: null,
        attentionCode: null,
        attentionNote: null,
        pendingFeedback: 'Untrusted feedback',
        planCorrectionUsed: false,
        pull: null,
        nextPollAt: clock.now,
        createdAt: clock.now - 60_000,
        updatedAt: clock.now,
        ownerDeviceId: 'device-remote',
        ownerDeviceName: 'Work-Laptop',
        ownershipEpoch: epoch,
        snapshotVersion: 2,
        remoteBlobSha: 'c'.repeat(40),
      },
      revisions: [],
      pieces: [{
        runId: id, pieceId: 'p1', ordinal: 1, title: 'Piece one', scope: 'scope', acceptanceChecks: [], dependsOn: [],
        state: 'implementing', blocker: null, issueNumber: null, issueId: null, issueUrl: null,
        prNumber: null, prUrl: null, headSha: null, headRef: null, roundsUsed: 0, openFindings: null,
        checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null, assignedAt: null,
        attempts: 1, retryGuidance: 'Untrusted piece guidance', closedPrs: [], updatedAt: clock.now,
      }],
      sessions: [{
        id: `${id}-sess`, runId: id, pieceId: 'p1', role: 'implementer', workMode,
        model: 'gpt-5', reasoningEffort: null, sessionId: `local-sdk-${id}`, sessionUrl: null, headSha: null,
        pendingTurnId: null, providerState: 'in_progress', observedAt: clock.now, readMarker: null, turnEndedAt: null, active: true,
        usageSource: null, usage: null, createdAt: clock.now, updatedAt: clock.now,
      }],
      reviewRounds: [],
      costCheckpoints: [],
      conflictStage: null,
      conflictAttempts: [{
        runId: id, attempt: 1, trigger: 'owner', guidance: 'Untrusted conflict guidance', mergerModel: 'gpt-5',
        observedModel: null, expectedBaseSha: null, expectedHeadSha: 'a'.repeat(40),
        state: 'completed', outcome: 'failed', problemCode: 'CONFLICT_CHECKS_FAILED',
        problemNote: null, createdAt: clock.now, updatedAt: clock.now,
      }],
      effects: [{
        id: `${id}-eff`, runId: id, pieceId: 'p1', kind: 'post_comment', subject: 'comment:1',
        state: 'in_flight', providerRef: null, problemCode: null, connectionGeneration: 1, attempts: 1,
        reservedAt: clock.now, updatedAt: clock.now,
      }],
      activity: [],
    });
  };

  hydrateMirroredRun(mirroredId, 'factory_managed', 1);

  const snapshots = new Map<string, ReturnType<typeof makeSnapshot>>([
    [mirroredId, makeSnapshot({ runId: mirroredId, epoch: 1, workMode: 'factory_managed' })],
  ]);
  const commits: Array<{ runId: string; expectedHeadSha: string; snapshot: ReturnType<typeof makeSnapshot> }> = [];
  const hydratedCalls: string[] = [];
  const committedRecords: Array<{ runId: string; stateChanged: boolean }> = [];

  const capabilities: RunCapabilities = {
    options: () => Promise.reject(new Error('unused')),
    admit: () => Promise.reject(new Error('unused')),
    offered: () => true,
  };
  const commands = createRunCommands({
    store, effects, capabilities, access: () => 'valid', requestKey,
    instance: { get: () => ({ instanceId: 'device-local', deviceLabel: 'Home-PC', createdAt: 1, updatedAt: 1 }) },
    takeover: {
      readRemoteSnapshot: async (_req, run) => {
        const snap = snapshots.get(run.id);
        return snap ? { snapshot: snap, blobSha: 'c'.repeat(40), headSha: 'd'.repeat(40) } : null;
      },
      inspectProvenance: async () => ({ verified: true, reason: 'verified_owner' }),
      commitSnapshot: async (_req, run, input) => {
        commits.push({
          runId: run.id,
          expectedHeadSha: input.expectedHeadSha,
          snapshot: input.snapshot as ReturnType<typeof makeSnapshot>,
        });
        return { commitSha: 'e'.repeat(40), blobSha: 'f'.repeat(40) };
      },
      validateAccount: () => ({ connectionGeneration: 2 }),
      hydrateRemote: (_req, run) => { hydratedCalls.push(run.id); },
      recordCommitted: (run, info) => { committedRecords.push({ runId: run.id, stateChanged: info.stateChanged }); },
    },
    now: () => clock.now,
  });

  // Missing expectedBlobSha on intent: 'resume' -> INVALID_REQUEST
  await expect(commands.takeover(alice, mirroredId, {
    requestId: 'req-missing-sha', expectedEpoch: 1, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('INVALID_REQUEST');
  expect(commits).toHaveLength(0);

  // Same-epoch content change (mismatched expectedBlobSha) -> hydrates remote and throws RUN_STATE_CHANGED without committing
  await expect(commands.takeover(alice, mirroredId, {
    requestId: 'req-wrong-sha', expectedEpoch: 1, expectedBlobSha: '9'.repeat(40), copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('RUN_STATE_CHANGED');
  expect(hydratedCalls).toEqual([mirroredId]);
  expect(commits).toHaveLength(0);

  // Stale expectedEpoch -> hydrates remote and throws RUN_STATE_CHANGED without committing
  hydratedCalls.length = 0;
  await expect(commands.takeover(alice, mirroredId, {
    requestId: 'req-stale', expectedEpoch: 99, expectedBlobSha: 'c'.repeat(40), copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('RUN_STATE_CHANGED');
  expect(hydratedCalls).toEqual([mirroredId]);
  expect(commits).toHaveLength(0);

  // Successful factory_managed resume with clearGuidance: true
  const resumeInput = {
    requestId: 'req-resume-1', expectedEpoch: 1, expectedBlobSha: 'c'.repeat(40), copilotAccountId: 'copilot', intent: 'resume' as const, clearGuidance: true,
  };
  await commands.takeover(alice, mirroredId, resumeInput);
  expect(commits).toHaveLength(1);
  expect(commits[0]!.expectedHeadSha).toBe('d'.repeat(40));
  expect(commits[0]!.snapshot).toMatchObject({
    ownership: { deviceId: 'device-local', deviceName: 'Home-PC', epoch: 2 },
    snapshotVersion: 3,
    config: { customInstructions: null },
    status: { state: 'needs_attention', attentionCode: 'LOCAL_SESSION_TRANSFERRED', pendingFeedback: null },
  });
  expect(commits[0]!.snapshot.pieces[0]?.retryGuidance).toBeNull();
  expect(commits[0]!.snapshot.pieces[0]?.blocker).toBe('implementer_failed');
  expect(commits[0]!.snapshot.conflictAttempts[0]?.guidance).toBeNull();
  expect(commits[0]!.snapshot.sessions[0]?.active).toBe(false);
  expect(commits[0]!.snapshot.effects[0]?.state).toBe('uncertain');

  expect(store.run(mirroredId)).toMatchObject({
    syncMode: 'owned',
    ownerDeviceId: 'device-local',
    ownerDeviceName: 'Home-PC',
    ownershipEpoch: 2,
    snapshotVersion: 3,
    copilotAccountId: 'copilot',
    connectionGeneration: 2,
    remoteBlobSha: 'f'.repeat(40),
    state: 'needs_attention',
    attentionCode: 'LOCAL_SESSION_TRANSFERRED',
    customInstructions: null,
    pendingFeedback: null,
  });
  expect(store.pieces(mirroredId)[0]?.retryGuidance).toBeNull();
  expect(store.pieces(mirroredId)[0]?.blocker).toBe('implementer_failed');
  expect(store.conflictAttempts(mirroredId)[0]?.guidance).toBeNull();
  expect(store.sessions(mirroredId)[0]?.active).toBe(false);
  expect(effects.all(mirroredId)[0]?.state).toBe('uncertain');
  expect(committedRecords).toEqual([{ runId: mirroredId, stateChanged: true }]);

  // Idempotent replay does NOT commit again
  await commands.takeover(alice, mirroredId, resumeInput);
  expect(commits).toHaveLength(1);
  await expect(commands.takeover(alice, mirroredId, { ...resumeInput, clearGuidance: false }))
    .rejects.toThrow('REQUEST_ID_REUSED');

  // Review Focus #5: With active owned run R2 (mirroredId now owned!) and colliding active mirrored run R1 on issue 42:
  // - intent: 'resume' on R1 fails with RUN_ALREADY_ACTIVE BEFORE committing
  // - intent: 'stop' on R1 succeeds without violating one_active_run_per_issue, leaving R2 active and setting R1 to stopping at epoch + 1
  const collidingRemoteId = 'run-collision-r1';
  hydrateMirroredRun(collidingRemoteId, 'github_managed', 1);
  snapshots.set(collidingRemoteId, makeSnapshot({ runId: collidingRemoteId, epoch: 1, workMode: 'github_managed' }));

  await expect(commands.takeover(alice, collidingRemoteId, {
    requestId: 'req-collide-resume', expectedEpoch: 1, expectedBlobSha: 'c'.repeat(40), copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('RUN_ALREADY_ACTIVE');
  expect(commits).toHaveLength(1);

  await commands.takeover(alice, collidingRemoteId, {
    requestId: 'req-collide-stop', expectedEpoch: 1, copilotAccountId: 'copilot', intent: 'stop',
  });
  expect(commits).toHaveLength(2);
  expect(commits[1]!.snapshot).toMatchObject({
    runId: collidingRemoteId,
    ownership: { deviceId: 'device-local', deviceName: 'Home-PC', epoch: 2 },
    status: { state: 'stopping' },
  });
  expect(store.run(collidingRemoteId)).toMatchObject({
    syncMode: 'owned', state: 'stopping', ownershipEpoch: 2,
  });
  // R2 remains active and owned!
  expect(store.run(mirroredId)).toMatchObject({
    syncMode: 'owned', state: 'needs_attention',
  });

  // Final Review Fix #5: intent: 'stop' on a factory_managed mirrored run deactivates active local-SDK sessions
  // in both the committed snapshot and local SQLite while transitioning to 'stopping' (NOT LOCAL_SESSION_TRANSFERRED).
  const fmStopId = 'run-fm-remote-stop';
  hydrateMirroredRun(fmStopId, 'factory_managed', 1);
  snapshots.set(fmStopId, makeSnapshot({ runId: fmStopId, epoch: 1, workMode: 'factory_managed' }));
  await commands.takeover(alice, fmStopId, {
    requestId: 'req-fm-stop', expectedEpoch: 1, copilotAccountId: 'copilot', intent: 'stop',
  });
  expect(commits).toHaveLength(3);
  expect(commits[2]!.snapshot).toMatchObject({
    runId: fmStopId,
    ownership: { deviceId: 'device-local', deviceName: 'Home-PC', epoch: 2 },
    status: { state: 'stopping', resumeState: null, attentionCode: null },
  });
  expect(commits[2]!.snapshot.sessions.every((s) => !s.active)).toBe(true);
  expect(store.run(fmStopId)).toMatchObject({
    syncMode: 'owned', state: 'stopping', resumeState: null, attentionCode: null, ownershipEpoch: 2,
  });
  expect(store.sessions(fmStopId).every((s) => !s.active)).toBe(true);
});

it('rechecks from validated stage evidence when the stored pull head is malformed', () => {
  const { db, store, commands } = fixture();
  const runId = working(store);
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, { outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED', expectedHeadSha: 'head-2' });
  store.transition(runId, ['working'], 'needs_attention', { attentionCode: 'CONFLICT_RESOLUTION_FAILED' });
  db.prepare('UPDATE runs SET pull_head_sha=? WHERE id=?').run('', runId);
  commands.act(alice, runId, { requestId: 'action-recheck-valid-head', action: 'recheck' });
  expect(store.conflictStage(runId)).toMatchObject({ outcome: 'running', expectedHeadSha: 'head-2' });
});

it('rechecks a later conflict failure from validated stage head evidence, not malformed run evidence', () => {
  const { db, store, commands } = fixture();
  const runId = working(store);
  const validHead = 'validated-head';
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: validHead });
  store.transition(runId, ['working'], 'needs_attention', {
    attentionCode: 'PULL_HEAD_INVALID', attentionNote: 'Invalid recorded head.',
  });
  db.prepare('UPDATE runs SET pull_head_sha=? WHERE id=?').run('x'.repeat(201), runId);

  commands.act(alice, runId, { requestId: 'action-invalid-head-1', action: 'recheck' });
  store.startConflictStage(runId, validHead);
  store.updateConflictStage(runId, {
    outcome: 'failed', attempts: 1, problemCode: 'CONFLICT_RESOLUTION_FAILED', expectedHeadSha: validHead,
  });
  store.transition(runId, ['resolving_conflicts'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_FAILED', attentionNote: 'Resolver failed.',
  });

  expect(() => commands.act(alice, runId, { requestId: 'action-invalid-head-2', action: 'recheck' })).not.toThrow();
  expect(store.conflictStage(runId)).toMatchObject({
    outcome: 'running', attempts: 1, expectedHeadSha: validHead, manualRecheck: true,
  });
});

it('hands a run parked on its pieces back to the engine after a retry or a recheck', () => {
  const { clock, store, commands } = fixture();
  const runId = working(store);
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  store.block(runId, 'needs_attention', 'PIECES_BLOCKED');
  store.schedule(runId, 60_000);
  clock.now = 6_000;
  expect(store.nextDue(6_000)).toBeUndefined();
  commands.act(alice, runId, { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' });
  expect(store.run(runId)).toMatchObject({ state: 'working', resumeState: null, attentionCode: null, nextPollAt: 6_000 });
  expect(store.nextDue(6_000)?.id).toBe(runId);

  store.updatePiece(runId, 'p1', { state: 'in_review', blocker: 'reviewer_failed', prNumber: 61, headSha: 'abc123' });
  store.block(runId, 'needs_attention', 'PIECES_BLOCKED');
  commands.act(alice, runId, { requestId: 'action-2', action: 'retry_review', pieceId: 'p1' });
  expect(store.run(runId)?.state).toBe('working');

  store.updatePiece(runId, 'p1', { blocker: 'effect_uncertain' });
  store.block(runId, 'needs_attention', 'PIECES_BLOCKED');
  commands.act(alice, runId, { requestId: 'action-3', action: 'recheck' });
  expect(store.run(runId)?.state).toBe('working');

  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  store.block(runId, 'needs_recovery', 'EFFECT_UNCERTAIN', "Couldn't confirm: create issue for piece p2");
  commands.act(alice, runId, { requestId: 'action-4', action: 'retry_piece', pieceId: 'p1' });
  expect(store.run(runId)).toMatchObject({ state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN' });
});

it('refuses an action that is not available with ACTION_UNAVAILABLE', () => {
  const { store, commands } = fixture();
  const runId = working(store);
  for (const input of [
    { requestId: 'action-1', action: 'retry_piece', pieceId: 'p1' },
    { requestId: 'action-2', action: 'retry_review', pieceId: 'p1' },
    { requestId: 'action-3', action: 'retry_piece', pieceId: 'p9' },
    { requestId: 'action-4', action: 'retry_planning' },
  ]) {
    expect(() => commands.act(alice, runId, input)).toThrow('ACTION_UNAVAILABLE');
  }
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  store.addSession(session(runId, 'p1', 'implementer'));
  store.transition(runId, ['working'], 'stopping');
  expect(() => commands.act(alice, runId, { requestId: 'action-5', action: 'retry_piece', pieceId: 'p1' })).toThrow('ACTION_UNAVAILABLE');
});

it('stops a run with a new operation each time, each one readable as a stop', () => {
  const { clock, store, commands } = fixture();
  const { runId } = awaiting(store);
  clock.now = 5_000;
  const first = commands.stop(alice, runId);
  expect(first).toEqual({ operationId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  expect(store.run(runId)).toMatchObject({ state: 'stopping', nextPollAt: 5_000 });
  const second = commands.stop(alice, runId);
  expect(second.operationId).not.toBe(first.operationId);
  for (const { operationId } of [first, second]) {
    expect(store.operation(operationId)).toEqual({ requesterId: 'alice', kind: 'stop', runId });
  }
  store.transition(runId, ['stopping'], 'stopped');
  expect(() => commands.stop(alice, runId)).toThrow('ACTION_UNAVAILABLE');
});

it("hides another requester's run and requires verified access for approval", async () => {
  const { store, grants, commands } = fixture();
  const theirs = store.createRun(newRun(43, bob));
  const mine = awaiting(store).runId;
  const decision = { requestId: 'decision-1', revision: 1, decision: 'approve' } as const;
  for (const runId of [theirs, 'missing']) {
    await expect(commands.decide(alice, runId, decision)).rejects.toThrow('NOT_FOUND');
    expect(() => commands.act(alice, runId, { requestId: 'action-1', action: 'recheck' })).toThrow('NOT_FOUND');
    expect(() => commands.stop(alice, runId)).toThrow('NOT_FOUND');
  }
  grants.set('conn', 'denied');
  await expect(commands.decide(alice, mine, decision)).rejects.toThrow('NOT_FOUND');
  expect(() => commands.stop(alice, mine)).toThrow('NOT_FOUND');
  grants.set('conn', 'unverified');
  await expect(commands.decide(alice, mine, decision)).rejects.toThrow('ACCESS_UNVERIFIED');
  expect(store.run(mine)?.state).toBe('awaiting_approval');
  expect(store.run(theirs)?.state).toBe('planning');
});

it('records retry guidance when provided and skips a piece while abandoning its unsettled effects and unblocking dependents', () => {
  const { store, effects, commands } = fixture();
  const threePiecePlan: Plan = {
    summary: 'Three pieces.',
    pieces: [
      { id: 'p1', title: 'First', scope: 's1', acceptanceChecks: [], dependsOn: [] },
      { id: 'p2', title: 'Second', scope: 's2', acceptanceChecks: [], dependsOn: ['p1'] },
      { id: 'p3', title: 'Third', scope: 's3', acceptanceChecks: [], dependsOn: [] },
    ],
  };
  const runId = store.createRun(newRun(42));
  store.createPieces(runId, threePiecePlan);
  store.transition(runId, ['planning'], 'working');

  // Retry with trimmed guidance records retryGuidance and an activity note.
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  commands.act(alice, runId, {
    requestId: 'retry-guidance-1', action: 'retry_piece', pieceId: 'p1', guidance: '  Handle empty arrays  ',
  });
  expect(store.pieces(runId).find((p) => p.pieceId === 'p1')?.retryGuidance).toBe('Handle empty arrays');
  expect(store.activity(runId, 10).some((row) => row.label === 'Retry requested with additional context')).toBe(true);

  // Skip p1: abandons p1's non-failed unsettled effects, leaves failed effects and other pieces' effects alone,
  // clears prerequisite_closed only on dependents of p1, and resumes a parked run.
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  store.updatePiece(runId, 'p2', { state: 'blocked', blocker: 'prerequisite_closed' });
  store.updatePiece(runId, 'p3', { state: 'blocked', blocker: 'prerequisite_closed' });
  const p1Uncertain = effects.reserve({ runId, pieceId: 'p1', kind: 'assign_copilot', subject: 'assign:p1:1', generation: 1 });
  effects.begin(p1Uncertain.id);
  effects.uncertain(p1Uncertain.id, 'PROVIDER_ERROR');
  const p1Failed = effects.reserve({ runId, pieceId: 'p1', kind: 'post_comment', subject: 'comment:p1:1', generation: 1 });
  effects.begin(p1Failed.id);
  effects.fail(p1Failed.id, 'INVALID_REQUEST');
  const p2Uncertain = effects.reserve({ runId, pieceId: 'p2', kind: 'assign_copilot', subject: 'assign:p2:1', generation: 1 });
  effects.begin(p2Uncertain.id);
  effects.uncertain(p2Uncertain.id, 'PROVIDER_ERROR');
  store.block(runId, 'needs_attention', 'PIECES_BLOCKED');

  commands.act(alice, runId, { requestId: 'skip-1', action: 'skip_piece', pieceId: 'p1' });
  expect(store.run(runId)?.state).toBe('working');
  expect(store.pieces(runId).map(({ pieceId, state, blocker }) => [pieceId, state, blocker])).toEqual([
    ['p1', 'skipped', null],
    ['p2', 'blocked', null],
    ['p3', 'blocked', 'prerequisite_closed'],
  ]);
  expect(effects.find(runId, 'assign_copilot', 'assign:p1:1')?.state).toBe('failed');
  expect(effects.find(runId, 'post_comment', 'comment:p1:1')?.state).toBe('failed');
  expect(effects.find(runId, 'assign_copilot', 'assign:p2:1')?.state).toBe('uncertain');
  expect(store.activity(runId, 10).some((row) => row.label === 'Piece 1 skipped')).toBe(true);
});

it('reconciles durable takeover intents after lost responses without a second GitHub commit or epoch bump', async () => {
  const { clock, store, effects } = fixture();
  clock.now = Date.parse('2026-12-10T12:00:00.000Z');
  const gitBlobSha = (bytes: Buffer) =>
    createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

  const initialSnap = {
    schemaVersion: 1 as const,
    kind: 'software-factory-run' as const,
    runId: 'run-lost-response',
    provider: 'github' as const,
    repository: { repositoryId: '7', owner: 'org', name: 'repo', defaultBranch: 'main' },
    ownership: {
      deviceId: 'device-remote',
      deviceName: 'Work-Laptop',
      epoch: 1,
      claimedAt: '2026-12-10T11:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T11:59:00.000Z',
    },
    snapshotVersion: 2,
    updatedAt: '2026-12-10T11:59:00.000Z',
    createdAt: '2026-12-10T11:00:00.000Z',
    requester: { login: 'alice', githubId: '14' },
    workItem: { key: '71', parentIssueNumber: 71, title: 'Lost response run', issueUrl: 'https://github.com/org/repo/issues/71' },
    config: {
      workMode: 'github_managed' as const,
      customInstructions: null,
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'auto', reasoningEffort: null },
      reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state: 'working' as const,
      resumeState: null,
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: null,
      planCorrectionUsed: false,
      pull: null,
    },
    revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
    conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  };
  const initialBlobSha = gitBlobSha(Buffer.from(JSON.stringify(initialSnap), 'utf8'));
  const seedMirrored = (runId: string, issueNum: number, remoteBlobSha: string) => {
    store.hydrateMirroredRun({
      run: {
        id: runId, requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity',
        connectionGeneration: 1, copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7',
        defaultBranch: 'main', requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issueNum),
        parentIssueNumber: issueNum, title: 'Lost response run', issueUrl: `https://github.com/org/repo/issues/${issueNum}`,
        workMode: 'github_managed', customInstructions: null,
        planner: { model: 'claude-sonnet-5', reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
        reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        state: 'working', resumeState: null, attentionCode: null, attentionNote: null,
        pendingFeedback: null, planCorrectionUsed: false, pull: null,
        nextPollAt: clock.now, createdAt: clock.now - 60_000, updatedAt: clock.now,
        ownerDeviceId: 'device-remote', ownerDeviceName: 'Work-Laptop', ownershipEpoch: 1,
        snapshotVersion: 2, remoteBlobSha,
      },
      revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
      conflictStage: null, conflictAttempts: [], effects: [], activity: [],
    });
  };

  // 1. Retry after lost commitSnapshot response completes local claim with ZERO second GitHub commit / epoch bump
  seedMirrored('run-lost-response', 71, initialBlobSha);
  let remoteState: { snapshot: typeof initialSnap; blobSha: string; headSha: string } = {
    snapshot: initialSnap, blobSha: initialBlobSha, headSha: '1'.repeat(40),
  };
  let commitAttempts = 0;
  let loseNextResponse = true;
  const recordedCommits: Array<{ commitSha: string; blobSha: string }> = [];

  const capabilities: RunCapabilities = {
    options: () => Promise.reject(new Error('unused')),
    admit: () => Promise.reject(new Error('unused')),
    offered: () => true,
  };
  const commands = createRunCommands({
    store, effects, capabilities, access: () => 'valid', requestKey,
    instance: { get: () => ({ instanceId: 'device-local', deviceLabel: 'Home-PC', createdAt: 1, updatedAt: 1 }) },
    takeover: {
      readRemoteSnapshot: async () => remoteState,
      inspectProvenance: async () => ({ verified: true, reason: 'verified_owner' }),
      commitSnapshot: async (_req, _run, input) => {
        commitAttempts += 1;
        const blobSha = gitBlobSha(input.bytes);
        remoteState = {
          snapshot: input.snapshot as typeof initialSnap,
          blobSha,
          headSha: '2'.repeat(40),
        };
        if (loseNextResponse) {
          loseNextResponse = false;
          throw new Error('socket hang up after commit landed');
        }
        return { commitSha: '2'.repeat(40), blobSha };
      },
      validateAccount: () => ({ connectionGeneration: 2 }),
      hydrateRemote: () => {},
      recordCommitted: (_run, info) => { recordedCommits.push({ commitSha: info.commitSha, blobSha: info.blobSha }); },
    },
    now: () => clock.now,
  });

  const input = {
    requestId: 'req-lost-1', expectedEpoch: 1, expectedBlobSha: initialBlobSha, copilotAccountId: 'copilot', intent: 'resume' as const,
  };
  await expect(commands.takeover(alice, 'run-lost-response', input)).rejects.toThrow('socket hang up');
  expect(commitAttempts).toBe(1);
  expect(store.run('run-lost-response')?.syncMode).toBe('mirrored');
  expect(store.getTakeoverIntent('run-lost-response')).toMatchObject({
    runId: 'run-lost-response', targetEpoch: 2, targetBlobSha: remoteState.blobSha,
  });

  // Retrying reconciles immediately with ZERO second commit and ZERO second epoch bump!
  await commands.takeover(alice, 'run-lost-response', input);
  expect(commitAttempts).toBe(1);
  expect(store.run('run-lost-response')).toMatchObject({
    syncMode: 'owned', ownershipEpoch: 2, remoteBlobSha: remoteState.blobSha, copilotAccountId: 'copilot',
  });
  expect(store.getTakeoverIntent('run-lost-response')).toBeUndefined();
  expect(recordedCommits).toEqual([{ commitSha: '2'.repeat(40), blobSha: remoteState.blobSha }]);

  // 2. takeoverPreview also reconciles a stranded pending takeover intent before throwing TAKEOVER_UNAVAILABLE
  const previewSnap = { ...initialSnap, runId: 'run-preview-reconcile', workItem: { ...initialSnap.workItem, key: '72', parentIssueNumber: 72 } };
  const previewInitSha = gitBlobSha(Buffer.from(JSON.stringify(previewSnap), 'utf8'));
  seedMirrored('run-preview-reconcile', 72, previewInitSha);
  remoteState = { snapshot: previewSnap, blobSha: previewInitSha, headSha: '3'.repeat(40) };
  loseNextResponse = true;
  commitAttempts = 0;

  await expect(commands.takeover(alice, 'run-preview-reconcile', {
    requestId: 'req-preview-lost', expectedEpoch: 1, expectedBlobSha: previewInitSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('socket hang up');
  expect(store.run('run-preview-reconcile')?.syncMode).toBe('mirrored');

  await expect(commands.takeoverPreview(alice, 'run-preview-reconcile')).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  expect(commitAttempts).toBe(1);
  expect(store.run('run-preview-reconcile')).toMatchObject({
    syncMode: 'owned', ownershipEpoch: 2, remoteBlobSha: remoteState.blobSha,
  });
  expect(store.getTakeoverIntent('run-preview-reconcile')).toBeUndefined();
});

it('restores actionable planning, working piece, filing, and awaiting_approval recovery after factory_managed takeover', async () => {
  const { clock, store, effects } = fixture();
  clock.now = Date.parse('2026-12-10T12:00:00.000Z');
  const capabilities: RunCapabilities = {
    options: () => Promise.reject(new Error('unused')),
    admit: () => Promise.reject(new Error('unused')),
    offered: () => true,
  };

  type SnapState = 'planning' | 'awaiting_approval' | 'filing' | 'working';
  const makeFmSnap = (runId: string, issueNum: number, state: SnapState, withPieces: boolean) => ({
    schemaVersion: 1 as const,
    kind: 'software-factory-run' as const,
    runId,
    provider: 'github' as const,
    repository: { repositoryId: '7', owner: 'org', name: 'repo', defaultBranch: 'main' },
    ownership: {
      deviceId: 'device-remote', deviceName: 'Work-Laptop', epoch: 1,
      claimedAt: '2026-12-10T11:00:00.000Z', lastHeartbeatAt: '2026-12-10T11:59:00.000Z',
    },
    snapshotVersion: 2,
    updatedAt: '2026-12-10T11:59:00.000Z',
    createdAt: '2026-12-10T11:00:00.000Z',
    requester: { login: 'alice', githubId: '14' },
    workItem: { key: String(issueNum), parentIssueNumber: issueNum, title: `FM ${state}`, issueUrl: `https://github.com/org/repo/issues/${issueNum}` },
    config: {
      workMode: 'factory_managed' as const, customInstructions: null,
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'gpt-5', reasoningEffort: null },
      reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state, resumeState: null, attentionCode: null, attentionNote: null,
      pendingFeedback: null, planCorrectionUsed: false, pull: null,
    },
    revisions: [],
    pieces: withPieces
      ? [
        {
          pieceId: 'p1', ordinal: 1, title: 'Piece 1', scope: 's1', acceptanceChecks: [], dependsOn: [],
          state: 'implementing' as const, blocker: null, issueNumber: 101, issueId: 'I_101', issueUrl: 'https://github.com/org/repo/issues/101',
          prNumber: 102, prUrl: 'https://github.com/org/repo/pull/102', headSha: 'a'.repeat(40), headRef: 'feat/p1',
          roundsUsed: 0, openFindings: null, checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null,
          assignedAt: null, attempts: 1, retryGuidance: null, closedPrs: [], updatedAt: '2026-12-10T11:58:00.000Z',
        },
        {
          pieceId: 'p2', ordinal: 2, title: 'Piece 2', scope: 's2', acceptanceChecks: [], dependsOn: [],
          state: 'in_review' as const, blocker: null, issueNumber: 103, issueId: 'I_103', issueUrl: 'https://github.com/org/repo/issues/103',
          prNumber: 104, prUrl: 'https://github.com/org/repo/pull/104', headSha: 'b'.repeat(40), headRef: 'feat/p2',
          roundsUsed: 1, openFindings: null, checks: 'passed' as const, checksPassed: 2, checksTotal: 2, checksWaitStartedAt: null,
          assignedAt: null, attempts: 1, retryGuidance: null, closedPrs: [], updatedAt: '2026-12-10T11:58:00.000Z',
        },
      ]
      : [],
    sessions: withPieces
      ? [
        {
          id: `${runId}-impl`, pieceId: 'p1', role: 'implementer' as const, workMode: 'factory_managed' as const,
          model: 'gpt-5', reasoningEffort: null, sessionId: 'sdk-impl', sessionUrl: null, headSha: null,
          pendingTurnId: null, providerState: 'in_progress' as const, observedAt: '2026-12-10T11:58:00.000Z',
          active: true, usageSource: null, usage: null, createdAt: '2026-12-10T11:50:00.000Z', updatedAt: '2026-12-10T11:58:00.000Z',
        },
        {
          id: `${runId}-rev`, pieceId: 'p2', role: 'reviewer' as const, workMode: 'factory_managed' as const,
          model: 'claude-sonnet-4', reasoningEffort: null, sessionId: 'sdk-rev', sessionUrl: null, headSha: null,
          pendingTurnId: null, providerState: 'in_progress' as const, observedAt: '2026-12-10T11:58:00.000Z',
          active: true, usageSource: null, usage: null, createdAt: '2026-12-10T11:50:00.000Z', updatedAt: '2026-12-10T11:58:00.000Z',
        },
      ]
      : [],
    reviewRounds: [], costCheckpoints: [], conflictStage: null, conflictAttempts: [], effects: [], activity: [],
  });

  const remoteSnaps = new Map<string, ReturnType<typeof makeFmSnap>>();
  const committedSnaps = new Map<string, ReturnType<typeof makeFmSnap>>();
  const blobSha = 'c'.repeat(40);

  const seedFm = (runId: string, issueNum: number, state: SnapState, withPieces: boolean) => {
    const snap = makeFmSnap(runId, issueNum, state, withPieces);
    remoteSnaps.set(runId, snap);
    store.hydrateMirroredRun({
      run: {
        id: runId, requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity',
        connectionGeneration: 1, copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7',
        defaultBranch: 'main', requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issueNum),
        parentIssueNumber: issueNum, title: `FM ${state}`, issueUrl: `https://github.com/org/repo/issues/${issueNum}`,
        workMode: 'factory_managed', customInstructions: null,
        planner: { model: 'claude-sonnet-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
        reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        state, resumeState: null, attentionCode: null, attentionNote: null,
        pendingFeedback: null, planCorrectionUsed: false, pull: null,
        nextPollAt: clock.now, createdAt: clock.now - 60_000, updatedAt: clock.now,
        ownerDeviceId: 'device-remote', ownerDeviceName: 'Work-Laptop', ownershipEpoch: 1,
        snapshotVersion: 2, remoteBlobSha: blobSha,
      },
      revisions: [],
      pieces: withPieces
        ? [
          {
            runId, pieceId: 'p1', ordinal: 1, title: 'Piece 1', scope: 's1', acceptanceChecks: [], dependsOn: [],
            state: 'implementing', blocker: null, issueNumber: 101, issueId: 'I_101', issueUrl: 'https://github.com/org/repo/issues/101',
            prNumber: 102, prUrl: 'https://github.com/org/repo/pull/102', headSha: 'a'.repeat(40), headRef: 'feat/p1',
            roundsUsed: 0, openFindings: null, checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null,
            assignedAt: null, attempts: 1, retryGuidance: null, closedPrs: [], updatedAt: clock.now,
          },
          {
            runId, pieceId: 'p2', ordinal: 2, title: 'Piece 2', scope: 's2', acceptanceChecks: [], dependsOn: [],
            state: 'in_review', blocker: null, issueNumber: 103, issueId: 'I_103', issueUrl: 'https://github.com/org/repo/issues/103',
            prNumber: 104, prUrl: 'https://github.com/org/repo/pull/104', headSha: 'b'.repeat(40), headRef: 'feat/p2',
            roundsUsed: 1, openFindings: null, checks: 'passed', checksPassed: 2, checksTotal: 2, checksWaitStartedAt: null,
            assignedAt: null, attempts: 1, retryGuidance: null, closedPrs: [], updatedAt: clock.now,
          },
        ]
        : [],
      sessions: withPieces
        ? [
          {
            id: `${runId}-impl`, runId, pieceId: 'p1', role: 'implementer', workMode: 'factory_managed',
            model: 'gpt-5', reasoningEffort: null, sessionId: 'sdk-impl', sessionUrl: null, headSha: null,
            pendingTurnId: null, providerState: 'in_progress', observedAt: clock.now, readMarker: null, turnEndedAt: null,
            active: true, usageSource: null, usage: null, createdAt: clock.now, updatedAt: clock.now,
          },
          {
            id: `${runId}-rev`, runId, pieceId: 'p2', role: 'reviewer', workMode: 'factory_managed',
            model: 'claude-sonnet-4', reasoningEffort: null, sessionId: 'sdk-rev', sessionUrl: null, headSha: null,
            pendingTurnId: null, providerState: 'in_progress', observedAt: clock.now, readMarker: null, turnEndedAt: null,
            active: true, usageSource: null, usage: null, createdAt: clock.now, updatedAt: clock.now,
          },
        ]
        : [],
      reviewRounds: [], costCheckpoints: [], conflictStage: null, conflictAttempts: [], effects: [], activity: [],
    });
  };

  const commands = createRunCommands({
    store, effects, capabilities, access: () => 'valid', requestKey,
    instance: { get: () => ({ instanceId: 'device-local', deviceLabel: 'Home-PC', createdAt: 1, updatedAt: 1 }) },
    takeover: {
      readRemoteSnapshot: async (_req, run) => {
        const snap = remoteSnaps.get(run.id);
        return snap ? { snapshot: snap, blobSha, headSha: 'd'.repeat(40) } : null;
      },
      inspectProvenance: async () => ({ verified: true, reason: 'verified_owner' }),
      commitSnapshot: async (_req, run, input) => {
        committedSnaps.set(run.id, input.snapshot as ReturnType<typeof makeFmSnap>);
        return { commitSha: 'e'.repeat(40), blobSha: 'f'.repeat(40) };
      },
      validateAccount: () => ({ connectionGeneration: 2 }),
      hydrateRemote: () => {},
      recordCommitted: () => {},
    },
    now: () => clock.now,
  });

  // 1. Takeover during planning -> retryPlanning available -> retry_planning transitions cleanly back to 'planning'
  seedFm('fm-planning', 81, 'planning', false);
  await commands.takeover(alice, 'fm-planning', {
    requestId: 'req-fm-plan', expectedEpoch: 1, expectedBlobSha: blobSha, copilotAccountId: 'copilot', intent: 'resume',
  });
  const planRun = store.run('fm-planning')!;
  expect(planRun).toMatchObject({ state: 'needs_attention', attentionCode: 'LOCAL_SESSION_TRANSFERRED', resumeState: 'planning' });
  expect(runActions({ run: planRun, revisions: [], pieces: [] }).retryPlanning).toEqual({ available: true });
  commands.act(alice, 'fm-planning', { requestId: 'req-retry-plan', action: 'retry_planning' });
  expect(store.run('fm-planning')).toMatchObject({ state: 'planning', attentionCode: null, resumeState: null });

  // 2. Takeover during working with active implementer + reviewer -> blockers set in committed snapshot & SQLite, piece actions & recheck available
  seedFm('fm-working', 82, 'working', true);
  await commands.takeover(alice, 'fm-working', {
    requestId: 'req-fm-work', expectedEpoch: 1, expectedBlobSha: blobSha, copilotAccountId: 'copilot', intent: 'resume',
  });
  const workRun = store.run('fm-working')!;
  const workPieces = store.pieces('fm-working');
  expect(committedSnaps.get('fm-working')?.pieces.map((p) => [p.pieceId, p.blocker])).toEqual([
    ['p1', 'implementer_failed'], ['p2', 'reviewer_failed'],
  ]);
  expect(workPieces.map((p) => [p.pieceId, p.blocker, p.prNumber, p.headRef])).toEqual([
    ['p1', 'implementer_failed', 102, 'feat/p1'],
    ['p2', 'reviewer_failed', 104, 'feat/p2'],
  ]);
  expect(pieceActions({ run: workRun, piece: workPieces[0]!, implementerActive: false, reviewerActive: false }).retryPiece)
    .toEqual({ available: true });
  expect(pieceActions({ run: workRun, piece: workPieces[1]!, implementerActive: false, reviewerActive: false }).retryReview)
    .toEqual({ available: true });
  expect(runActions({ run: workRun, revisions: [], pieces: workPieces }).recheck).toEqual({ available: true });
  commands.act(alice, 'fm-working', { requestId: 'req-recheck-work', action: 'recheck' });
  expect(store.run('fm-working')).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECES_BLOCKED', resumeState: 'working' });
  commands.act(alice, 'fm-working', { requestId: 'req-retry-p1', action: 'retry_piece', pieceId: 'p1' });
  expect(store.run('fm-working')).toMatchObject({ state: 'working', attentionCode: null });

  // 3. Takeover during filing & awaiting_approval -> recheck restores filing / awaiting_approval
  for (const [id, issue, state] of [['fm-filing', 83, 'filing'], ['fm-approval', 84, 'awaiting_approval']] as const) {
    seedFm(id, issue, state, false);
    await commands.takeover(alice, id, {
      requestId: `req-take-${id}`, expectedEpoch: 1, expectedBlobSha: blobSha, copilotAccountId: 'copilot', intent: 'resume',
    });
    const taken = store.run(id)!;
    expect(runActions({ run: taken, revisions: [], pieces: [] }).recheck).toEqual({ available: true });
    commands.act(alice, id, { requestId: `req-recheck-${id}`, action: 'recheck' });
    expect(store.run(id)).toMatchObject({ state, attentionCode: null, resumeState: null });
  }
});

it('reserves the next visual-evidence retry subject idempotently and rejects concurrent or uncertain attempts', () => {
  const { store, effects, commands } = fixture();
  const runId = store.createRun({ ...newRun(42), workMode: 'github_managed' });
  store.setPull(runId, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'head-1' });
  store.transition(runId, ['planning'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Missing screenshots.',
  });
  const prior = effects.reserve({
    runId, pieceId: null, kind: 'post_comment', subject: 'mention:visual-evidence:43:1', generation: 1,
  });
  effects.begin(prior.id);
  effects.confirm(prior.id, 'IC_1');

  const first = commands.act(alice, runId, { requestId: 've-retry-1', action: 'retry_visual_evidence' });
  expect(commands.act(alice, runId, { requestId: 've-retry-1', action: 'retry_visual_evidence' })).toEqual(first);
  const active = store.activeSession(runId, 'resolver', null);
  expect(active).toMatchObject({ pendingTurnId: 'mention:visual-evidence:43:2', headSha: 'head-1', model: 'auto' });
  expect(() => commands.act(alice, runId, { requestId: 've-retry-2', action: 'retry_visual_evidence' })).toThrow('PIECE_BUSY');

  // Once the session ends and an uncertain visual-evidence effect exists, retry is blocked until settled.
  store.updateSession(active!.id, { active: false, pendingTurnId: null });
  const uncertainEff = effects.reserve({
    runId, pieceId: null, kind: 'post_comment', subject: 'mention:visual-evidence:43:2', generation: 1,
  });
  effects.begin(uncertainEff.id);
  effects.uncertain(uncertainEff.id, 'PROVIDER_ERROR');
  expect(() => commands.act(alice, runId, { requestId: 've-retry-3', action: 'retry_visual_evidence' })).toThrow('ACTION_UNAVAILABLE');

  // After failing/settling that effect, a new retry reserves :3.
  effects.abandon(uncertainEff.id, 'PROVIDER_ERROR');
  commands.act(alice, runId, { requestId: 've-retry-4', action: 'retry_visual_evidence' });
  expect(store.activeSession(runId, 'resolver', null)?.pendingTurnId).toBe('mention:visual-evidence:43:3');

  // retry_conflicts releases a prior failed conflict-resolution mention effect before creating the next attempt.
  const cRunId = store.createRun({ ...newRun(43), workMode: 'github_managed' });
  store.setPull(cRunId, { number: 44, url: 'https://github.com/org/repo/pull/44', headSha: 'head-2' });
  store.startConflictStage(cRunId, 'head-2');
  store.transition(cRunId, ['planning'], 'needs_attention', {
    attentionCode: 'CONFLICT_RESOLUTION_FAILED', attentionNote: 'Failed.',
  });
  const failedConflict = effects.reserve({
    runId: cRunId, pieceId: null, kind: 'post_comment', subject: 'mention:resolve-conflicts:44:1', generation: 1,
  });
  effects.begin(failedConflict.id);
  effects.fail(failedConflict.id, 'PROVIDER_ERROR');
  commands.act(alice, cRunId, { requestId: 'cf-retry-1', action: 'retry_conflicts' });
  expect(effects.find(cRunId, 'post_comment', 'mention:resolve-conflicts:44:1')?.state).toBe('reserved');
});

it('covers takeover intent reconciliation variants, commitSnapshot error cleanup vs retention, preview edge cases, and encodeTakeoverSnapshot trimming', async () => {
  const { db, clock, store, effects } = fixture();
  clock.now = Date.parse('2026-12-10T12:00:00.000Z');
  const gitBlobSha = (bytes: Buffer) =>
    createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

  const makeSnap = (runId: string, issueNum: number, overrides: Partial<{
    deviceId: string;
    deviceName: string;
    epoch: number;
    version: number;
    state: 'working' | 'completed' | 'needs_attention';
    resumeState: 'working' | 'waiting_for_merge' | 'ready_for_review' | 'resolving_conflicts' | null;
    workMode: 'github_managed' | 'factory_managed';
    customInstructions: string | null;
    pieces: Array<Record<string, unknown>>;
    sessions: Array<Record<string, unknown>>;
    effects: Array<Record<string, unknown>>;
    activity: Array<{ pieceId: string | null; kind: 'note'; label: string; occurredAt: string }>;
    revisions: Array<Record<string, unknown>>;
  }> = {}) => ({
    schemaVersion: 1 as const,
    kind: 'software-factory-run' as const,
    runId,
    provider: 'github' as const,
    repository: { repositoryId: '7', owner: 'org', name: 'repo', defaultBranch: 'main' },
    ownership: {
      deviceId: overrides.deviceId ?? 'device-remote',
      deviceName: overrides.deviceName ?? 'Work-Laptop',
      epoch: overrides.epoch ?? 1,
      claimedAt: '2026-12-10T11:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T11:59:00.000Z',
    },
    snapshotVersion: overrides.version ?? 2,
    updatedAt: '2026-12-10T11:59:00.000Z',
    createdAt: '2026-12-10T11:00:00.000Z',
    requester: { login: 'alice', githubId: '14' },
    workItem: { key: String(issueNum), parentIssueNumber: issueNum, title: `Run ${issueNum}`, issueUrl: `https://github.com/org/repo/issues/${issueNum}` },
    config: {
      workMode: overrides.workMode ?? 'github_managed',
      customInstructions: overrides.customInstructions !== undefined ? overrides.customInstructions : null,
      planner: { model: 'claude-sonnet-5', reasoningEffort: null },
      implementer: { model: 'gpt-5', reasoningEffort: null },
      reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
      merger: { model: 'gpt-5', reasoningEffort: null },
      conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
    },
    status: {
      state: overrides.state ?? 'working',
      resumeState: overrides.resumeState ?? null,
      attentionCode: overrides.state === 'needs_attention' ? 'PIECES_BLOCKED' : null,
      attentionNote: null,
      pendingFeedback: null,
      planCorrectionUsed: false,
      pull: null,
    },
    revisions: overrides.revisions ?? [],
    pieces: overrides.pieces ?? [],
    sessions: overrides.sessions ?? [],
    reviewRounds: [],
    costCheckpoints: [],
    conflictStage: null,
    conflictAttempts: [],
    effects: overrides.effects ?? [],
    activity: overrides.activity ?? [],
  });

  const seedMirrored = (runId: string, issueNum: number, blobSha: string, opts?: {
    workMode?: 'github_managed' | 'factory_managed';
    epoch?: number;
    state?: 'working' | 'needs_attention';
    resumeState?: 'resolving_conflicts' | null;
  }) => {
    store.hydrateMirroredRun({
      run: {
        id: runId, requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity',
        connectionGeneration: 1, copilotAccountId: '', repoOwner: 'org', repoName: 'repo', providerRepoId: '7',
        defaultBranch: 'main', requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issueNum),
        parentIssueNumber: issueNum, title: `Run ${issueNum}`, issueUrl: `https://github.com/org/repo/issues/${issueNum}`,
        workMode: opts?.workMode ?? 'github_managed', customInstructions: null,
        planner: { model: 'claude-sonnet-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
        reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false }, merger: { model: 'gpt-5', reasoningEffort: null },
        conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        state: opts?.state ?? 'working', resumeState: opts?.resumeState ?? null,
        attentionCode: opts?.state === 'needs_attention' ? 'PIECES_BLOCKED' : null, attentionNote: null,
        pendingFeedback: null, planCorrectionUsed: false, pull: null,
        nextPollAt: clock.now, createdAt: clock.now - 60_000, updatedAt: clock.now,
        ownerDeviceId: 'device-remote', ownerDeviceName: 'Work-Laptop', ownershipEpoch: opts?.epoch ?? 1,
        snapshotVersion: 2, remoteBlobSha: blobSha,
      },
      revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
      conflictStage: null, conflictAttempts: [], effects: [], activity: [],
    });
  };

  let remoteHandler: () => Promise<{ snapshot: ReturnType<typeof makeSnap>; blobSha: string; headSha: string } | null> = async () => null;
  let commitHandler: (input: { snapshot: unknown; bytes: Buffer; expectedHeadSha: string }) => Promise<{ commitSha: string; blobSha: string }> =
    async (input) => ({ commitSha: 'e'.repeat(40), blobSha: gitBlobSha(input.bytes) });
  let hydrateHandler: (runId: string, remote: { snapshot: ReturnType<typeof makeSnap>; blobSha: string; headSha: string }) => void = () => {};
  let provenanceResult: { verified: boolean; reason: string } = { verified: false, reason: 'unknown_reason' };

  const capabilities: RunCapabilities = {
    options: () => Promise.reject(new Error('unused')),
    admit: () => Promise.reject(new Error('unused')),
    offered: () => true,
  };
  const commands = createRunCommands({
    store, effects, capabilities, access: () => 'valid', requestKey,
    instance: { get: () => ({ instanceId: 'device-local', deviceLabel: 'Home-PC', createdAt: 1, updatedAt: 1 }) },
    takeover: {
      readRemoteSnapshot: async () => remoteHandler() as Promise<never>,
      inspectProvenance: async () => provenanceResult as never,
      commitSnapshot: async (_req, _run, input) => commitHandler(input),
      validateAccount: () => ({ connectionGeneration: 2 }),
      hydrateRemote: (_req, run, remote) => hydrateHandler(run.id, remote as never),
      recordCommitted: () => {},
    },
    now: () => clock.now,
  });

  // 1. takeoverPreview: blank piece title falls back to pieceId, blank retryGuidance filtered, blank ownerDeviceName -> null, >4000 customInstructions clipped, unknown provenance reason -> COMMIT_UNVERIFIED.
  const previewId = 'run-prev-edge';
  const prevSnap = makeSnap(previewId, 101, {
    deviceName: '   ',
    customInstructions: 'A'.repeat(4_100),
    pieces: [
      {
        pieceId: 'p1', ordinal: 1, title: '   ', scope: 's', acceptanceChecks: [], dependsOn: [],
        state: 'implementing', blocker: null, issueNumber: null, issueId: null, issueUrl: null,
        prNumber: null, prUrl: null, headSha: null, headRef: null, roundsUsed: 0, openFindings: null,
        checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null, assignedAt: null,
        attempts: 1, retryGuidance: 'Keep safe', closedPrs: [], updatedAt: '2026-12-10T11:58:00.000Z',
      },
      {
        pieceId: 'p2', ordinal: 2, title: 'Second', scope: 's', acceptanceChecks: [], dependsOn: [],
        state: 'implementing', blocker: null, issueNumber: null, issueId: null, issueUrl: null,
        prNumber: null, prUrl: null, headSha: null, headRef: null, roundsUsed: 0, openFindings: null,
        checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null, assignedAt: null,
        attempts: 1, retryGuidance: '   ', closedPrs: [], updatedAt: '2026-12-10T11:58:00.000Z',
      },
    ],
  });
  const prevSha = gitBlobSha(Buffer.from(JSON.stringify(prevSnap), 'utf8'));
  seedMirrored(previewId, 101, prevSha);
  remoteHandler = async () => ({ snapshot: prevSnap, blobSha: prevSha, headSha: '1'.repeat(40) });
  const preview = await commands.takeoverPreview(alice, previewId);
  expect(preview.ownerDeviceName).toBeNull();
  expect(preview.customInstructions?.length).toBe(4_000);
  expect(preview.pieceRetryGuidance).toEqual([{ pieceId: 'p1', title: 'p1', guidance: 'Keep safe' }]);
  expect(preview.provenanceReason).toBe('COMMIT_UNVERIFIED');

  // Remote terminal or already owned by local device -> TAKEOVER_UNAVAILABLE
  remoteHandler = async () => ({ snapshot: makeSnap(previewId, 101, { state: 'completed' }), blobSha: prevSha, headSha: '1'.repeat(40) });
  await expect(commands.takeoverPreview(alice, previewId)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  remoteHandler = async () => ({ snapshot: makeSnap(previewId, 101, { deviceId: 'device-local' }), blobSha: prevSha, headSha: '1'.repeat(40) });
  await expect(commands.takeoverPreview(alice, previewId)).rejects.toThrow('TAKEOVER_UNAVAILABLE');

  // 2. takeover guards: owned run or missing remote snapshot -> TAKEOVER_UNAVAILABLE
  const localOwnedId = store.createRun(newRun(102));
  await expect(commands.takeover(alice, localOwnedId, {
    requestId: 'req-owned-takeover', expectedEpoch: 1, expectedBlobSha: prevSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  remoteHandler = async () => null;
  await expect(commands.takeover(alice, previewId, {
    requestId: 'req-null-remote', expectedEpoch: 1, expectedBlobSha: prevSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('TAKEOVER_UNAVAILABLE');

  // 3. Pending takeover intent reconciliation:
  //    a) same requestId with different payload -> REQUEST_ID_REUSED
  //    b) different requestId with same takeover -> reconciles & records BOTH receipts (with hydrateRemote updating epoch to targetEpoch -> reconciled: true)
  //    c) different takeover parameters while pending intent landed -> reconciles original & throws RUN_STATE_CHANGED
  //    d) stale pending intent when another device won (epoch >= targetEpoch) -> deletes intent, hydrates remote, throws RUN_STATE_CHANGED
  const recId = 'run-rec-variants';
  const recInitSnap = makeSnap(recId, 103);
  const recInitSha = gitBlobSha(Buffer.from(JSON.stringify(recInitSnap), 'utf8'));
  seedMirrored(recId, 103, recInitSha);
  let landedRemote: { snapshot: ReturnType<typeof makeSnap>; blobSha: string; headSha: string } | null = null;
  remoteHandler = async () => landedRemote ?? { snapshot: recInitSnap, blobSha: recInitSha, headSha: '1'.repeat(40) };
  commitHandler = async (input) => {
    landedRemote = { snapshot: input.snapshot as ReturnType<typeof makeSnap>, blobSha: gitBlobSha(input.bytes), headSha: '2'.repeat(40) };
    throw new Error('connection reset');
  };

  await expect(commands.takeover(alice, recId, {
    requestId: 'req-rec-orig', expectedEpoch: 1, expectedBlobSha: recInitSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('connection reset');

  // (a) Same requestId with different clearGuidance -> REQUEST_ID_REUSED
  await expect(commands.takeover(alice, recId, {
    requestId: 'req-rec-orig', expectedEpoch: 1, expectedBlobSha: recInitSha, copilotAccountId: 'copilot', intent: 'resume', clearGuidance: true,
  })).rejects.toThrow('REQUEST_ID_REUSED');

  // (b) Different requestId with SAME takeover args + hydrateRemote advancing local mirrored epoch to targetEpoch (2) -> reconciled: true & extraReceipt recorded!
  hydrateHandler = (id, remote) => {
    store.hydrateMirroredRun({
      run: {
        ...store.run(id)!,
        syncMode: 'mirrored',
        ownerDeviceId: remote.snapshot.ownership.deviceId,
        ownerDeviceName: remote.snapshot.ownership.deviceName,
        ownershipEpoch: remote.snapshot.ownership.epoch,
        snapshotVersion: remote.snapshot.snapshotVersion,
        remoteBlobSha: remote.blobSha,
      },
      revisions: [], pieces: [], sessions: [], reviewRounds: [], costCheckpoints: [],
      conflictStage: null, conflictAttempts: [], effects: [], activity: [],
    });
  };
  await commands.takeover(alice, recId, {
    requestId: 'req-rec-retry-new-id', expectedEpoch: 1, expectedBlobSha: recInitSha, copilotAccountId: 'copilot', intent: 'resume',
  });
  expect(store.run(recId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2 });
  expect(store.getTakeoverIntent(recId)).toBeUndefined();
  // Replaying with the new requestId succeeds idempotently from extraReceipt!
  await commands.takeover(alice, recId, {
    requestId: 'req-rec-retry-new-id', expectedEpoch: 1, expectedBlobSha: recInitSha, copilotAccountId: 'copilot', intent: 'resume',
  });

  // (c) Different takeover parameters when pending intent landed (and run already locally owned -> deletes intent branch) -> reconciles & throws RUN_STATE_CHANGED
  const recDiffId = 'run-rec-diff';
  const recDiffInit = makeSnap(recDiffId, 104);
  const recDiffInitSha = gitBlobSha(Buffer.from(JSON.stringify(recDiffInit), 'utf8'));
  seedMirrored(recDiffId, 104, recDiffInitSha);
  landedRemote = null;
  hydrateHandler = () => {};
  remoteHandler = async () => landedRemote ?? { snapshot: recDiffInit, blobSha: recDiffInitSha, headSha: '1'.repeat(40) };
  await expect(commands.takeover(alice, recDiffId, {
    requestId: 'req-diff-1', expectedEpoch: 1, expectedBlobSha: recDiffInitSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('connection reset');
  await expect(commands.takeover(alice, recDiffId, {
    requestId: 'req-diff-2', expectedEpoch: 1, expectedBlobSha: recDiffInitSha, copilotAccountId: 'copilot', intent: 'resume', clearGuidance: true,
  })).rejects.toThrow('RUN_STATE_CHANGED');
  expect(store.run(recDiffId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2 });

  // (d) Stale pending intent when another device already won (remote epoch >= targetEpoch) -> deletes intent, hydrates remote, throws RUN_STATE_CHANGED
  const staleIntentId = 'run-stale-intent';
  const staleInit = makeSnap(staleIntentId, 105);
  const staleInitSha = gitBlobSha(Buffer.from(JSON.stringify(staleInit), 'utf8'));
  seedMirrored(staleIntentId, 105, staleInitSha);
  store.saveTakeoverIntent({
    runId: staleIntentId, requesterId: 'alice', requestId: 'req-stale-intent', fingerprint: 'fp-stale',
    expectedEpoch: 1, targetEpoch: 2, expectedBlobSha: staleInitSha, targetBlobSha: 'a'.repeat(40),
    copilotAccountId: 'copilot', connectionGeneration: 2, intent: 'resume', clearGuidance: false, factoryManagedTransfer: false,
  });
  const otherDeviceWon = makeSnap(staleIntentId, 105, { deviceId: 'device-other-c', epoch: 2, version: 3 });
  const otherWonSha = gitBlobSha(Buffer.from(JSON.stringify(otherDeviceWon), 'utf8'));
  let staleHydrated = false;
  hydrateHandler = () => { staleHydrated = true; };
  remoteHandler = async () => ({ snapshot: otherDeviceWon, blobSha: otherWonSha, headSha: '9'.repeat(40) });
  await expect(commands.takeover(alice, staleIntentId, {
    requestId: 'req-stale-retry', expectedEpoch: 1, expectedBlobSha: staleInitSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('RUN_STATE_CHANGED');
  expect(store.getTakeoverIntent(staleIntentId)).toBeUndefined();
  expect(staleHydrated).toBe(true);

  // 4. commitSnapshot throws RUN_STATE_CHANGED:
  //    a) post-error read shows OUR commit actually landed -> auto-reconciles & succeeds!
  //    b) post-error read shows another device won -> deletes intent & rethrows RUN_STATE_CHANGED
  //    c) post-error read fails -> retains intent (uncertain) & rethrows RUN_STATE_CHANGED
  const errLandedId = 'run-err-landed';
  const errLandedInit = makeSnap(errLandedId, 106);
  const errLandedInitSha = gitBlobSha(Buffer.from(JSON.stringify(errLandedInit), 'utf8'));
  seedMirrored(errLandedId, 106, errLandedInitSha);
  let postErrRemote: { snapshot: ReturnType<typeof makeSnap>; blobSha: string; headSha: string } | null = null;
  hydrateHandler = () => {};
  remoteHandler = async () => postErrRemote ?? { snapshot: errLandedInit, blobSha: errLandedInitSha, headSha: '1'.repeat(40) };
  commitHandler = async (input) => {
    postErrRemote = { snapshot: input.snapshot as ReturnType<typeof makeSnap>, blobSha: gitBlobSha(input.bytes), headSha: '2'.repeat(40) };
    throw new ApiFailure('RUN_STATE_CHANGED');
  };
  await commands.takeover(alice, errLandedId, {
    requestId: 'req-err-landed', expectedEpoch: 1, expectedBlobSha: errLandedInitSha, copilotAccountId: 'copilot', intent: 'resume',
  });
  expect(store.run(errLandedId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2 });
  expect(store.getTakeoverIntent(errLandedId)).toBeUndefined();

  // (b) Definite failure: another device won -> cleans up intent
  const errOtherId = 'run-err-other';
  const errOtherInit = makeSnap(errOtherId, 107);
  const errOtherInitSha = gitBlobSha(Buffer.from(JSON.stringify(errOtherInit), 'utf8'));
  seedMirrored(errOtherId, 107, errOtherInitSha);
  let readCount = 0;
  remoteHandler = async () => {
    readCount += 1;
    if (readCount === 1) return { snapshot: errOtherInit, blobSha: errOtherInitSha, headSha: '1'.repeat(40) };
    const rival = makeSnap(errOtherId, 107, { deviceId: 'device-rival', epoch: 2, version: 3 });
    return { snapshot: rival, blobSha: gitBlobSha(Buffer.from(JSON.stringify(rival), 'utf8')), headSha: '3'.repeat(40) };
  };
  commitHandler = async () => { throw new ApiFailure('RUN_STATE_CHANGED'); };
  await expect(commands.takeover(alice, errOtherId, {
    requestId: 'req-err-other', expectedEpoch: 1, expectedBlobSha: errOtherInitSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('RUN_STATE_CHANGED');
  expect(store.getTakeoverIntent(errOtherId)).toBeUndefined();

  // (c) Uncertain failure: post-error read fails -> retains intent
  const errUncertainId = 'run-err-uncertain';
  const errUncertainInit = makeSnap(errUncertainId, 108);
  const errUncertainInitSha = gitBlobSha(Buffer.from(JSON.stringify(errUncertainInit), 'utf8'));
  seedMirrored(errUncertainId, 108, errUncertainInitSha);
  readCount = 0;
  remoteHandler = async () => {
    readCount += 1;
    if (readCount === 1) return { snapshot: errUncertainInit, blobSha: errUncertainInitSha, headSha: '1'.repeat(40) };
    throw new Error('network unreachable');
  };
  await expect(commands.takeover(alice, errUncertainId, {
    requestId: 'req-err-uncertain', expectedEpoch: 1, expectedBlobSha: errUncertainInitSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('RUN_STATE_CHANGED');
  expect(store.getTakeoverIntent(errUncertainId)).toBeDefined();

  // 5. Concurrent receipt appearing while readRemoteSnapshot or commitSnapshot is in flight returns idempotently.
  const raceId = 'run-race-receipt';
  const raceInit = makeSnap(raceId, 109);
  const raceInitSha = gitBlobSha(Buffer.from(JSON.stringify(raceInit), 'utf8'));
  seedMirrored(raceId, 109, raceInitSha);
  let raceCommits = 0;
  remoteHandler = async () => {
    // Record receipt while readRemoteSnapshot is running -> post-read receipt check returns early!
    const fp = createHmac('sha256', requestKey).update(JSON.stringify(['takeover', raceId, {
      expectedEpoch: 1, expectedBlobSha: raceInitSha, copilotAccountId: 'copilot', intent: 'resume', clearGuidance: false,
    }])).digest('hex');
    store.recordRequest('alice', 'req-race-1', 'takeover', fp, raceId);
    return { snapshot: raceInit, blobSha: raceInitSha, headSha: '1'.repeat(40) };
  };
  commitHandler = async (input) => { raceCommits += 1; return { commitSha: 'e'.repeat(40), blobSha: gitBlobSha(input.bytes) }; };
  await commands.takeover(alice, raceId, {
    requestId: 'req-race-1', expectedEpoch: 1, expectedBlobSha: raceInitSha, copilotAccountId: 'copilot', intent: 'resume',
  });
  expect(raceCommits).toBe(0);

  // Receipt appearing during commitSnapshot -> post-commit atomic block returns early cleanly.
  remoteHandler = async () => ({ snapshot: raceInit, blobSha: raceInitSha, headSha: '1'.repeat(40) });
  commitHandler = async (input) => {
    raceCommits += 1;
    const fp = createHmac('sha256', requestKey).update(JSON.stringify(['takeover', raceId, {
      expectedEpoch: 1, expectedBlobSha: raceInitSha, copilotAccountId: 'copilot', intent: 'resume', clearGuidance: false,
    }])).digest('hex');
    store.recordRequest('alice', 'req-race-2', 'takeover', fp, raceId);
    return { commitSha: 'e'.repeat(40), blobSha: gitBlobSha(input.bytes) };
  };
  await commands.takeover(alice, raceId, {
    requestId: 'req-race-2', expectedEpoch: 1, expectedBlobSha: raceInitSha, copilotAccountId: 'copilot', intent: 'resume',
  });
  expect(raceCommits).toBe(1);

  // 6. encodeTakeoverSnapshot trims activity when near 512 KiB and throws INTERNAL_ERROR if snapshot still exceeds 512 KiB with 0 activity.
  const trimId = 'run-encode-trim';
  const bigRevs = [1, 2].map((rev) => ({
    revision: rev,
    plan: {
      schemaVersion: 2,
      summary: 'S'.repeat(39_000),
      goal: 'G'.repeat(39_000),
      pieces: Array.from({ length: 20 }, (_, i) => ({
        id: `p${i + 1}`, title: `P${i + 1}`, scope: 'C'.repeat(3_900),
        acceptanceChecks: Array.from({ length: rev === 2 ? 4 : 3 }, () => 'A'.repeat(1_950)),
        dependsOn: [],
      })),
    },
    headSha: 'a'.repeat(40), outsideFiles: 0, decision: rev === 2 ? 'approve' : null,
    feedback: null, decidedAt: rev === 2 ? '2026-12-10T11:10:00.000Z' : null, createdAt: '2026-12-10T11:05:00.000Z',
  }));
  const trimAct = Array.from({ length: 100 }, (_, i) => ({
    pieceId: null, kind: 'note' as const, label: `Log ${i} ${'L'.repeat(180)}`, occurredAt: '2026-12-10T11:50:00.000Z',
  }));
  const trimSnap = makeSnap(trimId, 110, { revisions: bigRevs, activity: trimAct });
  // Ensure 0-activity size is just under 512 KiB (within ~8 KiB) so 100 activity entries (~24 KiB) force trimming!
  const measureTrimZero = () => Buffer.byteLength(`${JSON.stringify({ ...trimSnap, activity: [] }, null, 2)}\n`, 'utf8');
  let popIdx = 0;
  while (measureTrimZero() > RUN_SNAPSHOT_MAX_BYTES - 4_000) {
    const rev = bigRevs[popIdx % 2]!;
    const pieces = rev.plan.pieces as Array<{ acceptanceChecks: string[] }>;
    const target = pieces.find((p) => p.acceptanceChecks.length > 0);
    if (!target) break;
    target.acceptanceChecks.pop();
    popIdx += 1;
  }
  expect(measureTrimZero()).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
  expect(Buffer.byteLength(`${JSON.stringify(trimSnap, null, 2)}\n`, 'utf8')).toBeGreaterThan(RUN_SNAPSHOT_MAX_BYTES);
  const trimInitSha = gitBlobSha(Buffer.from(JSON.stringify(trimSnap), 'utf8'));
  seedMirrored(trimId, 110, trimInitSha);
  remoteHandler = async () => ({ snapshot: trimSnap, blobSha: trimInitSha, headSha: '1'.repeat(40) });
  let committedTrimSnap: ReturnType<typeof makeSnap> | null = null;
  commitHandler = async (input) => {
    committedTrimSnap = input.snapshot as ReturnType<typeof makeSnap>;
    return { commitSha: 'e'.repeat(40), blobSha: gitBlobSha(input.bytes) };
  };
  await commands.takeover(alice, trimId, {
    requestId: 'req-trim-ok', expectedEpoch: 1, expectedBlobSha: trimInitSha, copilotAccountId: 'copilot', intent: 'resume',
  });
  expect(committedTrimSnap).not.toBeNull();
  expect(committedTrimSnap!.activity.length).toBeLessThan(100);

  // Oversized snapshot with 0 activity near/over 512 KiB compacts cleanly via compactRunBranchSnapshot instead of throwing INTERNAL_ERROR!
  const hugeId = 'run-encode-huge';
  const hugeRevs = [1, 2, 3].map((rev) => ({
    revision: rev,
    plan: {
      schemaVersion: 2,
      summary: 'S'.repeat(39_000),
      goal: 'G'.repeat(39_000),
      pieces: Array.from({ length: 20 }, (_, i) => ({
        id: `p${i + 1}`, title: `P${i + 1}`, scope: 'C'.repeat(3_900),
        acceptanceChecks: ['A'.repeat(1_950), 'B'.repeat(1_950)],
        dependsOn: [],
      })),
    },
    headSha: 'a'.repeat(40), outsideFiles: 0, decision: rev === 3 ? 'approve' : null,
    feedback: null, decidedAt: rev === 3 ? '2026-12-10T11:10:00.000Z' : null, createdAt: '2026-12-10T11:05:00.000Z',
  }));
  const hugeSnap = makeSnap(hugeId, 111, { revisions: hugeRevs, activity: [] });
  expect(Buffer.byteLength(`${JSON.stringify(hugeSnap, null, 2)}\n`, 'utf8')).toBeGreaterThan(RUN_SNAPSHOT_MAX_BYTES);
  const hugeInitSha = gitBlobSha(Buffer.from(JSON.stringify(hugeSnap), 'utf8'));
  seedMirrored(hugeId, 111, hugeInitSha);
  remoteHandler = async () => ({ snapshot: hugeSnap, blobSha: hugeInitSha, headSha: '1'.repeat(40) });
  let compactedBytesLen = 0;
  commitHandler = async (input) => {
    compactedBytesLen = input.bytes.length;
    return { commitSha: 'e'.repeat(40), blobSha: gitBlobSha(input.bytes) };
  };
  await commands.takeover(alice, hugeId, {
    requestId: 'req-huge-compact-ok', expectedEpoch: 1, expectedBlobSha: hugeInitSha, copilotAccountId: 'copilot', intent: 'resume',
  });
  expect(compactedBytesLen).toBeGreaterThan(0);
  expect(compactedBytesLen).toBeLessThanOrEqual(RUN_SNAPSHOT_MAX_BYTES);
  expect(store.run(hugeId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 2 });

  // Snapshot that fails schema validation after encoding still throws INTERNAL_ERROR
  const badId = 'run-encode-invalid';
  const badSnap = {
    ...makeSnap(badId, 114, { activity: [] }),
    repository: { repositoryId: 'wrong-repo', owner: 'org', name: 'repo', defaultBranch: 'main' },
  };
  const badInitSha = gitBlobSha(Buffer.from(JSON.stringify(badSnap), 'utf8'));
  seedMirrored(badId, 114, badInitSha);
  remoteHandler = async () => ({ snapshot: badSnap, blobSha: badInitSha, headSha: '1'.repeat(40) });
  await expect(commands.takeover(alice, badId, {
    requestId: 'req-bad-fail', expectedEpoch: 1, expectedBlobSha: badInitSha, copilotAccountId: 'copilot', intent: 'resume',
  })).rejects.toThrow('INTERNAL_ERROR');

  // 7. factory_managed transfer edge cases: needs_attention preserves resumeState, revising/filed pieces with deactivated implementer/reviewer sessions & agent_waiting blocker, mixed effects, and recheck branches!
  const fmEdgeId = 'run-fm-edge';
  const fmEdgeSnap = makeSnap(fmEdgeId, 112, {
    workMode: 'factory_managed',
    state: 'needs_attention',
    resumeState: 'resolving_conflicts',
    pieces: [
      {
        pieceId: 'p1', ordinal: 1, title: 'Revising piece', scope: 's1', acceptanceChecks: [], dependsOn: [],
        state: 'revising', blocker: 'agent_waiting', issueNumber: 201, issueId: 'I_201', issueUrl: 'https://github.com/org/repo/issues/201',
        prNumber: 202, prUrl: 'https://github.com/org/repo/pull/202', headSha: 'a'.repeat(40), headRef: 'feat/p1',
        roundsUsed: 1, openFindings: 1, checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null,
        assignedAt: null, attempts: 1, retryGuidance: null, closedPrs: [], updatedAt: '2026-12-10T11:58:00.000Z',
      },
      {
        pieceId: 'p2', ordinal: 2, title: 'Filed impl deactivated', scope: 's2', acceptanceChecks: [], dependsOn: [],
        state: 'filed', blocker: null, issueNumber: 203, issueId: 'I_203', issueUrl: 'https://github.com/org/repo/issues/203',
        prNumber: null, prUrl: null, headSha: null, headRef: null,
        roundsUsed: 0, openFindings: null, checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null,
        assignedAt: null, attempts: 1, retryGuidance: null, closedPrs: [], updatedAt: '2026-12-10T11:58:00.000Z',
      },
      {
        pieceId: 'p3', ordinal: 3, title: 'Filed rev deactivated', scope: 's3', acceptanceChecks: [], dependsOn: [],
        state: 'filed', blocker: null, issueNumber: 204, issueId: 'I_204', issueUrl: 'https://github.com/org/repo/issues/204',
        prNumber: null, prUrl: null, headSha: null, headRef: null,
        roundsUsed: 0, openFindings: null, checks: null, checksPassed: null, checksTotal: null, checksWaitStartedAt: null,
        assignedAt: null, attempts: 1, retryGuidance: null, closedPrs: [], updatedAt: '2026-12-10T11:58:00.000Z',
      },
    ],
    sessions: [
      {
        id: 'sess-p2-fm-impl', pieceId: 'p2', role: 'implementer', workMode: 'factory_managed',
        model: 'gpt-5', reasoningEffort: null, sessionId: 'sdk-p2', sessionUrl: null, headSha: null,
        pendingTurnId: null, providerState: 'in_progress', observedAt: '2026-12-10T11:58:00.000Z',
        active: true, usageSource: null, usage: null, createdAt: '2026-12-10T11:50:00.000Z', updatedAt: '2026-12-10T11:58:00.000Z',
      },
      {
        id: 'sess-p3-fm-rev', pieceId: 'p3', role: 'reviewer', workMode: 'factory_managed',
        model: 'claude-sonnet-4', reasoningEffort: null, sessionId: 'sdk-p3', sessionUrl: null, headSha: null,
        pendingTurnId: null, providerState: 'in_progress', observedAt: '2026-12-10T11:58:00.000Z',
        active: true, usageSource: null, usage: null, createdAt: '2026-12-10T11:50:00.000Z', updatedAt: '2026-12-10T11:58:00.000Z',
      },
      {
        id: 'sess-inactive-keep', pieceId: 'p1', role: 'reviewer', workMode: 'github_managed',
        model: 'claude-sonnet-4', reasoningEffort: null, sessionId: 'gh-p1', sessionUrl: null, headSha: null,
        pendingTurnId: null, providerState: 'in_progress', observedAt: '2026-12-10T11:58:00.000Z',
        active: true, usageSource: null, usage: null, createdAt: '2026-12-10T11:50:00.000Z', updatedAt: '2026-12-10T11:58:00.000Z',
      },
    ],
    effects: [
      {
        id: 'eff-keep-confirmed', pieceId: 'p1', kind: 'post_comment', subject: 'comment:confirmed',
        state: 'confirmed', providerRef: 'IC_1', problemCode: null, attempts: 1,
        reservedAt: '2026-12-10T11:55:00.000Z', updatedAt: '2026-12-10T11:56:00.000Z',
      },
    ],
  });
  const fmEdgeSha = gitBlobSha(Buffer.from(JSON.stringify(fmEdgeSnap), 'utf8'));
  seedMirrored(fmEdgeId, 112, fmEdgeSha, { workMode: 'factory_managed', state: 'needs_attention', resumeState: 'resolving_conflicts' });
  remoteHandler = async () => ({ snapshot: fmEdgeSnap, blobSha: fmEdgeSha, headSha: '1'.repeat(40) });
  let committedFmEdge: ReturnType<typeof makeSnap> | null = null;
  commitHandler = async (input) => {
    committedFmEdge = input.snapshot as ReturnType<typeof makeSnap>;
    return { commitSha: 'e'.repeat(40), blobSha: gitBlobSha(input.bytes) };
  };
  await commands.takeover(alice, fmEdgeId, {
    requestId: 'req-fm-edge', expectedEpoch: 1, expectedBlobSha: fmEdgeSha, copilotAccountId: 'copilot', intent: 'resume',
  });
  const capturedFmEdge = committedFmEdge as ReturnType<typeof makeSnap> | null;
  expect(capturedFmEdge?.status.resumeState).toBe('resolving_conflicts');
  expect((capturedFmEdge?.pieces as Array<{ pieceId: string; blocker: string | null }>).map((p) => [p.pieceId, p.blocker])).toEqual([
    ['p1', 'implementer_failed'],
    ['p2', 'implementer_failed'],
    ['p3', 'reviewer_failed'],
  ]);
  expect((capturedFmEdge?.effects as Array<{ id: string; state: string }>)[0]?.state).toBe('confirmed');
  // Recheck on LOCAL_SESSION_TRANSFERRED with resumeState === 'resolving_conflicts' resumes directly to resolving_conflicts!
  commands.act(alice, fmEdgeId, { requestId: 'req-recheck-rc', action: 'recheck' });
  expect(store.run(fmEdgeId)).toMatchObject({ state: 'resolving_conflicts', attentionCode: null, resumeState: null });

  // Additional LOCAL_SESSION_TRANSFERRED recheck branches:
  // a) resumeState: 'waiting_for_merge' with unblocked pieces -> derives non-needs_attention state
  const fmDerivedRun = working(store);
  store.transition(fmDerivedRun, ['working'], 'needs_attention', { attentionCode: 'LOCAL_SESSION_TRANSFERRED' });
  db.prepare('UPDATE runs SET resume_state = ? WHERE id = ?').run('waiting_for_merge', fmDerivedRun);
  commands.act(alice, fmDerivedRun, { requestId: 'recheck-derived-1', action: 'recheck' });
  expect(store.run(fmDerivedRun)).toMatchObject({ state: 'working', attentionCode: null });

  // b) resumeState: null with pieces (blocked -> PIECES_BLOCKED; unblocked -> derived working)
  store.updatePiece(fmDerivedRun, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  store.updatePiece(fmDerivedRun, 'p2', { state: 'failed', blocker: 'implementer_failed' });
  store.transition(fmDerivedRun, ['working'], 'needs_attention', { attentionCode: 'LOCAL_SESSION_TRANSFERRED' });
  db.prepare('UPDATE runs SET resume_state = NULL WHERE id = ?').run(fmDerivedRun);
  commands.act(alice, fmDerivedRun, { requestId: 'recheck-null-rs-blocked', action: 'recheck' });
  expect(store.run(fmDerivedRun)).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECES_BLOCKED' });

  store.updatePiece(fmDerivedRun, 'p1', { state: 'filed', blocker: null });
  store.transition(fmDerivedRun, ['needs_attention'], 'needs_attention', { attentionCode: 'LOCAL_SESSION_TRANSFERRED' });
  db.prepare('UPDATE runs SET resume_state = NULL WHERE id = ?').run(fmDerivedRun);
  commands.act(alice, fmDerivedRun, { requestId: 'recheck-null-rs-ok', action: 'recheck' });
  expect(store.run(fmDerivedRun)).toMatchObject({ state: 'working', attentionCode: null });

  // c) resumeState: null with no pieces -> recheck succeeds as a clean no-op
  const fmNoPiecesRun = store.createRun(newRun(113));
  store.transition(fmNoPiecesRun, ['planning'], 'needs_attention', { attentionCode: 'LOCAL_SESSION_TRANSFERRED' });
  db.prepare('UPDATE runs SET resume_state = NULL WHERE id = ?').run(fmNoPiecesRun);
  commands.act(alice, fmNoPiecesRun, { requestId: 'recheck-null-no-pieces', action: 'recheck' });
  expect(store.run(fmNoPiecesRun)).toMatchObject({ state: 'needs_attention', attentionCode: 'LOCAL_SESSION_TRANSFERRED' });
});

it('pins loadouts on BYOC start, revokes leases on BYOC stop, and rebinds runner on RUNNER_LOST recheck', async () => {
  const { db, store, effects } = fixture();
  const runnerA = '11111111-1111-4111-8111-111111111111';
  const runnerB = '22222222-2222-4222-8222-222222222222';
  db.exec(`
    INSERT INTO runners (id,user_id,name,public_key,platform,arch,version,protocol_version,state,is_default,capacity,created_at,updated_at)
      VALUES ('${runnerA}','alice','box-a','pk-a','linux','x64','1.0.0',1,'paired',1,2,1,1),
             ('${runnerB}','alice','box-b','pk-b','linux','x64','1.0.0',1,'paired',0,2,1,1);
  `);
  const pinLoadout = vi.fn();
  const onStopByoc = vi.fn();
  let nextOnlineRunner: string | null = runnerB;
  const selectOnlineRunner = vi.fn(() => nextOnlineRunner);

  const byocCommands = createRunCommands({
    store,
    effects,
    capabilities: {
      admit: async () => newRun(77, { workMode: 'byoc', runnerId: runnerA }),
    } as unknown as RunCapabilities,
    access: () => 'valid',
    requestKey: new Uint8Array(32).fill(1),
    pinLoadout,
    onStopByoc,
    selectOnlineRunner,
  });

  const started = await byocCommands.start(alice, 'conn', {
    startRequestId: 'start-byoc-1',
    workItemKey: '77',
    copilotAccountId: 'copilot',
    workMode: 'byoc',
    runnerId: runnerA,
  });
  expect(pinLoadout).toHaveBeenCalledWith(alice, started.runId);
  expect(store.run(started.runId)!.runnerId).toBe(runnerA);

  const planner = store.addSession({
    runId: started.runId, pieceId: null, role: 'planner', workMode: 'byoc', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: null, pendingTurnId: 'planner_initial',
  });
  store.transition(started.runId, ['planning'], 'needs_recovery', { attentionCode: 'RUNNER_LOST', attentionNote: 'Lost' });

  // No online runner -> CAPABILITY_UNAVAILABLE
  nextOnlineRunner = null;
  expect(() => byocCommands.act(alice, started.runId, { requestId: 'recheck-none', action: 'recheck' }))
    .toThrow('CAPABILITY_UNAVAILABLE');

  // Rebind to runnerB -> updates runnerId, retires stale session, resumes to planning
  nextOnlineRunner = runnerB;
  byocCommands.act(alice, started.runId, { requestId: 'recheck-rebind', action: 'recheck' });
  expect(store.run(started.runId)).toMatchObject({ state: 'planning', runnerId: runnerB, attentionCode: null });
  expect(store.sessions(started.runId).find((s) => s.id === planner.id)!.active).toBe(false);

  // Stop triggers onStopByoc
  byocCommands.stop(alice, started.runId);
  expect(onStopByoc).toHaveBeenCalledWith(started.runId);
});

it('recovers BYOC RUNNER_LOST cleanly across working (implementing, revising, in_review) and resolving_conflicts phases', async () => {
  const { db, clock, store, effects } = fixture();
  clock.now = 5_000_000;
  const runnerA = '11111111-1111-4111-8111-111111111111';
  const runnerB = '22222222-2222-4222-8222-222222222222';
  db.exec(`
    INSERT INTO runners (id,user_id,name,public_key,platform,arch,version,protocol_version,state,is_default,capacity,created_at,updated_at)
      VALUES ('${runnerA}','alice','box-a','pk-a','linux','x64','1.0.0',1,'paired',1,2,1,1),
             ('${runnerB}','alice','box-b','pk-b','linux','x64','1.0.0',1,'paired',0,2,1,1);
  `);

  const byocCommands = createRunCommands({
    store,
    effects,
    capabilities: {} as RunCapabilities,
    access: () => 'valid',
    requestKey: new Uint8Array(32).fill(9),
    selectOnlineRunner: () => runnerB,
    now: () => clock.now,
  });

  // 1. working / implementing: resets piece to pending with blocker=null and decrements attempts (no double-counting)
  const implRunId = store.createRun(newRun(201, { workMode: 'byoc', runnerId: runnerA }));
  store.createPieces(implRunId, plan);
  store.transition(implRunId, ['planning'], 'working');
  store.updatePiece(implRunId, 'p1', { state: 'implementing', attempts: 1, blocker: 'agent_waiting' });
  const implSession = store.addSession({
    runId: implRunId, pieceId: 'p1', role: 'implementer', workMode: 'byoc', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: 'a'.repeat(40), pendingTurnId: 'implement_piece',
  });
  store.transition(implRunId, ['working'], 'needs_recovery', { attentionCode: 'RUNNER_LOST', attentionNote: 'Lost' });

  byocCommands.act(alice, implRunId, { requestId: 'recheck-byoc-impl', action: 'recheck' });
  expect(store.run(implRunId)).toMatchObject({ state: 'working', runnerId: runnerB, attentionCode: null, resumeState: null });
  expect(store.sessions(implRunId).find((s) => s.id === implSession.id)!.active).toBe(false);
  expect(store.pieces(implRunId).find((p) => p.pieceId === 'p1')).toMatchObject({
    state: 'pending',
    blocker: null,
    attempts: 0,
  });

  // 2. working / revising: resets piece back to in_review with blocker=null, resets followed_up round to posted (counted=false), decrements roundsUsed
  const revRunId = store.createRun(newRun(202, { workMode: 'byoc', runnerId: runnerA }));
  store.createPieces(revRunId, plan);
  store.transition(revRunId, ['planning'], 'working');
  const priorRevSess = store.addSession({
    runId: revRunId, pieceId: 'p1', role: 'reviewer', workMode: 'byoc', model: 'claude-sonnet-4',
    reasoningEffort: null, sessionId: null, headSha: 'a'.repeat(40), pendingTurnId: null,
  });
  store.updateSession(priorRevSess.id, { active: false });
  const r1 = store.addRound({ runId: revRunId, pieceId: 'p1', headSha: 'a'.repeat(40), reviewerSession: priorRevSess.id });
  store.updateRound(revRunId, 'p1', r1.attempt, {
    state: 'followed_up',
    counted: true,
    verdict: { verdict: 'changes_requested', findings: [] },
  });
  store.updatePiece(revRunId, 'p1', { state: 'revising', roundsUsed: 1, blocker: 'agent_waiting' });
  const fixSession = store.addSession({
    runId: revRunId, pieceId: 'p1', role: 'implementer', workMode: 'byoc', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: 'a'.repeat(40), pendingTurnId: 'fix_piece',
  });
  store.transition(revRunId, ['working'], 'needs_recovery', { attentionCode: 'RUNNER_LOST', attentionNote: 'Lost' });

  byocCommands.act(alice, revRunId, { requestId: 'recheck-byoc-revise', action: 'recheck' });
  expect(store.run(revRunId)).toMatchObject({ state: 'working', runnerId: runnerB, attentionCode: null });
  expect(store.sessions(revRunId).find((s) => s.id === fixSession.id)!.active).toBe(false);
  expect(store.pieces(revRunId).find((p) => p.pieceId === 'p1')).toMatchObject({
    state: 'in_review',
    blocker: null,
    roundsUsed: 0,
  });
  expect(store.rounds(revRunId, 'p1')[0]).toMatchObject({ state: 'posted', counted: false });

  // 3. working / in_review: marks reviewing round discarded and clears blocker
  const inReviewRunId = store.createRun(newRun(203, { workMode: 'byoc', runnerId: runnerA }));
  store.createPieces(inReviewRunId, plan);
  store.transition(inReviewRunId, ['planning'], 'working');
  store.updatePiece(inReviewRunId, 'p1', { state: 'in_review', blocker: 'agent_waiting' });
  const reviewerSession = store.addSession({
    runId: inReviewRunId, pieceId: 'p1', role: 'reviewer', workMode: 'byoc', model: 'claude-sonnet-4',
    reasoningEffort: null, sessionId: null, headSha: 'a'.repeat(40), pendingTurnId: 'review_piece',
  });
  store.addRound({ runId: inReviewRunId, pieceId: 'p1', headSha: 'a'.repeat(40), reviewerSession: reviewerSession.id });
  store.transition(inReviewRunId, ['working'], 'needs_recovery', { attentionCode: 'RUNNER_LOST', attentionNote: 'Lost' });

  byocCommands.act(alice, inReviewRunId, { requestId: 'recheck-byoc-in-review', action: 'recheck' });
  expect(store.run(inReviewRunId)).toMatchObject({ state: 'working', runnerId: runnerB, attentionCode: null });
  expect(store.sessions(inReviewRunId).find((s) => s.id === reviewerSession.id)!.active).toBe(false);
  expect(store.pieces(inReviewRunId).find((p) => p.pieceId === 'p1')).toMatchObject({
    state: 'in_review',
    blocker: null,
  });
  expect(store.rounds(inReviewRunId, 'p1')[0]).toMatchObject({ state: 'discarded' });

  // 4. resolving_conflicts: concludes running conflict attempt as failed (RUNNER_LOST) and refreshes elapsed deadlineAt
  const conflictRunId = store.createRun(newRun(204, { workMode: 'byoc', runnerId: runnerA }));
  store.setPull(conflictRunId, { number: 88, url: 'https://github.com/org/repo/pull/88', headSha: 'b'.repeat(40) });
  store.transition(conflictRunId, ['planning'], 'resolving_conflicts');
  store.startConflictStage(conflictRunId, 'b'.repeat(40));
  const cAttempt = store.addConflictAttempt({
    runId: conflictRunId,
    trigger: 'automatic',
    guidance: null,
    mergerModel: 'gpt-5',
    expectedBaseSha: 'c'.repeat(40),
    expectedHeadSha: 'b'.repeat(40),
  });
  store.updateConflictAttempt(conflictRunId, cAttempt.attempt, { state: 'running' });
  store.updateConflictStage(conflictRunId, { attempts: 1 });
  const resolverSession = store.addSession({
    runId: conflictRunId, pieceId: null, role: 'resolver', workMode: 'byoc', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: 'b'.repeat(40), pendingTurnId: 'resolve_conflicts',
  });
  store.transition(conflictRunId, ['resolving_conflicts'], 'needs_recovery', { attentionCode: 'RUNNER_LOST', attentionNote: 'Lost' });

  // Advance clock past the original conflict stage deadline so recheck must refresh it.
  clock.now += runLimits.conflictStageMs + 60_000;
  byocCommands.act(alice, conflictRunId, { requestId: 'recheck-byoc-conflicts', action: 'recheck' });
  expect(store.run(conflictRunId)).toMatchObject({ state: 'resolving_conflicts', runnerId: runnerB, attentionCode: null });
  expect(store.sessions(conflictRunId).find((s) => s.id === resolverSession.id)!.active).toBe(false);
  expect(store.conflictAttempts(conflictRunId)[0]).toMatchObject({
    state: 'completed',
    outcome: 'failed',
    problemCode: 'RUNNER_LOST',
  });
  expect(store.conflictStage(conflictRunId)!.attempts).toBe(0);
  expect(store.conflictStage(conflictRunId)!.deadlineAt).toBe(clock.now + runLimits.conflictStageMs);

  // 5. resolving_conflicts on the final automatic attempt (attempts === maxAttempts):
  //    recheck decrements attempts so the interrupted final attempt is not exhausted.
  const finalConflictRunId = store.createRun(newRun(205, { workMode: 'byoc', runnerId: runnerA }));
  store.setPull(finalConflictRunId, { number: 89, url: 'https://github.com/org/repo/pull/89', headSha: 'd'.repeat(40) });
  store.transition(finalConflictRunId, ['planning'], 'resolving_conflicts');
  const finalStage = store.startConflictStage(finalConflictRunId, 'd'.repeat(40));
  const finalAttempt = store.addConflictAttempt({
    runId: finalConflictRunId,
    trigger: 'automatic',
    guidance: null,
    mergerModel: 'gpt-5',
    expectedBaseSha: 'e'.repeat(40),
    expectedHeadSha: 'd'.repeat(40),
  });
  store.updateConflictAttempt(finalConflictRunId, finalAttempt.attempt, { state: 'running' });
  store.updateConflictStage(finalConflictRunId, { attempts: finalStage.maxAttempts });
  store.transition(finalConflictRunId, ['resolving_conflicts'], 'needs_recovery', {
    attentionCode: 'RUNNER_LOST',
    attentionNote: 'Lost on final attempt',
  });

  byocCommands.act(alice, finalConflictRunId, { requestId: 'recheck-byoc-conflicts-final', action: 'recheck' });
  expect(store.run(finalConflictRunId)).toMatchObject({ state: 'resolving_conflicts', runnerId: runnerB, attentionCode: null });
  expect(store.conflictAttempts(finalConflictRunId)[0]).toMatchObject({
    state: 'completed',
    outcome: 'failed',
    problemCode: 'RUNNER_LOST',
  });
  expect(store.conflictStage(finalConflictRunId)!.attempts).toBe(finalStage.maxAttempts - 1);

  // 6. resolving_conflicts on an owner-triggered attempt:
  //    recheck resets the owner attempt back to 'requested' and decrements stage.attempts so byocConflicts retries it.
  const ownerConflictRunId = store.createRun(newRun(206, { workMode: 'byoc', runnerId: runnerA }));
  store.setPull(ownerConflictRunId, { number: 90, url: 'https://github.com/org/repo/pull/90', headSha: 'f'.repeat(40) });
  store.transition(ownerConflictRunId, ['planning'], 'resolving_conflicts');
  const ownerStage = store.startConflictStage(ownerConflictRunId, 'f'.repeat(40));
  const ownerAttempt = store.addConflictAttempt({
    runId: ownerConflictRunId,
    trigger: 'owner',
    guidance: 'Keep both handlers.',
    mergerModel: 'gpt-5',
    expectedBaseSha: '1'.repeat(40),
    expectedHeadSha: 'f'.repeat(40),
  });
  store.updateConflictAttempt(ownerConflictRunId, ownerAttempt.attempt, { state: 'running' });
  store.updateConflictStage(ownerConflictRunId, { attempts: ownerStage.maxAttempts });
  store.transition(ownerConflictRunId, ['resolving_conflicts'], 'needs_recovery', {
    attentionCode: 'RUNNER_LOST',
    attentionNote: 'Lost during owner retry',
  });

  byocCommands.act(alice, ownerConflictRunId, { requestId: 'recheck-byoc-conflicts-owner', action: 'recheck' });
  expect(store.run(ownerConflictRunId)).toMatchObject({ state: 'resolving_conflicts', runnerId: runnerB, attentionCode: null });
  expect(store.conflictAttempts(ownerConflictRunId)[0]).toMatchObject({
    trigger: 'owner',
    guidance: 'Keep both handlers.',
    state: 'requested',
    outcome: null,
    problemCode: null,
    problemNote: null,
  });
  expect(store.conflictStage(ownerConflictRunId)!.attempts).toBe(ownerStage.maxAttempts - 1);
});

it('immediately finalizes activity and mirrors state event on plan reject', () => {
  const { store, effects, clock } = fixture();
  const bus = createActivityEventBus();
  const activityIngest = createActivityIngest({ store, bus, now: () => clock.now });
  const capabilities: RunCapabilities = {
    options: () => Promise.reject(new Error('unused')),
    admit: () => Promise.reject(new Error('unused')),
    offered: () => true,
  };
  const commands = createRunCommands({
    store,
    effects,
    capabilities,
    activityIngest,
    access: () => 'valid',
    requestKey,
    now: () => clock.now,
  });

  const { runId } = awaiting(store);
  const messages: ActivityStreamMessage[] = [];
  const unsub = bus.subscribe(runId, (m) => messages.push(m));

  clock.now += 500;
  commands.decide(alice, runId, { requestId: 'rej-fin-1', revision: 1, decision: 'reject' });
  unsub();

  expect(store.run(runId)).toMatchObject({ state: 'rejected', activityFinalizedAt: clock.now });
  expect(store.activityEvents(runId, { minLevel: 'info' }).some((e) => e.sdkType === 'engine.state_changed')).toBe(true);
  expect(messages.at(-1)).toEqual({ type: 'done', runId, state: 'rejected', finalized: true });
});

it('resumes a factory_managed run held on WORKSPACE_ERROR via recheck or retryPlanning', () => {
  const { db, store, commands } = fixture();
  const runId = working(store);
  store.block(runId, 'needs_attention', 'WORKSPACE_ERROR', 'Local workspace git clean failed.');
  expect(store.run(runId)).toMatchObject({
    state: 'needs_attention',
    resumeState: 'working',
    attentionCode: 'WORKSPACE_ERROR',
  });

  commands.act(alice, runId, { requestId: 'ws-recheck-1', action: 'recheck' });
  expect(store.run(runId)).toMatchObject({
    state: 'working',
    resumeState: null,
    attentionCode: null,
    attentionNote: null,
  });

  // Fallback when resumeState is null but pieces exist derives working state
  store.transition(runId, ['working'], 'needs_attention', {
    attentionCode: 'WORKSPACE_ERROR',
    attentionNote: 'Locked file',
  });
  db.prepare('UPDATE runs SET resume_state = NULL WHERE id = ?').run(runId);
  commands.act(alice, runId, { requestId: 'ws-recheck-2', action: 'recheck' });
  expect(store.run(runId)).toMatchObject({ state: 'working', attentionCode: null });

  // Blocked pieces derive PIECES_BLOCKED
  store.updatePiece(runId, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  store.updatePiece(runId, 'p2', { state: 'failed', blocker: 'implementer_failed' });
  store.transition(runId, ['working'], 'needs_attention', { attentionCode: 'WORKSPACE_ERROR' });
  db.prepare('UPDATE runs SET resume_state = NULL WHERE id = ?').run(runId);
  commands.act(alice, runId, { requestId: 'ws-recheck-3', action: 'recheck' });
  expect(store.run(runId)).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECES_BLOCKED' });

  // Planning-phase WORKSPACE_ERROR resumes via retry_planning
  const planWsRun = store.createRun(newRun(912, { workMode: 'factory_managed' }));
  store.block(planWsRun, 'needs_attention', 'WORKSPACE_ERROR', 'Workspace validation failed.');
  commands.act(alice, planWsRun, { requestId: 'ws-retry-plan-1', action: 'retry_planning' });
  expect(store.run(planWsRun)).toMatchObject({ state: 'planning', attentionCode: null, attentionNote: null });
});
