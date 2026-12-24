import type SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import type { EffectKind } from '../types.js';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from './run-effects.js';
import { createRunStore, type NewRun } from './store.js';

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
  const db = openMigratedTestDb();
  databases.push(db);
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
  const input = { runId, pieceId: 'p1', kind: 'post_comment', subject: 'comment:p1', generation: 1 } as const;
  const reserved = effects.reserve(input);
  expect(reserved).toEqual({
    id: expect.stringMatching(/^[0-9a-f-]{36}$/), runId, pieceId: 'p1', kind: 'post_comment', subject: 'comment:p1',
    state: 'reserved', providerRef: null, problemCode: null, connectionGeneration: 1, attempts: 0, reservedAt: 1_000, updatedAt: 1_000,
  });
  clock.now = 2_000;
  const begun = effects.begin(reserved.id);
  expect(effects.reserve({ ...input, pieceId: 'p2', generation: 2 })).toEqual(begun);
  expect(effects.reserve({ ...input, subject: 'comment:p2' }).id).not.toBe(reserved.id);
  expect(effects.reserve({ ...input, kind: 'assign_copilot' }).id).not.toBe(reserved.id);
  expect(effects.find(runId, 'post_comment', 'comment:p1')).toEqual(begun);
  expect(effects.find(runId, 'post_comment', 'comment:p3')).toBeUndefined();
});

it('never takes a confirmed write back', () => {
  const { db, effects, reserve } = fixture();
  const id = reserve('comment:plan');
  effects.begin(id);
  effects.confirm(id, 'IC_1');
  expect(() => db.prepare("UPDATE run_effects SET state='failed',provider_ref=NULL WHERE id=?").run(id)).toThrow('a confirmed write is final');
  expect(db.prepare("UPDATE run_effects SET state='confirmed',updated_at=2 WHERE id=?").run(id).changes).toBe(1);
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
    const id = reserve(subject, 'post_comment', run);
    effects.begin(id);
    return id;
  };
  begun('comment:p1');
  const foreign = begun('comment:p1', otherRunId);
  effects.confirm(begun('comment:p2'), 'IC_58');
  reserve('comment:p3');

  clock.now = 5_000;
  const restarted = createRunEffects(db, () => clock.now);
  expect(restarted.recoverInterrupted()).toBe(2);
  expect(restarted.recoverInterrupted()).toBe(0);
  const states = (run: string) => db.prepare<[string], { subject: string; state: string; updated_at: number }>(
    'SELECT subject,state,updated_at FROM run_effects WHERE run_id=? ORDER BY subject').all(run);
  expect(states(runId)).toEqual([
    { subject: 'comment:p1', state: 'uncertain', updated_at: 5_000 },
    { subject: 'comment:p2', state: 'confirmed', updated_at: 1_000 },
    { subject: 'comment:p3', state: 'reserved', updated_at: 1_000 },
  ]);
  expect(restarted.unsettled(otherRunId).map(({ id, state }) => [id, state])).toEqual([[foreign, 'uncertain']]);
});

it('releases an effect proven absent', () => {
  const { effects, runId, reserve } = fixture();
  const id = reserve('comment:p1');
  const current = () => effects.find(runId, 'post_comment', 'comment:p1');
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
  effects.confirm(id, 'IC_57');
  effects.release(id);
  expect(current()).toMatchObject({ state: 'confirmed', providerRef: 'IC_57', attempts: 3 });
});

it('defers an attempt in flight without counting it', () => {
  const { effects, runId, reserve, clock } = fixture();
  const id = reserve('comment:p1');
  const current = () => effects.find(runId, 'post_comment', 'comment:p1');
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
});

it('lists all effects for a run in reservation order', () => {
  const { effects, runId, otherRunId, reserve, clock } = fixture();
  const confirmed = reserve('a');
  effects.begin(confirmed);
  effects.confirm(confirmed, 'IC_1');
  clock.now = 2_000;
  const reserved = reserve('b');
  clock.now = 3_000;
  const uncertain = reserve('c');
  effects.begin(uncertain);
  effects.uncertain(uncertain, 'PROVIDER_ERROR');
  reserve('other', 'post_comment', otherRunId);

  expect(effects.all(runId).map(({ id, state }) => [id, state])).toEqual([
    [confirmed, 'confirmed'],
    [reserved, 'reserved'],
    [uncertain, 'uncertain'],
  ]);
});

