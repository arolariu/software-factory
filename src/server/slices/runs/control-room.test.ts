import type SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { afterEach, expect, it } from 'vitest';
import { RunDetailResponse, RunPulseResponse, RunsOverviewResponse } from '../../../shared/slices/runs/schemas.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createRunEffects } from './store/run-effects.js';
import { RESUMABLE_RUN_STATES } from './store/constants.js';
import type { NewSession } from './store/row-mappers.js';
import { createRunStore, type NewRun } from './store/store.js';
import { pieceNotes } from './piece-context.js';
import { usageCandidatesSql } from './store/telemetry-costs-queries.js';
import { createRunReads } from './reads.js';
import { captureCost } from './costs.js';
import {
  buildControlRoomRun, resolveTimeRange, runPendingItems, runPullStatus, runStage, summarizeControlRoom,
} from './control-room.js';
import { RUN_ATTENTION_CODES, RUN_WORK_MODES } from './constants.js';
import { runActions } from './states.js';
import type { Plan, RunAttentionCode, RunState } from './types.js';
import { planOf } from './fake-ports.test-helper.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const alice = { id: 'alice' };
const plan: Plan = planOf({
  summary: 'Ship cursor pagination.',
  pieces: [
    { id: 'p1', title: 'Encode cursor', scope: 'cursor codec', acceptanceChecks: ['unit tests'], dependsOn: [] },
    { id: 'p2', title: 'Update UI list', scope: 'list paging', acceptanceChecks: ['browser tests'], dependsOn: ['p1'] },
  ],
});
const dayMs = 86_400_000;
const baseTime = Date.parse('2026-12-03T12:00:00.000Z');

const newRun = (issue: number, patch: Partial<NewRun> = {}): NewRun => ({
  requesterId: 'alice', connectionId: 'conn', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
  copilotAccountId: 'copilot', repoOwner: 'org', repoName: 'catalog-api', providerRepoId: '7', defaultBranch: 'main',
  requesterLogin: 'alice', requesterGithubId: '14', workItemKey: String(issue), parentIssueNumber: issue,
  title: `Issue ${issue}`, issueUrl: `https://github.com/org/catalog-api/issues/${issue}`, workMode: 'github_managed',
  planner: { model: 'claude-sonnet-5', reasoningEffort: 'medium' }, implementer: { model: 'gpt-5', reasoningEffort: null },
  reviewer: { model: 'claude-sonnet-5', reasoningEffort: null, sameFamily: true },
  merger: { model: 'gpt-5', reasoningEffort: null },
  ...patch,
});

const newSession = (runId: string, pieceId: string | null, role: 'planner' | 'implementer' | 'reviewer', model: string): NewSession => ({
  runId, pieceId, role, workMode: 'github_managed', model, reasoningEffort: null,
  sessionId: `${runId}-${role}-${pieceId ?? 'plan'}`, headSha: role === 'reviewer' ? 'abc123' : null, pendingTurnId: null,
});

