import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import type { EffectKind } from '../runs/types.js';
import { migrate } from './migrations.js';
import { createRunEffects } from './run-effects.js';
import { createRunStore, type NewRun } from './run-store.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const newRun = (issue: number): NewRun => ({
  requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
  copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
  requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issue), parentIssueNumber: issue, title: 'Fix pagination',
  issueUrl: `https://github.com/org/repo/issues/${issue}`, workMode: 'factory_managed', planner: { model: 'gpt-5', reasoningEffort: null },
  implementer: { model: 'gpt-5', reasoningEffort: null }, reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
  merger: { model: 'gpt-5', reasoningEffort: null },
});

function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
  `);
  const clock = { now: 1_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const runId = store.createRun(newRun(42));
  const reserve = (subject: string, kind: EffectKind = 'post_comment', run = runId) =>
    effects.reserve({ runId: run, pieceId: null, kind, subject, generation: 1 }).id;
  return { db, clock, effects, runId, otherRunId: store.createRun(newRun(43)), reserve };
}

it('reserve is idempotent per subject', () => {
  const { effects, runId, clock } = fixture();
  const input = { runId, pieceId: 'p1', kind: 'create_issue', subject: 'issue:p1', generation: 1 } as const;
  const reserved = effects.reserve(input);
  expect(reserved).toEqual({
    id: expect.stringMatching(/^[0-9a-f-]{36}$/), runId, pieceId: 'p1', kind: 'create_issue', subject: 'issue:p1',
    state: 'reserved', providerRef: null, problemCode: null, connectionGeneration: 1, attempts: 0, reservedAt: 1_000, updatedAt: 1_000,
  });
  clock.now = 2_000;
  const begun = effects.begin(reserved.id);
  expect(effects.reserve({ ...input, pieceId: 'p2', generation: 2 })).toEqual(begun);
  expect(effects.reserve({ ...input, subject: 'issue:p2' }).id).not.toBe(reserved.id);
  expect(effects.reserve({ ...input, kind: 'link_sub_issue' }).id).not.toBe(reserved.id);
  expect(effects.find(runId, 'create_issue', 'issue:p1')).toEqual(begun);
  expect(effects.find(runId, 'create_issue', 'issue:p3')).toBeUndefined();
});

it('begins only from reserved', () => {
  const { effects, runId, reserve, clock } = fixture();
  const id = reserve('comment:plan');
  clock.now = 2_000;
  expect(effects.begin(id)).toMatchObject({ id, state: 'in_flight', attempts: 1, updatedAt: 2_000 });
  expect(effects.begin(id)).toBeUndefined();
  effects.confirm(id, 'IC_1');
  effects.confirm(id, 'IC_2');
  expect(effects.begin(id)).toBeUndefined();
  expect(effects.begin('missing')).toBeUndefined();
  expect(effects.find(runId, 'post_comment', 'comment:plan')).toMatchObject({ state: 'confirmed', providerRef: 'IC_1', attempts: 1 });
});

it('turns in-flight effects uncertain after a restart', () => {
  const { db, effects, runId, otherRunId, reserve, clock } = fixture();
  const begun = (subject: string, run = runId) => {
    const id = reserve(subject, 'create_issue', run);
    effects.begin(id);
    return id;
  };
  begun('issue:p1');
  const foreign = begun('issue:p1', otherRunId);
  effects.confirm(begun('issue:p2'), 'I_2#58');
  reserve('issue:p3', 'create_issue');

  clock.now = 5_000;
  const restarted = createRunEffects(db, () => clock.now);
  expect(restarted.recoverInterrupted()).toBe(2);
  expect(restarted.recoverInterrupted()).toBe(0);
  const states = (run: string) => db.prepare<[string], { subject: string; state: string; updated_at: number }>(
    'SELECT subject,state,updated_at FROM run_effects WHERE run_id=? ORDER BY subject').all(run);
  expect(states(runId)).toEqual([
    { subject: 'issue:p1', state: 'uncertain', updated_at: 5_000 },
    { subject: 'issue:p2', state: 'confirmed', updated_at: 1_000 },
    { subject: 'issue:p3', state: 'reserved', updated_at: 1_000 },
  ]);
  expect(restarted.unsettled(otherRunId).map(({ id, state }) => [id, state])).toEqual([[foreign, 'uncertain']]);
});

it('releases an effect proven absent', () => {
  const { effects, runId, reserve } = fixture();
  const id = reserve('issue:p1', 'create_issue');
  const current = () => effects.find(runId, 'create_issue', 'issue:p1');
  effects.begin(id);
  effects.uncertain(id, 'PROVIDER_ERROR');
  effects.fail(id, 'ACCESS_DENIED');
  effects.uncertain(id, 'TEMPORARILY_UNAVAILABLE');
  expect(current()).toMatchObject({ state: 'uncertain', problemCode: 'PROVIDER_ERROR' });

  effects.release(id);
  expect(current()).toMatchObject({ state: 'reserved', problemCode: null, attempts: 1 });
  expect(effects.begin(id)).toMatchObject({ state: 'in_flight', attempts: 2 });
  effects.fail(id, 'ACCESS_DENIED');
  expect(current()).toMatchObject({ state: 'failed', problemCode: 'ACCESS_DENIED' });
  effects.release(id);
  effects.release(id);
  expect(current()).toMatchObject({ state: 'reserved', problemCode: null });

  effects.begin(id);
  effects.confirm(id, 'I_1#57');
  effects.release(id);
  expect(current()).toMatchObject({ state: 'confirmed', providerRef: 'I_1#57', attempts: 3 });
});

it('defers an attempt in flight without counting it', () => {
  const { effects, runId, reserve, clock } = fixture();
  const id = reserve('issue:p1', 'create_issue');
  const current = () => effects.find(runId, 'create_issue', 'issue:p1');
  effects.begin(id);
  clock.now = 2_000;
  effects.defer(id);
  expect(current()).toMatchObject({ state: 'reserved', problemCode: null, attempts: 0, updatedAt: 2_000 });
  effects.defer(id);
  expect(current()).toMatchObject({ state: 'reserved', attempts: 0 });

  effects.begin(id);
  effects.uncertain(id, 'PROVIDER_ERROR');
  effects.defer(id);
  expect(current()).toMatchObject({ state: 'uncertain', attempts: 1 });
});

it('abandons only an effect whose outcome is still unknown', () => {
  const { effects, runId, reserve, clock } = fixture();
  const current = (subject: string) => effects.find(runId, 'post_comment', subject);
  const inFlight = reserve('in-flight');
  effects.begin(inFlight);
  const uncertain = reserve('uncertain');
  effects.begin(uncertain);
  effects.uncertain(uncertain, 'TEMPORARILY_UNAVAILABLE');
  const confirmed = reserve('confirmed');
  effects.begin(confirmed);
  effects.confirm(confirmed, 'IC_1');
  const reserved = reserve('reserved');

  clock.now = 2_000;
  for (const id of [inFlight, uncertain, confirmed, reserved]) effects.abandon(id, 'PROVIDER_ERROR');
  expect(current('in-flight')).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR', updatedAt: 2_000 });
  expect(current('uncertain')).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR', updatedAt: 2_000 });
  expect(current('confirmed')).toMatchObject({ state: 'confirmed', providerRef: 'IC_1', updatedAt: 1_000 });
  expect(current('reserved')).toMatchObject({ state: 'reserved', problemCode: null, updatedAt: 1_000 });
  expect(effects.begin(uncertain)).toBeUndefined();
});

it('lists unsettled effects', () => {
  const { effects, runId, otherRunId, reserve } = fixture();
  const begun = (subject: string, run = runId) => {
    const id = reserve(subject, 'post_comment', run);
    effects.begin(id);
    return id;
  };
  const inFlight = begun('a');
  const uncertain = begun('b');
  effects.uncertain(uncertain, 'PROVIDER_ERROR');
  const failed = begun('c');
  effects.fail(failed, 'ACCESS_DENIED');
  effects.confirm(begun('d'), 'IC_d');
  reserve('e');
  begun('a', otherRunId);

  expect(effects.unsettled(runId).map(({ id, state }) => [id, state])).toEqual([
    [inFlight, 'in_flight'], [uncertain, 'uncertain'], [failed, 'failed'],
  ]);
  effects.confirm(uncertain, 'IC_b');
  expect(effects.unsettled(runId).map(({ id }) => id)).toEqual([inFlight, failed]);
  expect(effects.find(runId, 'post_comment', 'b')).toMatchObject({ state: 'confirmed', providerRef: 'IC_b', problemCode: null });
});

<<<<<<< HEAD
it('lists prior merge and ready attempts that may conflict with stop cleanup', () => {
  const { effects, runId, otherRunId, reserve } = fixture();
  const inFlight = reserve('merge:1', 'merge_pull');
  effects.begin(inFlight);
  const released = reserve('ready:2', 'mark_ready');
  effects.begin(released);
  effects.uncertain(released, 'PROVIDER_ERROR');
  effects.release(released);
  const abandoned = reserve('merge:3', 'merge_pull');
  effects.begin(abandoned);
  effects.abandon(abandoned, 'PROVIDER_ERROR');
  const refused = reserve('merge:4', 'merge_pull');
  effects.begin(refused);
  effects.fail(refused, 'ACCESS_DENIED');
  const deferred = reserve('ready:5', 'mark_ready');
  effects.begin(deferred);
  effects.defer(deferred);
  const confirmed = reserve('merge:6', 'merge_pull');
  effects.begin(confirmed);
  effects.confirm(confirmed, 'merged');
  const retried = reserve('merge:8', 'merge_pull');
  effects.begin(retried);
  effects.uncertain(retried, 'PROVIDER_ERROR');
  effects.release(retried);
  effects.begin(retried);
  effects.fail(retried, 'ACCESS_DENIED');
  const retriedReady = reserve('ready:9', 'mark_ready');
  effects.begin(retriedReady);
  effects.uncertain(retriedReady, 'PROVIDER_ERROR');
  effects.release(retriedReady);
  effects.begin(retriedReady);
  effects.confirm(retriedReady, 'ready');
  const unrelated = reserve('comment:1', 'post_comment');
  effects.begin(unrelated);
  const foreign = reserve('merge:7', 'merge_pull', otherRunId);
  effects.begin(foreign);
  expect(effects.stopConflicts(runId).map(({ id }) => id)).toEqual([inFlight, released, abandoned, retried, retriedReady]);
=======
it('counts effects by subject prefix scoped to one run and kind', () => {
  const { effects, runId, otherRunId, reserve } = fixture();
  reserve('mention:visual-evidence:43:1');
  reserve('mention:visual-evidence:43:2');
  reserve('mention:visual-evidence:44:1');
  reserve('mention:visual-evidence:43:1', 'post_comment', otherRunId);
  reserve('mention:visual-evidence:43:1', 'assign_copilot', runId);

  expect(effects.countByPrefix(runId, 'post_comment', 'mention:visual-evidence:43:')).toBe(2);
  expect(effects.countByPrefix(runId, 'post_comment', 'mention:visual-evidence:44:')).toBe(1);
  expect(effects.countByPrefix(runId, 'post_comment', 'mention:visual-evidence:99:')).toBe(0);
>>>>>>> d1dfc323c19f31f9f27232a413ab4c8a6eb01b1a
});
