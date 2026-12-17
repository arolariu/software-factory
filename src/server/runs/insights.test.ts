import SQLite from 'better-sqlite3';
import { expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { ApiSchemas, type ApiDto } from '../../shared/api/schemas.js';
import { migrate } from '../core/persistence/migrations.js';
import { createRunStore, insightsMaterialSql, type NewRun } from '../slices/runs/store/store.js';
import { selectedUsage, summarizeInsights } from './insights.js';
import { createInsightsReads } from './insights-reads.js';

const now = 1_000_000_000;
const start = now - 3_600_000;
const runInput = (index: number, patch: Partial<NewRun> = {}): NewRun => ({
  requesterId: 'owner', connectionId: 'connection', repoId: 'repo', identityId: 'identity', connectionGeneration: 1,
  copilotAccountId: 'account', repoOwner: 'org', repoName: 'repo', providerRepoId: '7', defaultBranch: 'main',
  requesterLogin: 'owner', requesterGithubId: '1', workItemKey: String(index), parentIssueNumber: index,
  title: 'Run', issueUrl: `https://example.test/issues/${index}`, workMode: 'github_managed',
  planner: { model: 'model', reasoningEffort: null }, implementer: { model: 'model', reasoningEffort: null },
  reviewer: { model: 'model', reasoningEffort: null, sameFamily: false }, merger: { model: 'model', reasoningEffort: null },
  ...patch,
});

function fixture() {
  const db = new SQLite(':memory:');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('owner'), ('other');
    INSERT INTO identities (id,user_id,provider,issuer,subject)
      VALUES ('identity','owner','github','github.com','1'), ('other-identity','other','github','github.com','2');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('connection','repo','owner','identity',1), ('not-allowed','repo','other','other-identity',1);
  `);
  const store = createRunStore(db, () => now);
  const insertSession = db.prepare(`INSERT INTO run_sessions
    (id,run_id,role,work_mode,model,session_id,observed_at,active,usage_source,ai_credits,premium_requests,created_at,updated_at)
    VALUES (@id,@runId,'planner','github_managed',@model,@source,@observed,0,@usageSource,@credits,@premium,@created,@updated)`);
  const insertCost = db.prepare(`INSERT INTO run_cost_checkpoints
    (run_id,stage,run_session_id,source,source_id,ai_credits,premium_requests,source_ai_credits,source_premium_requests,
      observation_marker,created_at,updated_at)
    VALUES (@runId,@stage,@id,@source,@sourceId,@credits,@premium,@coverage,@premiumCoverage,@marker,@marker,@marker)`);
  const session = (runId: string, id: string, patch: Partial<{
    model: string; source: string | null; observed: number | null; usageSource: string | null;
    credits: number | null; premium: number | null; created: number; updated: number;
  }> = {}) => insertSession.run({
    runId, id, model: 'model-a', source: id, observed: now, usageSource: null,
    credits: null, premium: null, created: start, updated: now, ...patch,
  });
  const cost = (runId: string, id: string, patch: Partial<{
    stage: string; source: string; sourceId: string; credits: number | null; premium: number | null;
    coverage: number | null; premiumCoverage: number | null; marker: number;
  }> = {}) => insertCost.run({ runId, id, stage: 'planning', source: 'tasks_api', sourceId: id,
    credits: 10, premium: 1, coverage: 10, premiumCoverage: 1, marker: 1, ...patch });
  return { db, store, session, cost };
}
const scope = { requesterId: 'owner', connectionIds: ['connection'], range: '1h' as const, now };

it('separates selected, range and whole-run spend and binds signed pages to requester and filters', () => {
  const { db, store, session, cost } = fixture();
  try {
    const ids = Array.from({ length: 3 }, (_, i) => store.createRun(runInput(i + 1)));
    for (const [i, id] of ids.entries()) {
      session(id, `s${i}`, { model: 'model-a' });
      cost(id, `s${i}`, { credits: 100, coverage: 100 });
    }
    session(ids[0]!, 'other-model', { model: 'model-b' });
    cost(ids[0]!, 'other-model', { stage: 'review', credits: 1, coverage: 1 });
    session(ids[0]!, 'older', { observed: start - 1, created: start - 2, updated: start - 1 });
    cost(ids[0]!, 'older', { credits: 7, coverage: 7 });
    const privateRun = store.createRun(runInput(5, { requesterId: 'other' }));
    session(privateRun, 'private');
    const connection = { id: 'connection', repoId: 'repo', name: 'org/repo', provider: 'github' as const,
      host: 'github.com', repositoryUrl: 'https://github.com/org/repo', accountLabel: 'owner',
      state: 'connected' as const, access: 'checked' as const };
    const reads = createInsightsReads({ store, connections: () => ({ items: [connection] }),
      access: () => 'valid', cursorKey: new Uint8Array(32).fill(3), now: () => now });
    const owner = { id: 'owner' };
    const query = { range: '1h', model: 'model-a', stage: 'planning', bucket: '100-300', limit: '1' };
    expect(reads.insights(owner, { range: '1h' }).totals.runs).toBe(3);
    expect(reads.insights(owner, { range: '1h', repoId: 'missing' }).totals.runs).toBe(0);
    expect(reads.insightsRuns(owner, { range: '1h', model: 'model-a', stage: 'review' }).items).toEqual([]);
    const review = reads.insightsRuns(owner, { range: '1h', model: 'model-b', stage: 'review', provider: 'other' });
    expect(review.items).toHaveLength(1);
    expect(review.items[0]).toMatchObject({
      credits: 101, sessions: 2, selection: { credits: 1, sessions: 1, unmeasuredSessions: 0,
        byModelStage: [{ model: 'model-b', stage: 'review', credits: 1, sessions: 1 }] },
      wholeRun: { credits: 108, sessions: 3, unmeasuredSessions: 0 },
    });
    expect(reads.insightsRuns(owner, { range: '1h', provider: 'openai' }).items).toHaveLength(0);
    const first = reads.insightsRuns(owner, query);
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = reads.insightsRuns(owner, { ...query, cursor: first.nextCursor! });
    const third = reads.insightsRuns(owner, { ...query, cursor: second.nextCursor! });
    expect(new Set([...first.items, ...second.items, ...third.items].map(({ runId }) => runId)).size).toBe(3);
    expect(third.nextCursor).toBeNull();
    for (const change of [{ range: '7d' }, { repoId: 'repo' }, { model: 'model-b' },
      { stage: 'review' }, { bucket: '0-100' }, { provider: 'other' }]) {
      expect(() => reads.insightsRuns(owner, { ...query, ...change, cursor: first.nextCursor! })).toThrow('INVALID_REQUEST');
    }
    expect(() => reads.insightsRuns({ id: 'other' }, { ...query, cursor: first.nextCursor! })).toThrow('INVALID_REQUEST');
    expect(() => reads.insightsRuns(owner, { ...query, cursor: `${first.nextCursor}x` })).toThrow('INVALID_REQUEST');
    const withheld = createInsightsReads({ store, connections: () => ({ items: [connection] }),
      access: () => 'unverified', cursorKey: new Uint8Array(32), now: () => now });
    expect(withheld.insightsRuns(owner, { range: '1h' }).items).toEqual([]);
    db.prepare('UPDATE run_sessions SET observed_at=? WHERE run_id=?').run(now + 1, second.items[0]!.runId);
    expect(() => reads.insightsRuns(owner, { ...query, cursor: first.nextCursor! })).toThrow('SNAPSHOT_CHANGED');
  } finally { db.close(); }
});

it('counts distinct runs per attributed stage across two known models and excludes unknown allocations', () => {
  const { db, store, session, cost } = fixture();
  try {
    const run = store.createRun(runInput(1));
    for (const [model, credits] of [['model-a', 2], ['model-b', 5], ['auto', 100]] as const) {
      session(run, model, { model });
      cost(run, model, { credits, coverage: credits });
    }
    const other = store.createRun(runInput(2));
    session(other, 'unknown-only', { model: 'auto' });
    const summary = summarizeInsights(store, scope);
    expect(summary.stages).toMatchObject([{ stage: 'planning', runs: 2, sessions: 4, credits: 107, unmeasuredRuns: 1 }]);
    expect(summary.attributedStages).toEqual([{
      stage: 'planning', runs: 1, measuredRuns: 1, sessions: 2, credits: 7, averageCreditsPerRun: 7,
      unmeasuredRuns: 0, unmeasuredSessions: 0, premiumRequests: 2,
    }]);
    expect(Value.Check(ApiSchemas.insights, { range: '1h', repositories: [], unchecked: [], ...summary })).toBe(true);
    const selected: unknown[] = [];
    summarizeInsights(store, scope, ({ allocations }) => {
      const portion = selectedUsage(allocations, { range: '1h', stage: 'planning', excludeUnknown: '1' });
      if (portion) selected.push(portion);
    });
    expect(selected).toMatchObject([{ credits: 7, sessions: 2, unmeasuredSessions: 0 }]);
  } finally { db.close(); }
});

it('combines models on a provider at the exact observation boundary without conflating zero and missing', () => {
  const row = { sessionId: '1', model: 'gpt-5', stage: 'planning' as const, credits: 0, premiumRequests: null, unmeasured: false, at: now };
  const rows = [row, { ...row, model: 'o3', credits: null, unmeasured: true, sessionId: '2' }, { ...row, at: now - 1, credits: 8 }];
  const filter = { range: '1h', provider: 'openai', from: new Date(now).toISOString(), to: new Date(now).toISOString() };
  expect(selectedUsage(rows, filter)).toMatchObject({ credits: 0, sessions: 2, unmeasuredSessions: 1 });
  expect(selectedUsage(rows, { ...filter, model: 'o3' })).toMatchObject({ credits: null, sessions: 1 });
  expect(selectedUsage(rows, { ...filter, provider: 'anthropic' })).toBeNull();
});

it('stops the drill projection after the page and resumes at its indexed position', () => {
  const { db, store, session, cost } = fixture();
  try {
    for (let i = 1; i <= 20; i++) {
      const run = store.createRun(runInput(i));
      session(run, `s${i}`);
      cost(run, `s${i}`);
    }
    let visited = 0;
    const positions: unknown[] = [];
    const measured = {
      insightsRevision: store.insightsRevision,
      *insightsMaterials(input: Parameters<typeof store.insightsMaterials>[0]) {
        positions.push(input.after);
        for (const material of store.insightsMaterials(input)) { visited++; yield material; }
      },
    };
    const connection = { id: 'connection', repoId: 'repo', name: 'org/repo', provider: 'github' as const,
      host: 'github.com', repositoryUrl: 'https://github.com/org/repo', accountLabel: 'owner',
      state: 'connected' as const, access: 'checked' as const };
    const reads = createInsightsReads({ store: measured, connections: () => ({ items: [connection] }),
      access: () => 'valid', cursorKey: new Uint8Array(32), now: () => now });
    const first = reads.insightsRuns({ id: 'owner' }, { range: '1h', limit: '1' });
    expect(visited).toBe(2);
    visited = 0;
    const second = reads.insightsRuns({ id: 'owner' }, { range: '1h', limit: '1', cursor: first.nextCursor! });
    expect(visited).toBe(2);
    expect(positions[1]).toEqual({ connectionId: 'connection', repoId: 'repo', id: first.items[0]!.runId });
    expect(second.items[0]!.runId).not.toBe(first.items[0]!.runId);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${insightsMaterialSql(false, true)}`).all({
      requesterId: 'owner', connectionId: 'connection', start, end: now,
      afterRepo: 'repo', afterId: first.items[0]!.runId,
    }) as { detail: string }[];
    expect(plan.some(({ detail }) => detail.includes('(repo_id,id)>(?,?)'))).toBe(true);
    expect(plan.some(({ detail }) => detail.includes('TEMP B-TREE'))).toBe(false);
  } finally { db.close(); }
});