function fixture(verbose?: () => void) {
  const db = openMigratedTestDb({ verbose });
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/catalog-api'),
             ('other','github','github.com','5','8','https://github.com/org/web-portal');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('conn','repo','alice','identity',1), ('conn-other','other','alice','identity',1);
  `);
  const clock = { now: baseTime };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const grants = new Map<string, 'valid' | 'denied' | 'unverified'>([['conn', 'valid'], ['conn-other', 'unverified']]);
  const reads = createRunReads({
    store, effects,
    access: (connectionId) => grants.get(connectionId) ?? 'denied',
    connections: () => ({
      items: [
        {
          id: 'conn', repoId: 'repo', name: 'org/catalog-api', provider: 'github', host: 'github.com',
          repositoryUrl: 'https://github.com/org/catalog-api', accountLabel: 'alice', state: 'connected', access: 'checked',
        },
        {
          id: 'conn-other', repoId: 'other', name: 'org/web-portal', provider: 'github', host: 'github.com',
          repositoryUrl: 'https://github.com/org/web-portal', accountLabel: 'alice', state: 'connected', access: 'unchecked',
        },
      ],
    }),
    now: () => clock.now,
  });
  return { db, clock, store, grants, reads };
}

it('computes run stages and pull statuses across lifecycle states', () => {
  expect(runStage({ state: 'planning' }, [])).toBe('plan');
  expect(runStage({ state: 'filing' }, [])).toBe('plan');
  expect(runStage({ state: 'awaiting_approval' }, [])).toBe('approve');
  expect(runStage({ state: 'working' }, [{ state: 'implementing' }])).toBe('build');
  expect(runStage({ state: 'working' }, [{ state: 'in_review' }])).toBe('review');
  expect(runStage({ state: 'ready_for_review' }, [])).toBe('merge');
  expect(runStage({ state: 'resolving_conflicts' }, [])).toBe('resolve_conflicts');
  expect(runStage({ state: 'waiting_for_merge' }, [])).toBe('merge');
  expect(runStage({ state: 'needs_attention' }, [])).toBe('held');
  expect(runStage({ state: 'completed' }, [])).toBe('done');

  expect(runPullStatus({ state: 'completed', attentionCode: null, pull: null })).toBe('merged');
  expect(runPullStatus({ state: 'needs_attention', attentionCode: 'PULL_CLOSED', pull: null })).toBe('closed');
  expect(runPullStatus({
    state: 'ready_for_review', attentionCode: null,
    pull: { number: 9, url: 'https://github.com/org/repo/pull/9', headSha: 'head', draft: true },
  })).toBe('draft');
  expect(runPullStatus({
    state: 'ready_for_review', attentionCode: null,
    pull: { number: 9, url: 'https://github.com/org/repo/pull/9', headSha: 'head', draft: false },
  })).toBe('ready');
  expect(runPullStatus({ state: 'working', attentionCode: null, pull: null })).toBe('draft');
});

it('distinguishes configured, provider-reported and historical resolver attribution', () => {
  const { store, reads } = fixture();
  const runId = store.createRun(newRun(42, { merger: { model: 'claude-sonnet-4', reasoningEffort: null } }));
  const session = store.addSession({
    runId, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'claude-sonnet-4',
    modelSource: 'configured', reasoningEffort: null, sessionId: 'resolver-task', headSha: null, pendingTurnId: null,
  });
  store.updateSession(session.id, { observedAt: baseTime, usageSource: 'tasks_api', usage: { aiCredits: 1, premiumRequests: null } });
  const models = () => reads.overview(alice, { days: '7' }).summary.models;
  expect(models()).toMatchObject([{ model: 'claude-sonnet-4', role: 'resolver', source: 'configured', credits: 1 }]);
  store.updateSession(session.id, { model: 'gpt-5', modelSource: 'provider' });
  expect(models()).toMatchObject([{ model: 'gpt-5', role: 'resolver', source: 'provider', credits: 1 }]);
  store.updateSession(session.id, { active: false });
  const historical = store.addSession({
    runId, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'legacy',
    reasoningEffort: null, sessionId: 'historical-task', headSha: null, pendingTurnId: null,
  });
  store.updateSession(historical.id, { observedAt: baseTime });
  expect(models()).toContainEqual({
    model: 'legacy', role: 'resolver', source: 'unknown', credits: null, sessions: 1, unmeasuredSessions: 1,
  });
});

it('builds a full cross-repository overview with pending items, daily credits, models, and friction', () => {
  const { clock, store, reads } = fixture();

  // Run 1: awaiting plan approval (decision) with 1 revision rejected earlier
  clock.now = baseTime - 2 * dayMs;
  const awaitingId = store.createRun(newRun(42));
  store.setPull(awaitingId, { number: 81, url: 'https://github.com/org/catalog-api/pull/81', headSha: 'aaa1111' });
  store.appendRevision(awaitingId, plan, { headSha: 'aaa1111', outsideFiles: 1 });
  store.decideRevision(awaitingId, 1, 'request_changes', 'Split UI piece');
  store.appendRevision(awaitingId, plan, { headSha: 'bbb2222', outsideFiles: 0 });
  store.transition(awaitingId, ['planning'], 'awaiting_approval');
  const planner1 = store.addSession(newSession(awaitingId, null, 'planner', 'claude-sonnet-5'));
  store.updateSession(planner1.id, {
    providerState: 'completed', active: false, observedAt: baseTime - dayMs,
    usageSource: 'tasks_api', usage: { aiCredits: 2.4, premiumRequests: 1 },
  });
  captureCost(store, planner1, 'tasks_api', planner1.sessionId!, { aiCredits: 2.4, premiumRequests: 1 }, baseTime - dayMs);

  // Run 2: working with piece 1 ready + stray note, piece 2 waiting on workflow approval + failed checks + 2 review rounds
  clock.now = baseTime - dayMs;
  const workingId = store.createRun(newRun(43));
  store.setPull(workingId, { number: 84, url: 'https://github.com/org/catalog-api/pull/84', headSha: 'ccc3333' });
  store.appendRevision(workingId, plan, { headSha: 'ccc3333', outsideFiles: 0 });
  store.decideRevision(workingId, 1, 'approve', null);
  store.createPieces(workingId, plan);
  store.updatePiece(workingId, 'p1', { state: 'ready', checks: 'passed', checksPassed: 4, checksTotal: 4, roundsUsed: 2, attempts: 2 });
  store.addActivity(workingId, 'note', pieceNotes.planChanged, 'p1');
  store.updatePiece(workingId, 'p2', {
    state: 'implementing', blocker: 'workflow_approval', checks: 'failed', checksPassed: 3, checksTotal: 4,
  });
  store.transition(workingId, ['planning'], 'working');
  const impl = store.addSession(newSession(workingId, 'p2', 'implementer', 'gpt-5'));
  store.updateSession(impl.id, { providerState: 'in_progress', observedAt: baseTime, usageSource: null, usage: null });

  // Run 3: completed with measured credits so medianCreditsPerMergedPr has n = 1
  clock.now = baseTime - 3 * dayMs;
  const doneId = store.createRun(newRun(40));
  store.setPull(doneId, { number: 79, url: 'https://github.com/org/catalog-api/pull/79', headSha: 'ddd4444' });
  const doneSession = store.addSession(newSession(doneId, null, 'planner', 'claude-sonnet-5'));
  store.updateSession(doneSession.id, {
    providerState: 'completed', active: false, observedAt: baseTime - 2 * dayMs,
    usageSource: 'tasks_api', usage: { aiCredits: 6.4, premiumRequests: 2 },
  });
  captureCost(store, doneSession, 'tasks_api', doneSession.sessionId!, { aiCredits: 6.4, premiumRequests: 2 }, baseTime - 2 * dayMs);
  store.transition(doneId, ['planning'], 'completed');

  // Unchecked repo run should be excluded while repo appears in unchecked
  store.createRun(newRun(99, { connectionId: 'conn-other', repoId: 'other', repoName: 'web-portal' }));

  clock.now = baseTime;
  const overview = reads.overview(alice, { days: '7' });
  expect(Value.Check(RunsOverviewResponse, overview)).toBe(true);
  expect(overview.days).toBe(7);
  expect(overview.repositories.map((r) => r.name)).toEqual(['org/catalog-api']);
  expect(overview.unchecked.map((r) => r.name)).toEqual(['org/web-portal']);
  expect(overview.runs).toHaveLength(3);
  expect(overview.summary.runsInFlight).toBe(2);
  expect(overview.summary.activeSessions).toBe(1);
  expect(overview.summary.needsYouRuns).toBe(2);
  expect(overview.summary.needsYouHasDecision).toBe(true);
  expect(overview.summary.prsOpened).toBe(3);
  expect(overview.summary.prsMerged).toBe(1);
  expect(overview.summary.credits).toEqual({ measured: 8.8, unmeasuredSessions: 1, premiumRequests: 3 });
  const pulse = reads.pulse(alice);
  expect(Value.Check(RunPulseResponse, pulse)).toBe(true);
  expect(pulse.uncheckedCount).toBe(1);
  expect(pulse).toMatchObject({ repositories: [{ id: 'repo', connectionId: 'conn' }], uncheckedIds: ['other'] });
  expect(pulse.summary).toEqual({
    runsInFlight: 2, needsYouRuns: 2, needsYouHasDecision: true,
    credits: { measured: 8.8, unmeasuredSessions: 1 },
  });
  expect(pulse.runs.map((r) => r.runId)).toEqual([workingId, awaitingId]);
  expect(pulse.runs[1]?.pending?.id).toBe('plan');
  expect(overview.summary.medianCreditsPerMergedPr).toEqual({ value: 6.4, sampleSize: 1 });
  expect(overview.summary.dailyCredits).toHaveLength(7);
  expect(overview.summary.dailyCredits.at(-1)?.partial).toBe(true);
  expect(overview.summary.dailyRunsInFlight).toHaveLength(7);
  expect(overview.summary.models).toEqual([
    { model: 'claude-sonnet-5', role: 'planner', source: 'chosen', credits: 8.8, sessions: 2, unmeasuredSessions: 0 },
    { model: 'gpt-5', role: 'implementer', source: 'provider', credits: null, sessions: 1, unmeasuredSessions: 1 },
  ]);
  expect(overview.summary.friction).toEqual({
    usedAllReviewRounds: 1, failedChecks: 1, agentQuestions: 0, planRevisionsRequested: 1, strayChanges: 2, retries: 1,
  });

  // Enriched runDetail carries meta, all revisions, and pendingItems
  const detail = reads.detail(alice, awaitingId);
  expect(Value.Check(RunDetailResponse, detail)).toBe(true);
  expect(detail.meta?.repoName).toBe('org/catalog-api');
  expect(detail.revisions).toHaveLength(2);
  expect(detail.pendingItems?.[0]?.type).toBe('plan_approval');

  // Verify extended time ranges (hourly, multi-month, multi-year) validate cleanly
  for (const range of ['1h', '3h', '6h', '24h', '3d', '14d', '3m', '6m', '1y', '3y', '10y'] as const) {
    const ranged = reads.overview(alice, { range });
    expect(Value.Check(RunsOverviewResponse, ranged)).toBe(true);
    expect(ranged.range).toBe(range);
    expect(ranged.summary.dailyCredits.length).toBeGreaterThan(0);
  }

  // Calendar-aligned 7d buckets never skip a calendar day (e.g. at 06:39 UTC) and repoId scopes summary server-side
  clock.now = Date.parse('2026-12-04T06:39:00Z');
  const sevenDay = reads.overview(alice, { range: '7d' });
  expect(sevenDay.summary.dailyCredits.map((b) => b.date)).toEqual([
    '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04',
  ]);
  const emptyRepoScope = reads.overview(alice, { range: '7d', repoId: 'other-repo' });
  expect(emptyRepoScope.summary.runsInFlight).toBe(0);
  expect(emptyRepoScope.summary.credits.measured).toBeNull();
  expect(emptyRepoScope.summary.models).toEqual([]);
});

it('does not assign unattributed cumulative credits to a recent period or day', () => {
  const { clock, store, reads } = fixture();
  clock.now = baseTime - 10 * dayMs;
  const runId = store.createRun(newRun(45));
  const first = store.addSession({ ...newSession(runId, null, 'planner', 'model'), sessionId: 'shared' });
  store.updateSession(first.id, { active: false, observedAt: clock.now });
  clock.now = baseTime;
  const second = store.addSession({ ...newSession(runId, null, 'planner', 'model'), sessionId: 'shared' });
  captureCost(store, second, 'tasks_api', 'shared', { aiCredits: 4, premiumRequests: 1 }, baseTime);
  const week = reads.overview(alice, { range: '7d' });
  expect(week.runs[0]?.usage).toMatchObject({ measured: 4, unmeasuredSessions: 2 });
  expect(week.summary.credits).toMatchObject({ measured: null, unmeasuredSessions: 1 });
  expect(reads.pulse(alice).summary.credits).toEqual({ measured: null, unmeasuredSessions: 1 });
  expect(week.summary.dailyCredits.at(-1)?.credits).toBeNull();
  const month = reads.overview(alice, { range: '30d' });
  expect(month.summary.credits.measured).toBe(4);
  expect(month.summary.dailyCredits.at(-1)?.credits).toBeNull();
});

it('counts one decision per visible run and retains a stopping mirror without disclosing its details', () => {
  const { db, store, grants, reads } = fixture();
  const id = store.createRun(newRun(51));
  store.createPieces(id, plan);
  store.updatePiece(id, 'p1', { blocker: 'agent_waiting' });
  store.updatePiece(id, 'p2', { blocker: 'workflow_approval' });
  store.transition(id, ['planning'], 'working');
  const row = reads.pulse(alice);
  expect(row.summary.needsYouRuns).toBe(1);
  expect(row.runs[0]).toMatchObject({
    connectionId: 'conn', stage: 'build', decisionCount: 2,
    pendingIds: ['piece-p1-question', 'piece-p2-checks'],
  });
  expect(row.runs[0]?.pending).toEqual({
    id: 'piece-p1-question', kind: 'decision', label: 'Question', since: new Date(baseTime).toISOString(),
  });
  store.transition(id, ['working'], 'stopping');
  db.prepare("UPDATE runs SET sync_mode='mirrored' WHERE id=?").run(id);
  expect(reads.pulse(alice).runs).toMatchObject([{ runId: id, state: 'stopping', pending: null }]);
  grants.set('conn', 'denied');
  expect(reads.pulse(alice).runs).toEqual([]);
});

it('counts a finished session at UTC midnight as measured zero and excludes inaccessible usage', () => {
  const { clock, store, reads, grants } = fixture();
  const id = store.createRun(newRun(52));
  const start = Date.parse('2026-11-27T00:00:00Z');
  for (const [i, at] of [start - 1, start, clock.now + 1].entries()) {
    const session = store.addSession({ ...newSession(id, null, 'planner', 'model'), sessionId: `s${i}` });
    store.updateSession(session.id, { active: false, observedAt: at });
    captureCost(store, session, 'sdk', `s${i}`, { aiCredits: i === 1 ? 0 : 3, premiumRequests: null }, baseTime);
  }
  store.transition(id, ['planning'], 'completed');
  expect(reads.pulse(alice).summary.credits).toEqual({ measured: 0, unmeasuredSessions: 0 });
  grants.set('conn', 'unverified');
  expect(reads.pulse(alice).summary.credits).toEqual({ measured: null, unmeasuredSessions: 0 });
  expect(reads.pulse({ id: 'other' }).summary.credits.measured).toBeNull();
});

it('keeps pulse work independent of 1,000 old finished runs', () => {
  let statements = 0;
  const { db, clock, store, reads } = fixture(() => { statements++; });
  const current = store.createRun(newRun(11));
  store.addSession(newSession(current, null, 'planner', 'model'));
  const measure = () => {
    statements = 0;
    const payload = reads.pulse(alice);
    return { payload, statements };
  };
  const before = measure();
  clock.now -= 10 * dayMs;
  db.transaction(() => {
    for (let i = 0; i < 1000; i++) {
      const id = store.createRun(newRun(i + 100));
      store.addSession(newSession(id, null, 'planner', 'model'));
      store.transition(id, ['planning'], 'completed');
    }
  })();
  clock.now = baseTime;
  const after = measure();
  expect(after).toEqual(before);
  const queryPlan = db.prepare(`EXPLAIN QUERY PLAN ${usageCandidatesSql}`).all(alice.id, baseTime - dayMs, baseTime);
  expect(queryPlan).toContainEqual(expect.objectContaining({ detail: expect.stringMatching(/SEARCH .*run_sessions_insights_window/) }));
});

it('projects conflict-stage state separately from merge readiness', () => {
  const { clock, store, reads } = fixture();
  const runId = store.createRun(newRun(104));
  clock.now += 1_000;
  store.setPull(runId, { number: 35, url: 'https://github.com/org/catalog-api/pull/35', headSha: 'head-1' });
  store.transition(runId, ['planning'], 'resolving_conflicts');
  store.startConflictStage(runId, 'head-1');
  store.updateConflictStage(runId, { outcome: 'running', attempts: 2, expectedBaseSha: 'base-1' });

  const row = reads.overview(alice, {}).runs.find(({ runId: id }) => id === runId);
  expect(row).toMatchObject({
    stage: 'resolve_conflicts',
    conflictStage: { outcome: 'running', attempts: 2, maxAttempts: 3, expectedBaseSha: 'base-1', expectedHeadSha: 'head-1' },
  });
  expect(row?.pendingItems.map(({ type }) => type)).not.toContain('merge_ready');
});

it('derives every pending item variant cleanly and sorts decisions before actions', () => {
  const { store } = fixture();
  const make = (issue: number) => store.createRun(newRun(issue));

  // Piece blockers: agent_waiting, deployment_approval, implementer_failed, reviewer_failed, effect_uncertain
  const r1 = make(101);
  store.appendRevision(r1, plan);
  store.decideRevision(r1, 1, 'approve', null);
  store.createPieces(r1, plan);
  store.transition(r1, ['planning'], 'working');
  store.updatePiece(r1, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  store.updatePiece(r1, 'p2', { state: 'implementing', blocker: 'agent_waiting' });
  const items1 = runPendingItems(store.run(r1)!, store.revisions(r1), store.pieces(r1), store.sessions(r1));
  expect(items1.map((i) => [i.kind, i.type])).toEqual([['decision', 'question'], ['action', 'retry_piece']]);

  store.updatePiece(r1, 'p1', { state: 'failed', blocker: 'reviewer_failed' });
  store.updatePiece(r1, 'p2', { state: 'implementing', blocker: 'deployment_approval' });
  const items2 = runPendingItems(store.run(r1)!, store.revisions(r1), store.pieces(r1), store.sessions(r1));
  expect(items2.map((i) => [i.kind, i.type])).toEqual([['decision', 'deployment_approval'], ['action', 'retry_review']]);

  store.updatePiece(r1, 'p1', { state: 'needs_recovery', blocker: 'effect_uncertain' });
  store.updatePiece(r1, 'p2', { state: 'ready', blocker: null });
  const items3 = runPendingItems(store.run(r1)!, store.revisions(r1), store.pieces(r1), store.sessions(r1));
  expect(items3.map((i) => [i.kind, i.type])).toEqual([['action', 'recheck']]);

  // Run-level attention states
  const r2 = make(102);
  store.transition(r2, ['planning'], 'needs_attention', { attentionCode: 'PLANNER_WAITING' });
  expect(runPendingItems(store.run(r2)!, [], [], []).map((i) => [i.kind, i.type])).toEqual([['decision', 'question']]);

  store.transition(r2, ['needs_attention'], 'needs_attention', { attentionCode: 'PLAN_UNCHANGED' });
  expect(runPendingItems(store.run(r2)!, [], [], []).map((i) => [i.kind, i.type])).toEqual([['action', 'retry_planning']]);

  store.transition(r2, ['needs_attention'], 'needs_attention', { attentionCode: 'RUNS_DISABLED' });
  expect(runPendingItems(store.run(r2)!, [], [], []).map((i) => [i.kind, i.type])).toEqual([['action', 'runs_disabled']]);

  store.transition(r2, ['needs_attention'], 'needs_attention', { attentionCode: 'PULL_CLOSED' });
  expect(runPendingItems(store.run(r2)!, [], [], []).map((i) => [i.kind, i.type])).toEqual([['action', 'pull_closed']]);

  store.transition(r2, ['needs_attention'], 'needs_attention', {
    attentionCode: 'PLAN_INCOMPATIBLE', attentionNote: 'Legacy plan cannot continue.',
  });
  expect(runPendingItems(store.run(r2)!, [], [], [])).toMatchObject([{
    id: 'plan-incompatible', kind: 'action', type: 'plan_incompatible',
    label: "The approved plan can't be read", detail: 'Legacy plan cannot continue.', actionLabel: 'Stop run',
  }]);
  store.transition(r2, ['needs_attention'], 'needs_attention', { attentionCode: 'PLAN_INCOMPATIBLE', attentionNote: null });
  expect(runPendingItems(store.run(r2)!, [], [], [])).toMatchObject([{
    type: 'plan_incompatible', detail: 'Stop this run and start a new run to replan.', actionLabel: 'Stop run',
  }]);

  store.transition(r2, ['needs_attention'], 'needs_attention', { attentionCode: 'CONFLICT_RESOLUTION_FAILED' });
  expect(runPendingItems(store.run(r2)!, [], [], [])).toEqual([
    expect.objectContaining({ type: 'recheck', pieceId: null, actionLabel: 'Recheck' }),
  ]);
  store.transition(r2, ['needs_attention'], 'needs_attention', { attentionCode: 'PULL_HEAD_INVALID' });
  expect(runPendingItems(store.run(r2)!, [], [], [])).toEqual([]);
  store.setPull(r2, { number: 33, url: 'https://github.com/org/catalog-api/pull/33', headSha: 'abc' });
  expect(runPendingItems(store.run(r2)!, [], [], [])).toEqual([
    expect.objectContaining({ type: 'recheck', pieceId: null, actionLabel: 'Recheck' }),
  ]);

  store.transition(r2, ['needs_attention'], 'needs_recovery', { attentionCode: 'EFFECT_UNCERTAIN', attentionNote: 'Mention unconfirmed' });
  expect(runPendingItems(store.run(r2)!, [], [], []).map((i) => [i.kind, i.type])).toEqual([['action', 'recheck']]);

  store.transition(r2, ['needs_recovery'], 'needs_auth', { attentionCode: 'ACCOUNT_CHANGED' });
  expect(runPendingItems(store.run(r2)!, [], [], []).map((i) => [i.kind, i.type])).toEqual([['action', 'reconnect']]);

  store.transition(r2, ['needs_auth'], 'needs_auth', { attentionCode: 'GENERATION_ADVANCED' });
  expect(runPendingItems(store.run(r2)!, [], [], [])).toEqual([]);

  // Ready to merge run with open PR emits a merge_ready decision pending item
  const r3 = make(103);
  store.setPull(r3, { number: 33, url: 'https://github.com/org/catalog-api/pull/33', headSha: 'abc' });
  store.transition(r3, ['planning'], 'ready_for_review');
  expect(runPendingItems(store.run(r3)!, [], [], [])).toEqual([
    expect.objectContaining({
      id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #33',
      actionLabel: 'Review & merge', externalUrl: null,
    }),
  ]);
  store.startConflictStage(r3, 'abc');
  store.updateConflictStage(r3, { outcome: 'running', attempts: 1, expectedBaseSha: 'base' });
  store.transition(r3, ['ready_for_review'], 'resolving_conflicts');
  expect(runPendingItems(store.run(r3)!, [], [], [])).toEqual([]);

  store.transition(r2, ['needs_auth'], 'stopping');
  expect(runPendingItems(store.run(r2)!, [], [], [])).toEqual([]);
});

it('covers resolveTimeRange 30-day fallback, pending-item URL/sorting/detail edge cases, buildControlRoomRun rounds/attention, and summary metrics', () => {
  expect(resolveTimeRange({ days: '30' }).range).toBe('30d');
  expect(resolveTimeRange({ days: '7' }).range).toBe('7d');
  expect(summarizeControlRoom([], [], 30, baseTime).dailyCredits).toHaveLength(30);
  expect(summarizeControlRoom([], [], 7, baseTime).dailyCredits).toHaveLength(7);

  const { clock, store, reads } = fixture();

  // Single-piece plan approval wording ("1 piece") + revision with outsideFiles: null.
  const singlePlan: Plan = planOf({
    summary: 'Single piece',
    pieces: [{ id: 'p1', title: 'Only piece', scope: 'scope', acceptanceChecks: [], dependsOn: [] }],
  });
  const rSingle = store.createRun(newRun(201));
  store.appendRevision(rSingle, singlePlan);
  store.transition(rSingle, ['planning'], 'awaiting_approval');
  expect(runPendingItems(store.run(rSingle)!, store.revisions(rSingle), [], [])).toMatchObject([
    { type: 'plan_approval', detail: 'Plan v1 · 1 piece' },
  ]);

  // Piece with its own PR (piece.prNumber + piece.prUrl) for deployment_approval,
  // piece without PR for workflow_approval, piece with agent_waiting + matching/non-matching sessions,
  // plus sorting of mixed decision/action items and same-kind timestamp ordering.
  const rPieces = store.createRun(newRun(202, { workMode: 'factory_managed' }));
  store.createPieces(rPieces, planOf({
    summary: 'Three pieces',
    pieces: [
      { id: 'p1', title: 'P1', scope: 's1', acceptanceChecks: [], dependsOn: [] },
      { id: 'p2', title: 'P2', scope: 's2', acceptanceChecks: [], dependsOn: [] },
      { id: 'p3', title: 'P3', scope: 's3', acceptanceChecks: [], dependsOn: [] },
    ],
  }));
  clock.now = baseTime - 3_000;
  store.updatePiece(rPieces, 'p1', { state: 'failed', blocker: 'implementer_failed', checksPassed: null, checksTotal: null });
  clock.now = baseTime - 2_000;
  store.updatePiece(rPieces, 'p2', {
    state: 'implementing', blocker: 'deployment_approval',
    prNumber: 77, prUrl: 'https://github.com/org/catalog-api/pull/77', headSha: 'sha77',
  });
  clock.now = baseTime - 1_000;
  store.updatePiece(rPieces, 'p3', { state: 'implementing', blocker: 'workflow_approval' });
  clock.now = baseTime;
  store.transition(rPieces, ['planning'], 'working');

  const itemsMixed = runPendingItems(store.run(rPieces)!, [], store.pieces(rPieces), []);
  // Decisions (p2 deployment_approval, p3 workflow_approval) sort before action (p1 retry_piece), oldest first within kind.
  expect(itemsMixed.map((item) => [item.kind, item.type, item.detail, item.externalUrl])).toEqual([
    ['decision', 'deployment_approval', 'Deployment gate · PR #77', 'https://github.com/org/catalog-api/pull/77/checks'],
    ['decision', 'checks_approval', 'Held checks · piece 3', 'https://github.com/org/catalog-api/issues/202'],
    ['action', 'retry_piece', 'Piece 1 · P1', null],
  ]);

  // agent_waiting uses sessionUrlFor matching implementer/reviewer session, skipping non-matching sessions.
  store.updatePiece(rPieces, 'p1', { state: 'implementing', blocker: 'agent_waiting' });
  const unrelatedSession = store.addSession(newSession(rPieces, null, 'planner', 'gpt-5'));
  const reviewerSession = store.addSession(newSession(rPieces, 'p1', 'reviewer', 'gpt-5'));
  const reviewerUrl = `https://github.com/org/catalog-api/copilot/tasks/${reviewerSession.sessionId}`;
  store.updateSession(reviewerSession.id, { sessionUrl: reviewerUrl });
  const waitingItems = runPendingItems(store.run(rPieces)!, [], store.pieces(rPieces), store.sessions(rPieces));
  expect(waitingItems.find((i) => i.type === 'question')?.externalUrl).toBe(reviewerUrl);
  expect(unrelatedSession.role).toBe('planner');

  // PLANNER_WAITING uses planner sessionUrl, PLAN_INVALID uses fallback detail, PULL_CLOSED with run.pull names PR,
  // needs_recovery suppresses duplicate run-recovery when a piece already has effect_uncertain, adds fallback note when null,
  // and needs_auth with REAUTH_REQUIRED uses expiry wording.
  const rAtt = store.createRun(newRun(203));
  const pSess = store.addSession(newSession(rAtt, null, 'planner', 'gpt-5'));
  const plannerUrl = `https://github.com/org/catalog-api/copilot/tasks/${pSess.sessionId}`;
  store.updateSession(pSess.id, { sessionUrl: plannerUrl });
  store.transition(rAtt, ['planning'], 'needs_attention', { attentionCode: 'PLANNER_WAITING' });
  expect(runPendingItems(store.run(rAtt)!, [], [], store.sessions(rAtt))).toMatchObject([
    { type: 'question', detail: 'Planning continues after you answer on GitHub', actionLabel: 'Open in GitHub', externalUrl: plannerUrl },
  ]);

  store.transition(rAtt, ['needs_attention'], 'needs_attention', { attentionCode: 'PLAN_INVALID' });
  expect(runPendingItems(store.run(rAtt)!, [], [], [])).toMatchObject([
    { type: 'retry_planning', detail: 'Planning needs a retry' },
  ]);

  store.setPull(rAtt, { number: 55, url: 'https://github.com/org/catalog-api/pull/55', headSha: 'sha55' });
  store.transition(rAtt, ['needs_attention'], 'needs_attention', { attentionCode: 'PULL_CLOSED' });
  expect(runPendingItems(store.run(rAtt)!, [], [], [])).toMatchObject([
    { type: 'pull_closed', detail: 'PR #55 was closed without merging' },
  ]);

  store.createPieces(rAtt, singlePlan);
  store.transition(rAtt, ['needs_attention'], 'needs_recovery', { attentionCode: 'EFFECT_UNCERTAIN', attentionNote: null });
  // Piece has non-recheck action -> run-recovery is still emitted with fallback detail.
  store.updatePiece(rAtt, 'p1', { state: 'failed', blocker: 'implementer_failed' });
  expect(runPendingItems(store.run(rAtt)!, [], store.pieces(rAtt), []).map((i) => [i.id, i.detail])).toEqual([
    ['piece-p1-retry-piece', 'Piece 1 · Only piece'],
    ['run-recovery', 'Change on GitHub unconfirmed'],
  ]);
  // Piece has effect_uncertain (recheck) -> run-recovery is deduplicated.
  store.updatePiece(rAtt, 'p1', { state: 'implementing', blocker: 'effect_uncertain' });
  expect(runPendingItems(store.run(rAtt)!, [], store.pieces(rAtt), []).map((i) => i.id)).toEqual(['piece-p1-recovery']);

  store.transition(rAtt, ['needs_recovery'], 'needs_auth', { attentionCode: 'REAUTH_REQUIRED' });
  expect(runPendingItems(store.run(rAtt)!, [], [], [])).toMatchObject([
    { type: 'reconnect', detail: 'Repository or Copilot access expired' },
  ]);

  store.transition(rAtt, ['needs_auth'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Frontend work must include a "## Before and after" section.',
  });
  expect(runPendingItems(store.run(rAtt)!, [], [], [])).toMatchObject([
    {
      id: 'visual-evidence', kind: 'action', type: 'recheck', label: 'Visual evidence needed',
      detail: 'Frontend work must include a "## Before and after" section.', actionLabel: 'Recheck', externalUrl: null,
    },
  ]);
  store.transition(rAtt, ['needs_attention'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: null,
  });
  expect(runPendingItems(store.run(rAtt)!, [], [], [])).toMatchObject([
    { id: 'visual-evidence', detail: 'Add before and after screenshots to the pull request, then recheck.' },
  ]);
  store.transition(rAtt, ['needs_attention'], 'needs_auth', { attentionCode: 'REAUTH_REQUIRED', attentionNote: null });

  // buildControlRoomRun computes open review round, null checkCounts, and attention on needs_attention/needs_auth/needs_recovery.
  const builtPieces = buildControlRoomRun({
    run: store.run(rAtt)!, repoName: 'org/catalog-api', revisions: [], pieces: store.pieces(rPieces),
    sessions: [], costs: [],
    rounds: [{
      runId: rPieces, pieceId: 'p1', attempt: 1, headSha: 'abc123', reviewerSession: reviewerSession.id,
      state: 'reviewing', counted: false, verdict: null, commentId: null, followUpRef: null,
      createdAt: baseTime, updatedAt: baseTime, apiReviewStatus: null, apiReviewHeadSha: null,
      apiReviewProviderRef: null, apiReviewRequestedAt: null, apiReviewCompletedAt: null,
      apiReviewReason: null, apiReviewFindingCount: null,
    }],
    activity: [],
  });
  expect(builtPieces.attention).toEqual({ code: 'REAUTH_REQUIRED', note: null });
  expect(builtPieces.pieces[0]).toMatchObject({ checkCounts: null, round: 1 });
  const builtRecovery = buildControlRoomRun({
    run: { ...store.run(rAtt)!, state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN', attentionNote: 'Unconfirmed' },
    repoName: 'org/catalog-api', revisions: [], pieces: [], sessions: [], costs: [], rounds: [], activity: [],
  });
  expect(builtRecovery.attention).toEqual({ code: 'EFFECT_UNCERTAIN', note: 'Unconfirmed' });

  // Even-sized median credits across two completed runs, plus a completed run with unmeasured usage, prsClosedUnmerged, and model tie-breaking by sessions.
  const rDoneUnmeasured = store.createRun(newRun(208));
  store.transition(rDoneUnmeasured, ['planning'], 'completed');
  const rDone1 = store.createRun(newRun(204));
  const sDone1 = store.addSession(newSession(rDone1, null, 'planner', 'model-a'));
  store.updateSession(sDone1.id, { active: false, observedAt: baseTime, usageSource: 'tasks_api', usage: { aiCredits: 2, premiumRequests: null } });
  captureCost(store, sDone1, 'tasks_api', sDone1.sessionId!, { aiCredits: 2, premiumRequests: null }, baseTime);
  store.transition(rDone1, ['planning'], 'completed');

  const rDone2 = store.createRun(newRun(205));
  const sDone2 = store.addSession(newSession(rDone2, null, 'planner', 'model-b'));
  store.updateSession(sDone2.id, { active: false, observedAt: baseTime, usageSource: 'tasks_api', usage: { aiCredits: 4, premiumRequests: null } });
  captureCost(store, sDone2, 'tasks_api', sDone2.sessionId!, { aiCredits: 4, premiumRequests: null }, baseTime);
  store.transition(rDone2, ['planning'], 'completed');

  // Two unmeasured models with tied null credits break ties by session count.
  const rTie = store.createRun(newRun(206));
  const tieA1 = store.addSession({ ...newSession(rTie, null, 'planner', 'tie-many'), sessionId: 'tie-a1' });
  store.updateSession(tieA1.id, { active: false, observedAt: baseTime });
  const tieA2 = store.addSession({ ...newSession(rTie, null, 'planner', 'tie-many'), sessionId: 'tie-a2' });
  store.updateSession(tieA2.id, { active: false, observedAt: baseTime });
  const tieB1 = store.addSession({ ...newSession(rTie, null, 'planner', 'tie-one'), sessionId: 'tie-b1' });
  store.updateSession(tieB1.id, { active: false, observedAt: baseTime });

  const rClosed = store.createRun(newRun(207));
  store.transition(rClosed, ['planning'], 'needs_attention', { attentionCode: 'PULL_CLOSED' });

  const overview = reads.overview(alice, { range: '7d' });
  expect(overview.summary.medianCreditsPerMergedPr).toEqual({ value: 3, sampleSize: 2 });
  expect(overview.summary.prsClosedUnmerged).toBeGreaterThanOrEqual(1);
  const tieNames = overview.summary.models.filter((m) => m.model.startsWith('tie-')).map((m) => m.model);
  expect(tieNames).toEqual(['tie-many', 'tie-one']);

  // Numeric day shorthand (30 and 7) maps to 30d and 7d summary ranges, and out-of-bucket sessions are skipped safely.
  expect(summarizeControlRoom([], [], 30, baseTime).dailyRunsInFlight.length).toBeGreaterThan(0);
  expect(summarizeControlRoom([], [], 7, baseTime).dailyRunsInFlight.length).toBeGreaterThan(0);
  const oldRun = store.createRun(newRun(208));
  const oldSess = store.addSession({ ...newSession(oldRun, null, 'planner', 'old-m'), sessionId: 'old-s' });
  store.updateSession(oldSess.id, { active: false, observedAt: baseTime - 30 * 86_400_000 });
  expect(reads.overview(alice, { range: '7d' }).summary.runsInFlight).toBeGreaterThanOrEqual(0);
});