it('seeks to late cursors with and without a repository filter', () => {
  const { db, store, session } = fixture();
  try {
    const ids: string[] = [];
    db.transaction(() => {
      for (let i = 1; i <= 2500; i++) {
        const id = store.createRun(runInput(i));
        ids.push(id);
        session(id, `seek-${i}`);
      }
    })();
    ids.sort();
    let visited = 0;
    db.function('visit_run', (_id: string) => { visited++; return 1; });
    for (const repoFilter of [false, true]) {
      visited = 0;
      const predicate = repoFilter ? 'AND r.id > @afterId' : 'AND (r.repo_id,r.id) > (@afterRepo,@afterId)';
      const sql = insightsMaterialSql(repoFilter, true).replace(predicate, `AND visit_run(r.id) ${predicate}`);
      const params = { requesterId: 'owner', connectionId: 'connection', ...(repoFilter && { repoId: 'repo' }),
        start, end: now, afterRepo: 'repo', afterId: ids[2497]! };
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params) as { detail: string }[];
      expect(plan.some(({ detail }) => detail.includes(repoFilter ? 'id>?' : '(repo_id,id)>(?,?)'))).toBe(true);
      const rows = db.prepare(sql).all(params) as { run_id: string }[];
      expect(rows.map(({ run_id }) => run_id)).toEqual(ids.slice(2498));
      expect(visited).toBeLessThanOrEqual(3);
    }
  } finally { db.close(); }
});

it('continues in order across repositories and checked connections', () => {
  const { db, store, session } = fixture();
  try {
    db.exec(`
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('repo-z','github','github.com','5','8','https://github.com/org/z');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
        VALUES ('connection-z','repo-z','owner','identity',1);
    `);
    const inputs = [
      { connectionId: 'connection', repoId: 'repo' },
      { connectionId: 'connection', repoId: 'repo-z' },
      { connectionId: 'connection-z', repoId: 'repo' },
      { connectionId: 'connection-z', repoId: 'repo-z' },
    ];
    const runs = inputs.map((patch, i) => {
      const id = store.createRun(runInput(i + 1, patch));
      session(id, `cross-${i}`);
      return { ...patch, id };
    });
    const base = { requesterId: 'owner', connectionIds: ['connection-z', 'connection', 'connection'], start, end: now };
    expect([...store.insightsMaterials(base)].map(({ run }) => run.id)).toEqual(runs.map(({ id }) => id));
    for (const [i, after] of runs.entries()) {
      expect([...store.insightsMaterials({ ...base, after })].map(({ run }) => run.id))
        .toEqual(runs.slice(i + 1).map(({ id }) => id));
      for (const repoId of ['repo', 'repo-z']) {
        expect([...store.insightsMaterials({ ...base, repoId, after })].map(({ run }) => run.id))
          .toEqual(runs.slice(i + 1).filter((run) => run.repoId === repoId).map(({ id }) => id));
      }
    }
  } finally { db.close(); }
});