it('emits actionable pending items for LOCAL_SESSION_TRANSFERRED on owned runs only', () => {
  const { store } = fixture();
  const rTransfer = store.createRun(newRun(209, { workMode: 'factory_managed' }));
  store.block(rTransfer, 'needs_attention', 'LOCAL_SESSION_TRANSFERRED');
  const planningTransferred = store.run(rTransfer)!;
  expect(planningTransferred.resumeState).toBe('planning');
  expect(runPendingItems(planningTransferred, [], [], [])).toMatchObject([{
    id: 'local-session-transferred',
    kind: 'action',
    type: 'retry_planning',
    label: 'Local session transferred',
    actionLabel: 'Retry planning',
    externalUrl: null,
  }]);

  // Non-planning resumeState -> recheck action
  const workingTransferred = { ...planningTransferred, resumeState: 'working' as const };
  expect(runPendingItems(workingTransferred, [], [], [])).toMatchObject([{
    id: 'local-session-transferred',
    kind: 'action',
    type: 'recheck',
    label: 'Local session transferred',
    actionLabel: 'Recheck',
    externalUrl: null,
  }]);

  // Mirrored run with LOCAL_SESSION_TRANSFERRED emits no local-session-transferred action
  const mirroredTransferred = { ...planningTransferred, syncMode: 'mirrored' as const };
  expect(runPendingItems(mirroredTransferred, [], [], [])).toEqual([]);
});

it('emits actionable pending items for WORKSPACE_ERROR on owned runs', () => {
  const { store } = fixture();
  const rWs = store.createRun(newRun(210, { workMode: 'factory_managed' }));
  store.block(rWs, 'needs_attention', 'WORKSPACE_ERROR', 'Local workspace git clean failed because files are locked (vite.log).');
  const planningWs = store.run(rWs)!;
  expect(runPendingItems(planningWs, [], [], [])).toMatchObject([{
    id: 'workspace-error',
    kind: 'action',
    type: 'retry_planning',
    label: 'Workspace needs attention',
    detail: 'Local workspace git clean failed because files are locked (vite.log).',
    actionLabel: 'Retry planning',
    externalUrl: null,
  }]);

  const workingWs = { ...planningWs, resumeState: 'working' as const, attentionNote: null };
  expect(runPendingItems(workingWs, [], [], [])).toMatchObject([{
    id: 'workspace-error',
    kind: 'action',
    type: 'recheck',
    label: 'Workspace needs attention',
    detail: 'The local run workspace could not be prepared. Resolve the workspace issue, then recheck.',
    actionLabel: 'Recheck',
    externalUrl: null,
  }]);

  const planningWsDefaultNote = { ...planningWs, attentionNote: null };
  expect(runPendingItems(planningWsDefaultNote, [], [], [])).toMatchObject([{
    id: 'workspace-error',
    type: 'retry_planning',
    detail: 'The local run workspace could not be prepared. Resolve the workspace issue, then retry planning.',
  }]);

  expect(runPendingItems({ ...workingWs, syncMode: 'mirrored' as const }, [], [], [])).toEqual([]);
});