it('projects durable source precedence, reuse, unknown costs and reconciled buckets', () => {
  const { db, store, session, cost } = fixture();
  try {
    const first = store.createRun(runInput(1));
    session(first, 'p1', { source: 'shared', observed: start });
    session(first, 'p2', { source: 'shared', model: 'model-b', observed: now });
    session(first, 'missing', { source: null, model: '  ', observed: null });
    cost(first, 'p1', { sourceId: 'shared', credits: 40, coverage: 40, marker: 1 });
    cost(first, 'p1', { source: 'sdk', sourceId: 'shared', credits: 90, coverage: 90, marker: 2 });
    cost(first, 'p2', { sourceId: 'shared', stage: 'review', credits: 60, coverage: 100, marker: 3 });
    const second = store.createRun(runInput(2));
    session(second, 'no-cost');
    const third = store.createRun(runInput(3));
    session(third, 'zero');
    cost(third, 'zero', { credits: 0, coverage: 0, premium: null, premiumCoverage: null });
    const ignored = store.createRun(runInput(4));
    session(ignored, 'old', { observed: start - 1 });
    session(ignored, 'future', { observed: now + 1 });
    const otherOwner = store.createRun(runInput(5, { requesterId: 'other' }));
    session(otherOwner, 'private');
    const otherConnection = store.createRun(runInput(6, { connectionId: 'not-allowed' }));
    session(otherConnection, 'withheld');

    const runs: number[] = [];
    const summary = summarizeInsights(store, scope, ({ run }) => runs.push(run.credits ?? -1));
    expect(runs.sort((a, b) => a - b)).toEqual([-1, 0, 100]);
    expect(summary.totals).toEqual({ runs: 3, measuredRuns: 2, sessions: 5, credits: 100, averageCreditsPerRun: 50,
      premiumRequests: 2, unmeasuredRuns: 2, unmeasuredSessions: 2 });
    expect(summary.costBuckets.map(({ runs: n, credits }) => [n, credits])).toEqual([[1, 0], [1, 100], [0, 0], [0, 0]]);
    expect(summary.models.find(({ model }) => model === 'model-a')?.credits).toBe(40);
    expect(summary.models.find(({ model }) => model === 'model-b')?.credits).toBe(60);
    expect(summary.models.find(({ model }) => model === 'Unknown')).toMatchObject({ credits: null, unmeasuredSessions: 1 });
    expect(summary.stages.find(({ stage }) => stage === 'review')?.credits).toBe(60);
    expect(summary.modelStages.find(({ model, stage }) => model === 'model-b' && stage === 'review')?.credits).toBe(60);
    expect(Value.Check(ApiSchemas.insights, { range: '1h', repositories: [], unchecked: [], ...summary })).toBe(true);
    expect(summarizeInsights(store, { ...scope, repoId: 'other' }).totals.averageCreditsPerRun).toBeNull();
    expect(summarizeInsights(store, { ...scope, connectionIds: [] }).totals.runs).toBe(0);
  } finally { db.close(); }
});

it('keeps unresolved cumulative coverage in Unknown rather than assigning it to a stage', () => {
  const { db, store, session, cost } = fixture();
  try {
    const run = store.createRun(runInput(1));
    session(run, 'one', { source: 'shared' });
    session(run, 'two', { source: 'shared' });
    cost(run, 'one', { sourceId: 'shared', credits: 2, coverage: 2 });
    cost(run, 'two', { sourceId: 'shared', stage: 'review', credits: null, coverage: 5, marker: 2 });
    const summary = summarizeInsights(store, scope);
    expect(summary.totals).toMatchObject({ credits: 5, unmeasuredRuns: 1, unmeasuredSessions: 1 });
    expect(summary.stages.find(({ stage }) => stage === 'review')?.credits).toBeNull();
    expect(summary.stages.find(({ stage }) => stage === 'unknown')?.credits).toBe(3);
    summarizeInsights(store, scope, ({ allocations, run }) => {
      expect(selectedUsage(allocations, { range: '1h', provider: 'unknown' })).toMatchObject({ credits: 3, sessions: 1 });
      expect(selectedUsage(allocations, { range: '1h' })).toMatchObject({ credits: 5, sessions: 2 });
      expect(run.wholeRun).toMatchObject({ credits: 5, sessions: 2, unmeasuredSessions: 1 });
    });
    expect(summary.models.find(({ model }) => model === 'Unknown')?.credits).toBe(3);
    expect(summary.costBuckets[0]).toMatchObject({ runs: 1, credits: 5 });
  } finally { db.close(); }
});