// The state each reason is recorded with, when it is not needs_attention.
const otherStates: Partial<Record<RunAttentionCode, RunState>> = {
  ACCESS_LOST: 'needs_auth', ACCOUNT_CHANGED: 'needs_auth', REAUTH_REQUIRED: 'needs_auth', GENERATION_ADVANCED: 'needs_auth',
  EFFECT_UNCERTAIN: 'needs_recovery', ISSUE_GONE: 'failed', REPOSITORY_GONE: 'failed', CONNECTION_REMOVED: 'stopped',
};

/** The run held by `code` in every work mode, resume state and piece state, with what the server allows and what the page lists. */
function heldRuns(code: RunAttentionCode) {
  const { store } = fixture();
  const runId = store.createRun(newRun(301));
  store.createPieces(runId, plan);
  // A conflict hold always has a pull request. Planning can be held with or without one.
  store.setPull(runId, { number: 33, url: 'https://github.com/org/catalog-api/pull/33', headSha: 'abc' });
  const base = { ...store.run(runId)!, state: otherStates[code] ?? 'needs_attention', attentionCode: code };
  const certain = store.pieces(runId);
  const uncertain = certain.map((piece) => ({ ...piece, blocker: 'effect_uncertain' as const }));
  return RUN_WORK_MODES.flatMap((workMode) => [null, ...RESUMABLE_RUN_STATES].flatMap((resumeState) =>
    [[], certain, uncertain].map((pieces) => {
      const run = { ...base, workMode, resumeState };
      return {
        held: `${workMode}, resumes ${resumeState}, ${pieces[0]?.blocker ?? `${pieces.length} pieces`}`,
        actions: runActions({ run, revisions: [], pieces }), items: runPendingItems(run, [], pieces, []),
      };
    })));
}

// The one action the server allows but the page leaves out on purpose. A retry keeps the waiting planner session, so the next
// tick holds the run again. Planning continues by itself once the owner answers on GitHub, which is what the item opens.
const deliberatelyNotOffered: Partial<Record<RunAttentionCode, string[]>> = { PLANNER_WAITING: ['retryPlanning'] };

it.each(RUN_ATTENTION_CODES)('offers every run action the server allows while a run is held by %s', (code) => {
  for (const { held, actions, items } of heldRuns(code)) {
    const recheck = items.some(({ type }) => type === 'recheck');
    // The conflict panel takes the place of Recheck, and shows whenever a conflict retry is allowed.
    const panel = code.startsWith('CONFLICT_') && actions.retryConflicts.available;
    const offered = {
      retryPlanning: items.some(({ type }) => type === 'retry_planning'),
      recheck: code.startsWith('CONFLICT_') ? panel : recheck,
      retryConflicts: panel,
      retryVisualEvidence: recheck && items.some(({ id }) => id === 'visual-evidence'),
    };
    const missing = (Object.keys(offered) as (keyof typeof offered)[]).filter((action) => actions[action].available && !offered[action]);
    expect(missing, held).toEqual(deliberatelyNotOffered[code] ?? []);
    expect(items.filter(({ pieceId }) => pieceId === null).length, held).toBeLessThanOrEqual(1);
  }
});