it('retains in-window reused coverage when the first session was created before the window', () => {
  const { db, store, session, cost } = fixture();
  try {
    const run = store.createRun(runInput(1));
    session(run, 'one', { source: 'shared', created: start - 100, observed: start });
    session(run, 'two', { source: 'shared', observed: now });
    cost(run, 'one', { sourceId: 'shared', credits: 2, coverage: 2 });
    cost(run, 'two', { sourceId: 'shared', credits: null, coverage: 5, marker: 2 });
    const summary = summarizeInsights(store, scope);
    expect(summary.totals).toMatchObject({ credits: 5, unmeasuredSessions: 1 });
    expect(summary.models.find(({ model }) => model === 'Unknown')?.credits).toBe(3);
    expect(summary.costBuckets[0]).toMatchObject({ runs: 1, credits: 5 });
  } finally { db.close(); }
});

it('does not attribute old task checkpoints or unresolved auto selection to a model', () => {
  const { db, store, session, cost } = fixture();
  try {
    const run = store.createRun(runInput(1));
    session(run, 'switched', { source: 'new-task', model: 'new-model' });
    cost(run, 'switched', { sourceId: 'old-task', credits: 2, coverage: 2 });
    cost(run, 'switched', { sourceId: 'new-task', credits: 3, coverage: 3, marker: 2 });
    session(run, 'automatic', { source: 'auto-task', model: ' auto ' });
    cost(run, 'automatic', { sourceId: 'auto-task', credits: 7, coverage: 7 });
    const summary = summarizeInsights(store, scope);
    expect(summary.totals.credits).toBe(12);
    expect(summary.models).toEqual([expect.objectContaining({ model: 'Unknown', credits: 12 })]);
  } finally { db.close(); }
});

it('treats provider-selected models without provenance as Unknown', () => {
  const { db, store, session, cost } = fixture();
  try {
    const run = store.createRun(runInput(1));
    session(run, 'resolver', { model: 'configured-model' });
    session(run, 'stale', { model: 'old-model', source: 'new-task' });
    session(run, 'observed', { model: 'provider-model' });
    db.prepare("UPDATE run_sessions SET role='resolver',model_source='configured' WHERE id='resolver'").run();
    db.prepare("UPDATE run_sessions SET role='resolver' WHERE id='stale'").run();
    db.prepare("UPDATE run_sessions SET role='resolver',model_source='provider' WHERE id='observed'").run();
    cost(run, 'resolver', { credits: 2, coverage: 2 });
    cost(run, 'stale', { sourceId: 'new-task', credits: 3, coverage: 3 });
    cost(run, 'observed', { credits: 4, coverage: 4 });
    const summary = summarizeInsights(store, scope);
    expect(summary.models.find(({ model }) => model === 'Unknown')?.credits).toBe(5);
    expect(summary.models.find(({ model }) => model === 'provider-model')?.credits).toBe(4);
    expect(summary.totals.credits).toBe(9);
  } finally { db.close(); }
});

it('does not pull reused historical coverage across the window boundary', () => {
  const { db, store, session, cost } = fixture();
  try {
    const run = store.createRun(runInput(1));
    session(run, 'old', { source: 'shared', created: start - 100, observed: start - 1 });
    session(run, 'new', { source: 'shared', created: start, observed: start });
    cost(run, 'old', { sourceId: 'shared', credits: 2, coverage: 2 });
    cost(run, 'new', { sourceId: 'shared', stage: 'review', credits: null, coverage: 5, marker: 2 });
    const summary = summarizeInsights(store, scope);
    expect(summary.totals).toMatchObject({ runs: 1, credits: null, measuredRuns: 0, unmeasuredSessions: 1,
      averageCreditsPerRun: null });
    expect(summary.costBuckets.map(({ runs }) => runs)).toEqual([0, 0, 0, 0]);
  } finally { db.close(); }
});

it('uses SDK fallback and normalizes unsupported attribution without inventing costs', () => {
  const { db, store, session, cost } = fixture();
  try {
    const run = store.createRun(runInput(1));
    session(run, 'measured');
    cost(run, 'measured', { source: 'sdk', credits: 7, coverage: 7 });
    cost(run, 'measured', { source: 'tasks_api', credits: null, premium: null, coverage: null, premiumCoverage: null });
    session(run, 'unknown', { source: null, model: ' ', observed: null });
    db.pragma('ignore_check_constraints=ON');
    db.prepare("UPDATE run_sessions SET role='unsupported' WHERE id='unknown'").run();
    const summary = summarizeInsights(store, scope);
    expect(summary.totals).toMatchObject({ credits: 7, unmeasuredRuns: 1, unmeasuredSessions: 1 });
    expect(summary.modelStages.find(({ model, stage }) => model === 'Unknown' && stage === 'unknown'))
      .toMatchObject({ credits: null, averageCreditsPerRun: null, sessions: 1 });
  } finally { db.close(); }
});