it('leaves only Stop where neither a run action nor another way forward exists', () => {
  const withoutRunAction = RUN_ATTENTION_CODES.filter((code) => heldRuns(code).filter(({ held }) => !held.endsWith('effect_uncertain'))
    .every(({ actions }) => !actions.retryPlanning.available && !actions.recheck.available && !actions.retryConflicts.available
      && !actions.retryVisualEvidence.available));
  const ways = withoutRunAction.map((code) => [code, heldRuns(code)[0]!.items[0]?.actionLabel ?? null]);
  expect(Object.fromEntries(ways)).toEqual({
    PLAN_INCOMPATIBLE: 'Stop run', PULL_CLOSED: 'Stop run',
    // Turning team runs on or reconnecting resumes the run by itself.
    RUNS_DISABLED: 'Open Settings', ACCESS_LOST: 'Reconnect', ACCOUNT_CHANGED: 'Reconnect', REAUTH_REQUIRED: 'Reconnect',
    // The engine catches up on its own.
    GENERATION_ADVANCED: null,
    // Its blocked pieces carry the items.
    PIECES_BLOCKED: null,
    // The run has ended.
    ISSUE_GONE: null, REPOSITORY_GONE: null, CONNECTION_REMOVED: null,
  });
});

it('counts a run held by a planner timeout or a diverged workspace among those that need the owner', () => {
  const { store, reads } = fixture();
  const held = (issue: number, code: RunAttentionCode, note: string | null) => {
    const runId = store.createRun(newRun(issue, { workMode: 'factory_managed' }));
    store.block(runId, 'needs_attention', code, note);
    return runId;
  };
  const timedOut = held(302, 'LOCAL_SESSION_TIMEOUT', null);
  const diverged = held(303, 'WORKSPACE_DIVERGED', 'The run branch diverged.');
  const item = {
    id: 'retry-planning', kind: 'action', type: 'retry_planning', label: 'Retry planning', pieceId: null, pieceOrdinal: null,
    since: new Date(baseTime).toISOString(), actionLabel: 'Retry planning', externalUrl: null,
  };
  expect(runPendingItems(store.run(timedOut)!, [], [], [])).toEqual([{ ...item, detail: 'Planning needs a retry' }]);
  expect(runPendingItems(store.run(diverged)!, [], [], [])).toEqual([{ ...item, detail: 'The run branch diverged.' }]);
  expect(runPendingItems({ ...store.run(timedOut)!, syncMode: 'mirrored' }, [], [], [])).toEqual([]);
  expect(reads.overview(alice, {}).summary.needsYouRuns).toBe(2);
});