it('bounds candidate reads by scope and streams long run histories without a global sort', () => {
  const { db, store, session, cost } = fixture();
  try {
    db.exec("INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url) " +
      "VALUES ('other-repo','github','github.com','5','8','https://github.com/org/other')");
    db.transaction(() => {
      for (let i = 1; i <= 2500; i++) {
        const patch = i <= 100 ? {} : i <= 900 ? { repoId: 'other-repo' }
          : i <= 1700 ? { requesterId: 'other' } : { connectionId: 'not-allowed' };
        const run = store.createRun(runInput(i, patch));
        for (let j = 0; j < (i <= 100 ? 12 : 1); j++) {
          session(run, `s${i}-${j}`, { observed: j === 0 ? now : start - 1 });
          cost(run, `s${i}-${j}`);
        }
      }
    })();
    for (const repoFilter of [false, true]) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${insightsMaterialSql(repoFilter)}`).all({
        requesterId: 'owner', connectionId: 'connection', ...(repoFilter && { repoId: 'repo' }), start, end: now,
      }) as { detail: string }[];
      const details = plan.map(({ detail }) => detail);
      expect(details).toEqual(expect.arrayContaining([
        expect.stringMatching(repoFilter
          ? /SEARCH r USING INDEX runs_insights_scope \(requester_id=\? AND connection_id=\? AND repo_id=\?\)/
          : /SEARCH r USING INDEX runs_insights_scope \(requester_id=\? AND connection_id=\?\)/),
        expect.stringMatching(/SEARCH candidate USING COVERING INDEX run_sessions_insights_scope/),
        expect.stringMatching(/SEARCH s USING INDEX run_sessions_insights_order/),
        expect.stringMatching(/SEARCH c USING INDEX run_cost_checkpoints_by_session \(run_id=\? AND run_session_id=\?\)/),
      ]));
      expect(details.findIndex((detail) => detail.includes('SEARCH candidate')))
        .toBeLessThan(details.findIndex((detail) => detail.includes('SEARCH s USING')));
      expect(details.some((detail) => detail.includes('TEMP B-TREE'))).toBe(false);
    }
    expect(summarizeInsights(store, { ...scope, repoId: 'repo' }).totals).toMatchObject({ runs: 100, credits: 1000 });
    expect(summarizeInsights(store, scope).totals).toMatchObject({ runs: 900, credits: 9000 });
  } finally { db.close(); }
});

it('does not execute a window scan when no connections are accessible', () => {
  const statements: string[] = [];
  const db = new SQLite(':memory:', { verbose: (sql) => statements.push(String(sql)) });
  try {
    migrate(db);
    const store = createRunStore(db);
    statements.length = 0;
    expect(summarizeInsights(store, { ...scope, connectionIds: [] }).totals.runs).toBe(0);
    expect(statements).toEqual([]);
  } finally { db.close(); }
});

it('rejects malformed or stale Insights cursors and handles unknown stages and non-increasing checkpoint deltas', () => {
  const { db, store, session, cost } = fixture();
  try {
    const run = store.createRun(runInput(1));
    // Session with non-increasing source delta + second session with unmapped role.
    session(run, 's1', { source: 'src-1', model: 'm1', usageSource: 'tasks_api', credits: 10 });
    cost(run, 's1', { stage: 'planning', sourceId: 'src-1', credits: 10, coverage: 10, marker: start - 10 });
    cost(run, 's1', { stage: 'implementation', sourceId: 'src-1', credits: 5, coverage: 5, marker: now });
    db.prepare(`INSERT INTO run_sessions
      (id,run_id,role,work_mode,model,session_id,observed_at,active,usage_source,ai_credits,premium_requests,created_at,updated_at)
      VALUES ('s2',?,'resolver','github_managed','m2','src-2',?,0,null,null,null,?,?)`)
      .run(run, now, now, now);

    // Session with null session_id (no source) and run with no sessions inside window.
    session(run, 's-nosrc', { source: null, model: 'm1', usageSource: 'tasks_api', credits: 3 });
    const emptyRun = store.createRun(runInput(9));
    session(emptyRun, 's-old', { source: 'src-old', model: 'm1', observed: start - 10_000, created: start - 20_000, updated: start - 10_000 });
    cost(emptyRun, 's-old', { stage: 'planning', sourceId: 'src-old', credits: 4, coverage: 4, marker: start - 10_000 });

    const summary = summarizeInsights(store, { requesterId: 'owner', connectionIds: ['connection'], range: '1h', now });
    expect(summary.stages.some((s) => s.stage === 'merge_conflict_solving')).toBe(true);

    let activeConnections: ApiDto<'connections'>['items'] = [{
      id: 'connection', repoId: 'repo', name: 'org/repo', provider: 'github', host: 'github.com',
      repositoryUrl: 'https://github.com/org/repo', accountLabel: 'owner', state: 'connected', access: 'checked',
    }];
    const reads = createInsightsReads({
      store,
      connections: () => ({ items: activeConnections }),
      access: () => 'valid',
      cursorKey: Buffer.from('secret-key'),
      now: () => now,
    });
    const first = reads.insightsRuns({ id: 'owner' }, { range: '7d', limit: '1' });
    expect(first.items).toHaveLength(1);
    expect(() => reads.insightsRuns({ id: 'owner' }, { range: '7d', cursor: 'bad.cursor.extra' }))
      .toThrow('INVALID_REQUEST');
    expect(() => reads.insightsRuns({ id: 'owner' }, { range: '7d', cursor: 'not-valid' }))
      .toThrow('INVALID_REQUEST');

    // Changing accessible connections invalidates previously issued cursors.
    const run2 = store.createRun(runInput(2));
    session(run2, 's3', { source: 'src-3', model: 'm1', usageSource: 'tasks_api', credits: 2 });
    const page1 = reads.insightsRuns({ id: 'owner' }, { range: '7d', limit: '1' });
    expect(page1.nextCursor).not.toBeNull();
    activeConnections = [
      ...activeConnections,
      { ...activeConnections[0]!, id: 'connection-2', name: 'org/repo-2' },
    ];
    expect(() => reads.insightsRuns({ id: 'owner' }, { range: '7d', cursor: page1.nextCursor! }))
      .toThrow('SNAPSHOT_CHANGED');

    // Mid-scan revision drift throws SNAPSHOT_CHANGED (line 91 of insights-reads.ts) + default now() and repoId filter.
    const defaultNowReads = createInsightsReads({
      store,
      connections: () => ({ items: activeConnections }),
      access: () => 'valid',
      cursorKey: Buffer.from('secret-key'),
    });
    expect(defaultNowReads.insights({ id: 'owner' }, { range: '10y', repoId: 'repo' }).range).toBe('10y');
    expect(defaultNowReads.insightsRuns({ id: 'owner' }, { range: '10y', repoId: 'repo' }).items).toBeInstanceOf(Array);

    let revCount = 0;
    const driftingReads = createInsightsReads({
      store: {
        insightsMaterials: store.insightsMaterials.bind(store),
        insightsRevision: () => String(++revCount),
      },
      connections: () => ({ items: activeConnections }),
      access: () => 'valid',
      cursorKey: Buffer.from('secret-key'),
      now: () => now,
    });
    expect(() => driftingReads.insightsRuns({ id: 'owner' }, { range: '7d' })).toThrow('SNAPSHOT_CHANGED');

    // Direct synthetic material exercises all defensive fallback branches in summarizeInsights (insights.ts).
    const baseRun = store.run(run)!;
    const baseSession = store.sessions(run)[0]!;
    const synthetic = summarizeInsights({
      insightsMaterials: function* () {
        // 1. Material with zero sessions in window -> rows.length === 0 continue
        yield { run: baseRun, sessions: [{ ...baseSession, observedAt: start - 50_000, updatedAt: start - 50_000 }], costs: [] };
        // 2. Multi-source session + unknown checkpoint stage + null source + unmapped role with usage + null known remainder
        yield {
          run: baseRun,
          sessions: [
            { ...baseSession, id: 'syn-null-src', role: 'unknown_role' as unknown as typeof baseSession.role, sessionId: 'src-unmapped', observedAt: now, usageSource: 'tasks_api', usage: { aiCredits: 3, premiumRequests: null } },
            { ...baseSession, id: 'syn-multi', sessionId: 'src-different', observedAt: now, usageSource: 'tasks_api', usage: { aiCredits: 8, premiumRequests: 2 } },
            { ...baseSession, id: 'syn-share', sessionId: 'src-a', observedAt: now, usageSource: 'tasks_api', usage: { aiCredits: 8, premiumRequests: 2 } },
            { ...baseSession, id: 'syn-unmapped', role: 'unknown_role' as unknown as typeof baseSession.role, sessionId: null, observedAt: now, usageSource: null, usage: null },
          ],
          costs: [
            { id: 1, runId: run, stage: 'weird_stage' as unknown as 'planning', runSessionId: 'syn-multi', source: 'tasks_api', sourceId: 'src-a', usage: { aiCredits: null, premiumRequests: 1 }, sourceCoverage: { aiCredits: 8, premiumRequests: 2 }, observationMarker: now, createdAt: now, updatedAt: now },
            { id: 2, runId: run, stage: 'planning', runSessionId: 'syn-multi', source: 'tasks_api', sourceId: 'src-b', usage: { aiCredits: 2, premiumRequests: null }, sourceCoverage: { aiCredits: 2, premiumRequests: null }, observationMarker: now, createdAt: now, updatedAt: now },
          ],
        };
      },
    }, { requesterId: 'owner', connectionIds: ['connection'], range: '1h', now });
    expect(synthetic.totals.runs).toBe(1);
    expect(synthetic.models.some((m) => m.model === 'Unknown')).toBe(true);
    expect(synthetic.stages.some((s) => s.stage === 'unknown')).toBe(true);
  } finally { db.close(); }
});

it('projects timeline, prior totals, distribution percentiles, top runs, runtimes, outcomes and extended drill filters', () => {
  const { db, store, session, cost } = fixture();
  try {
    const r1 = store.createRun(runInput(1, { workMode: 'github_managed', title: 'Alpha run' }));
    const r2 = store.createRun(runInput(2, { workMode: 'factory_managed', title: 'Beta run' }));
    const rPrior = store.createRun(runInput(3, { workMode: 'github_managed', title: 'Prior run' }));
    db.prepare("UPDATE runs SET state='completed' WHERE id=?").run(r1);
    db.prepare("UPDATE runs SET state='failed' WHERE id=?").run(r2);

    session(r1, 's1', { model: 'model-a', observed: start + 60_000 });
    cost(r1, 's1', { stage: 'planning', credits: 20, coverage: 20 });
    session(r1, 's1b', { model: 'Unknown', observed: start + 60_000 });
    cost(r1, 's1b', { stage: 'implementation', credits: 80, coverage: 80 });

    session(r2, 's2', { model: 'model-b', observed: now });
    cost(r2, 's2', { stage: 'review', credits: 400, coverage: 400 });

    session(rPrior, 'sp', { model: 'model-a', observed: start - 60_000, created: start - 60_000, updated: start - 60_000 });
    cost(rPrior, 'sp', { stage: 'planning', credits: 50, coverage: 50 });

    const connection = { id: 'connection', repoId: 'repo', name: 'org/repo', provider: 'github' as const,
      host: 'github.com', repositoryUrl: 'https://github.com/org/repo', accountLabel: 'owner',
      state: 'connected' as const, access: 'checked' as const };
    const reads = createInsightsReads({ store, connections: () => ({ items: [connection] }),
      access: () => 'valid', cursorKey: new Uint8Array(32).fill(5), now: () => now });
    const owner = { id: 'owner' };

    const result = reads.insights(owner, { range: '1h' });
    expect(Value.Check(ApiSchemas.insights, result)).toBe(true);
    expect(result.timeline).toHaveLength(6);
    expect(result.timeline![0]!.credits).toBe(100);
    expect(result.timeline![5]!.credits).toBe(400);
    expect(result.priorTotals?.credits).toBe(50);
    expect(result.priorTotals?.timelineCredits).toHaveLength(6);
    expect(result.distribution?.medianCredits).toBe(250);
    expect(result.distribution?.p90Credits).toBe(400);
    expect(result.distribution?.runPoints).toHaveLength(2);
    expect(result.topRuns?.map((r) => r.runId)).toEqual([r2, r1]);
    expect(result.repoBreakdown).toHaveLength(1);
    expect(result.runtimes?.map((r) => r.workMode)).toEqual(['github_managed', 'factory_managed']);
    expect(result.outcomes?.map((o) => o.state).sort()).toEqual(['completed', 'failed']);

    // Filter by time bucket (from/to)
    const firstBucket = result.timeline![0]!;
    const bucketRuns = reads.insightsRuns(owner, { range: '1h', from: firstBucket.startAt, to: firstBucket.endAt });
    expect(bucketRuns.items.map((r) => r.runId)).toEqual([r1]);
    expect(bucketRuns.items[0]!.workMode).toBe('github_managed');
    expect(bucketRuns.items[0]!.stageCredits).toHaveLength(2);

    // Filter by workMode, state, and excludeUnknown
    expect(reads.insightsRuns(owner, { range: '1h', workMode: 'factory_managed' }).items.map((r) => r.runId)).toEqual([r2]);
    expect(reads.insightsRuns(owner, { range: '1h', state: 'failed' }).items.map((r) => r.runId)).toEqual([r2]);
    expect(reads.insightsRuns(owner, { range: '1h', model: 'Unknown', excludeUnknown: '1' }).items).toEqual([]);
    expect(reads.insightsRuns(owner, { range: '1h', excludeUnknown: '1' }).items).toHaveLength(2);

    // Invalid time bounds rejected
    expect(() => reads.insightsRuns(owner, {
      range: '1h', from: new Date(now).toISOString(), to: new Date(start).toISOString(),
    })).toThrow('INVALID_REQUEST');

    // Empty connections returns empty priorTotals without scanning
    const emptyReads = createInsightsReads({ store, connections: () => ({ items: [] }),
      access: () => 'valid', cursorKey: new Uint8Array(32).fill(5), now: () => now });
    expect(emptyReads.insights(owner, { range: '1h' }).priorTotals?.credits).toBeNull();
  } finally { db.close(); }
});
