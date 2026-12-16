import Value from 'typebox/value';
import { expect, expectTypeOf, it } from 'vitest';
import { ATTACHMENT_MAX_COUNT } from '../attachments.js';
import { InstanceSettings, UpdateInstanceSettings } from '../slices/settings/schemas.js';
import { ApiSchemas as s, type ApiDto } from './schemas.js';

it('requires the reviewed head and opaque base and file identities, never a path or branch', () => {
  const row = { headSha: 'a'.repeat(40), fileId: 'b'.repeat(64) };
  const query = { ...row, baseSnapshot: 'c'.repeat(64), fileProof: 'd'.repeat(64) };
  expect(Value.Check(s.runPullFileQuery, row)).toBe(false);
  expect(Value.Check(s.runPullFileQuery, query)).toBe(true);
  for (const invalid of [{ path: 'anything' }, { fileId: 'c'.repeat(40) }, { headSha: 'main' }, { ref: 'HEAD' },
    { baseSnapshot: 'main' }, { fileProof: '' }, { baseRef: 'main' }]) {
    expect(Value.Check(s.runPullFileQuery, { ...query, ...invalid })).toBe(false);
  }
  const preview = { ...row, source: { state: 'text', text: '' }, diff: { state: 'unavailable' } };
  expect(Value.Check(s.runPullFile, preview)).toBe(true);
  expect(Value.Check(s.runPullFile, { ...preview, diff: { state: 'removed', text: '' } })).toBe(false);
});

it('bounds publication receipts by the shared attachment limit without changing legacy requests', () => {
  const receiptIds = Array.from({ length: ATTACHMENT_MAX_COUNT }, (_, index) => `receipt-${index}`);
  const issue = { title: 'Issue', attachmentBatchId: 'batch', attachmentReceiptIds: receiptIds };
  expect(Value.Check(s.createIssue, { title: 'Issue' })).toBe(true);
  expect(Value.Check(s.createIssue, issue)).toBe(true);
  expect(Value.Check(s.createIssue, { ...issue, attachmentReceiptIds: [...receiptIds, 'extra'] })).toBe(false);
});

it('strictly validates task starts, paging, and purpose-specific authorization intents', () => {
  const start = { startRequestId: 'request-1', workItemKey: '42', copilotAccountId: 'copilot-1' };
  expect(Value.Check(s.startTask, start)).toBe(true);
  expect(Value.Check(s.startTask, { ...start, requesterId: 'user-1' })).toBe(false);
  expect(Value.Check(s.startTask, { startRequestId: 'r', workItemKey: '42' })).toBe(false);
  expect(Value.Check(s.paging, { limit: '101' })).toBe(false);
  expect(Value.Check(s.paging, { limit: '100' })).toBe(true);
  const intent = { intent: 'sign_in', hostId: 'github' };
  expect(Value.Check(s.authorizationIntent, intent)).toBe(true);
  for (const extra of ['issuer', 'authorizationUrl', 'token', 'connectionId']) {
    expect(Value.Check(s.authorizationIntent, { ...intent, [extra]: 'unexpected' })).toBe(false);
  }
  expect(Value.Check(s.authorizationIntent, { intent: 'connect', repositoryUrl: 'https://github.com/org/repo' })).toBe(true);
  expect(Value.Check(s.authorizationIntent, { intent: 'connect', repositoryUrl: 'https://user:secret@github.com/repo' })).toBe(false);
});

it('preserves nullable titles and distinguishes inaccessible data from known empty data', () => {
  expect(Value.Check(s.activeSessions, {
    repositories: [{ id: 'r', name: 'Repo', provider: 'github' }],
    unchecked: [],
    sessions: [{
      sessionId: 't', owner: { kind: 'task', taskId: 't' }, repoId: 'r', workItemKey: '42', title: null, issueUrl: null,
      state: 'unverified', blocker: null,
    }],
  })).toBe(true);
  expect(Value.Check(s.issues, { freshness: 'unavailable', items: [], nextCursor: null, fetchedAt: null })).toBe(false);
  expect(Value.Check(s.issues, { freshness: 'unavailable', items: null, nextCursor: null, fetchedAt: null })).toBe(true);
  expect(Value.Check(s.issues, { freshness: 'syncing', items: null, nextCursor: null, fetchedAt: null })).toBe(true);
});

it('does not include checks in repository pull-request snapshots', () => {
  const pull = {
    key: '1', title: 'Pull', url: 'https://github.com/org/repo/pull/1', sourceBranch: 'topic', targetBranch: 'main',
    state: 'active', draft: false, author: null, origin: 'unknown', session: null,
  };
  const snapshot = { freshness: 'current', items: [pull], nextCursor: null, fetchedAt: '2026-11-27T00:00:00Z' };
  expect(Value.Check(s.pullRequests, snapshot)).toBe(true);
  expect(Value.Check(s.pullRequests, { ...snapshot, items: [{ ...pull, checks: null }] })).toBe(false);
});

it('validates optional normalized issue close reasons', () => {
  const issue = {
    key: '42', title: 'Closed issue', url: 'https://github.com/org/repo/issues/42', state: 'closed',
    author: null, createdAt: '2026-12-06T00:00:00.000Z', assignees: [], revision: null,
    taskId: null, linkedPr: null, launch: { available: false, reasonCode: 'ISSUE_CLOSED' },
  };
  const snapshot = (item: object) => ({ freshness: 'current', items: [item], nextCursor: null, fetchedAt: issue.createdAt });
  expect(Value.Check(s.issues, snapshot(issue))).toBe(true);
  expect(Value.Check(s.issues, snapshot({ ...issue, closeReason: null }))).toBe(true);
  for (const closeReason of ['completed', 'not_planned', 'reopened']) {
    expect(Value.Check(s.issues, snapshot({ ...issue, closeReason }))).toBe(true);
  }
  expect(Value.Check(s.issues, snapshot({ ...issue, closeReason: 'unknown' }))).toBe(false);
});

it('validates the Copilot AI-credit balance without confusing request quota or deriving usage', () => {
  const catalog = (credits: unknown) => ({ models: [], quota: [], credits });
  const finite = { unit: 'ai_credits', used: 12.5, limit: 100, unlimited: false, resetsAt: '2026-12-01T00:00:00Z' };
  expect(Value.Check(s.copilotCatalog, catalog(finite))).toBe(true);
  expect(Value.Check(s.copilotCatalog, catalog({ ...finite, used: 0, limit: 0 }))).toBe(true);
  expect(Value.Check(s.copilotCatalog, catalog({ ...finite, used: 120, limit: 100 }))).toBe(true);
  expect(Value.Check(s.copilotCatalog, catalog({ ...finite, limit: null, unlimited: true }))).toBe(true);
  expect(Value.Check(s.copilotCatalog, catalog(null))).toBe(true);
  for (const invalid of [
    undefined, { ...finite, unit: 'requests' }, { ...finite, used: -1 }, { ...finite, limit: -1 },
    { ...finite, limit: 100, unlimited: true }, { ...finite, unlimited: undefined },
    { ...finite, resetsAt: 'not-a-date' }, { ...finite, raw: 'not-for-ui' },
  ]) {
    expect(Value.Check(s.copilotCatalog, catalog(invalid))).toBe(false);
  }
});

it('run schemas accept the documented shapes', () => {
  const available = { available: true };
  const unavailable = { available: false, reasonCode: 'ACTION_UNAVAILABLE' };
  const runOptions = {
    copilotAccountId: 'copilot-1', start: available,
    workModes: { github_managed: available, factory_managed: { available: false, reasonCode: 'MODE_DISABLED' } },
    models: {
      availability: available,
      items: [{
        id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['low', 'high'],
        workModes: ['github_managed', 'factory_managed'],
      }],
    },
    defaults: {
      workMode: 'factory_managed', planner: { model: 'claude-opus-4.5' }, implementer: { model: 'gpt-5', reasoningEffort: 'high' },
      reviewer: { model: 'claude-sonnet-4.5' }, merger: { model: 'gpt-5-mini' },
    },
    limits: {
      maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2,
      maxConflictAttempts: 3, conflictStageMs: 1_800_000,
    },
  };
  const startRun = {
    startRequestId: 'start-1', workItemKey: '42', copilotAccountId: 'copilot-1', workMode: 'github_managed',
    planner: { model: 'claude-opus-4.5' }, implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    merger: { model: 'gpt-5-mini' },
  };
  const plan = {
    revision: 2, summary: 'Split search into an API and a UI piece.',
    pieces: [
      { id: 'api', title: 'Search API', scope: 'Server routes', acceptanceChecks: ['Route tests pass'], dependsOn: [] },
      { id: 'ui', title: 'Search UI', scope: 'Web page', acceptanceChecks: [], dependsOn: ['api'] },
    ],
    decision: null, feedback: null,
    documents: {
      headSha: 'abc123', plan: 'https://github.com/org/repo/blob/abc123/docs/plans/issue-42/plan.md',
      adr: 'https://github.com/org/repo/blob/abc123/docs/plans/issue-42/adr.md',
    },
    outsideFiles: 1,
  };
  const runDetail = {
    run: {
      runId: 'run-1', workItemKey: '42', title: 'Add search', issueUrl: 'https://github.com/org/repo/issues/42', state: 'working',
      workMode: 'factory_managed', pieceCounts: { in_review: 1, ready: 1 }, liveSessions: 1,
      usage: { measured: 1.5, unmeasuredSessions: 1 }, updatedAt: '2026-11-28T10:05:00Z',
    },
    pull: { number: 44, url: 'https://github.com/org/repo/pull/44' },
    planner: { model: 'claude-opus-4.5', reasoningEffort: null },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'claude-sonnet-4.5', reasoningEffort: null, sameFamily: false },
    merger: { model: 'gpt-5-mini', reasoningEffort: null },
    attention: null,
    conflictAttempts: [{
      attempt: 1, trigger: 'owner', guidance: 'Preserve the async implementation.', mergerModel: 'gpt-5-mini',
      observedModel: null, expectedBaseSha: 'base-1', expectedHeadSha: 'head-1', state: 'requested', outcome: null,
      problemCode: null, problemNote: null, createdAt: '2026-11-28T10:04:00Z', updatedAt: '2026-11-28T10:04:00Z',
    }],
    plan: { ...plan, decision: 'approve' },
    previousPlan: { ...plan, revision: 1, decision: 'request_changes', feedback: 'Split the UI out.', documents: null, outsideFiles: null },
    revisionsLeft: 1,
    pieces: [{
      id: 'api', ordinal: 1, title: 'Search API', state: 'in_review', blocker: null, dependsOn: [], label: 'Reviewing',
      issue: { number: 43, url: 'https://github.com/org/repo/issues/43' },
      pr: { number: 44, url: 'https://github.com/org/repo/pull/44', headSha: 'a1b2c3' },
      checks: 'passed', checkCounts: { passed: 4, total: 4 }, round: 1, openFindings: null,
      review: { verdict: 'approve', findings: [{ severity: 'low', path: 'src/search.ts', line: 3, summary: 'Rename the route.' }] },
      blockerNote: null, note: 'The plan documents changed after approval.',
      previousPrs: [{ number: 41, url: 'https://github.com/org/repo/pull/41' }],
      actions: { retryPiece: { available: false, reasonCode: 'PIECE_BUSY' }, retryReview: available },
    }],
    sessions: [{
      id: 'session-1', role: 'reviewer', pieceId: 'api', model: 'claude-sonnet-4.5', state: 'in_progress',
      observedAt: '2026-11-28T10:04:00Z', url: null, usage: { source: 'sdk', aiCredits: null, premiumRequests: 1 },
    }],
    actions: {
      approve: unavailable, requestChanges: unavailable, reject: unavailable, retryPlanning: unavailable,
      recheck: available, stop: available,
    },
    activity: [{ at: '2026-11-28T10:04:00Z', kind: 'state', label: 'Reviewing Search API', pieceId: 'api' }],
    observedAt: '2026-11-28T10:04:00Z',
  };
  const changes = { requestId: 'decision-1', revision: 2, decision: 'request_changes', feedback: 'Keep one piece.' };
  const retryPiece = { requestId: 'action-1', action: 'retry_piece', pieceId: 'api' };
  expect(Value.Check(s.runOptions, runOptions)).toBe(true);
  expect(Value.Check(s.startRun, startRun)).toBe(true);
  expect(Value.Check(s.startRun, { ...startRun, customInstructions: 'Use small commits.\nAdd focused tests.' })).toBe(true);
  expect(Value.Check(s.startRun, { ...startRun, customInstructions: '🧪'.repeat(4_000) })).toBe(true);
  expect(Value.Check(s.startRun, { ...startRun, customInstructions: '🧪'.repeat(4_001) })).toBe(false);
  expect(Value.Check(s.startRun, { ...startRun, customInstructions: 'safe\u0000unsafe' })).toBe(false);
  expect(Value.Check(s.startRun, { ...startRun, customInstructions: 'x'.repeat(4_001) })).toBe(false);
  expect(Value.Check(s.runDetail, runDetail)).toBe(true);
  const [piece] = runDetail.pieces;
  const finding = { severity: 'low', path: 'src/search.ts', summary: 'Rename the route.' };
  const reviewed = (findings: unknown[]) => ({ ...runDetail, pieces: [{ ...piece, review: { verdict: 'approve', findings } }] });
  expect(Value.Check(s.runDetail, reviewed(Array.from({ length: 20 }, () => finding)))).toBe(true);
  expect(Value.Check(s.runDetail, reviewed(Array.from({ length: 21 }, () => finding)))).toBe(false);
  expect(Value.Check(s.runDetail, reviewed([{ ...finding, suggestion: 'Rename it.' }]))).toBe(false);
  expect(Value.Check(s.planDecision, changes)).toBe(true);
  expect(Value.Check(s.runAction, retryPiece)).toBe(true);
  expect(Value.Check(s.runAction, {
    requestId: 'action-2', action: 'retry_conflicts', guidance: 'Preserve the asynchronous parser.',
  })).toBe(true);
  expect(Value.Check(s.runAction, {
    requestId: 'action-2', action: 'retry_conflicts', guidance: '🧪'.repeat(4_001),
  })).toBe(false);
  expect(Value.Check(s.runAction, { requestId: 'action-2', action: 'retry_conflicts', guidance: '' })).toBe(false);
  const defaults = {
    workMode: null, plannerModel: null, implementerModel: 'gpt-5', reviewerModel: null, mergerModel: null,
  };
  expect(Value.Check(s.runDefaults, defaults)).toBe(true);
  expect(Value.Check(s.runDefaults, { ...defaults, mergerModel: 'claude-sonnet-4.5' })).toBe(true);
  expect(Value.Check(s.runDefaults, { ...defaults, mergerModel: '' })).toBe(false);
  expect(Value.Check(s.runDefaults, { ...defaults, mergerModel: 'x'.repeat(129) })).toBe(false);
  expect(Value.Check(s.startRun, { ...startRun, merger: { model: '' } })).toBe(false);
  expect(Value.Check(s.startRun, { ...startRun, merger: { model: 'x'.repeat(129) } })).toBe(false);
  expect(Value.Check(s.planDecision, { requestId: 'decision-1', revision: 2, decision: 'request_changes' })).toBe(false);
  expect(Value.Check(s.planDecision, { requestId: 'decision-1', revision: 2, decision: 'request_changes', feedback: '   \n\t  ' })).toBe(false);
  expect(Value.Check(s.startRun, { ...startRun, workMode: 'hybrid' })).toBe(false);
  expect(Value.Check(s.runAction, { requestId: 'action-1', action: 'retry_piece' })).toBe(false);
});

it('carries the run row, operations, session owners and issue runs in the shapes the spec gives', () => {
  const row = {
    runId: 'run-1', workItemKey: '42', title: 'Add search', issueUrl: 'https://github.com/org/repo/issues/42', state: 'working',
    workMode: 'github_managed', pieceCounts: { filed: 1, merged: 2 }, liveSessions: 0,
    usage: { measured: null, unmeasuredSessions: 3 }, updatedAt: '2026-11-28T10:05:00Z',
  };
  const runs = (item: object) => Value.Check(s.runs, { items: [item], nextCursor: null });
  expect(runs(row)).toBe(true);
  expect(runs({ ...row, pieceCounts: {} })).toBe(true);
  for (const changed of [
    { pieceCounts: { landed: 1 } }, { pieceCounts: { filed: -1 } }, { liveSessions: -1 },
    { usage: { measured: 0, unmeasuredSessions: 0, premiumRequests: 1 } }, { usage: { aiCredits: 1, unmeasuredSessions: 0 } },
    { connectionId: 'conn' }, { pieces: { total: 1, ready: 0, merged: 0 } }, { createdAt: '2026-11-28T10:00:00Z' },
  ]) {
    expect(runs({ ...row, ...changed }), JSON.stringify(changed)).toBe(false);
  }

  const operation = { id: 'op-1', state: 'completed', problemCode: null };
  for (const kind of ['plan_decision', 'run_action', 'stop_run', 'sync_connection']) {
    expect(Value.Check(s.operation, { ...operation, kind }), kind).toBe(true);
  }
  expect(Value.Check(s.operation, { ...operation, kind: 'start_run' })).toBe(false);

  const session = {
    sessionId: 'session-1', owner: { kind: 'task', taskId: 'task-1' }, repoId: 'repo', workItemKey: '42', title: null, issueUrl: null,
    state: 'running', blocker: null,
  };
  const sessions = (...items: object[]) => Value.Check(s.activeSessions, { repositories: [], unchecked: [], sessions: items });
  const planner = { kind: 'run', runId: 'run-1', pieceId: null, role: 'planner' };
  expect(sessions(session, { ...session, sessionId: 'run-1:plan', owner: planner, blocker: 'plan_approval', connectionId: 'conn' })).toBe(true);
  for (const blocker of ['checks_approval', 'deployment_approval', 'agent_waiting']) {
    const owner = { kind: 'run', runId: 'run-1', pieceId: 'p2', role: 'implementer' };
    expect(sessions({ ...session, owner, blocker }), blocker).toBe(true);
  }
  for (const changed of [
    { owner: { kind: 'task' } }, { owner: { kind: 'run', runId: 'run-1', role: 'planner' } },
    { owner: { kind: 'run', runId: 'run-1', pieceId: null, role: 'architect' } }, { owner: { ...planner, taskId: 'task-1' } },
    { taskId: 'task-1' }, { runId: 'run-1' }, { role: 'planner' }, { sessionId: undefined }, { blocker: 'workflow_approval' },
  ]) {
    expect(sessions({ ...session, ...changed }), JSON.stringify(changed)).toBe(false);
  }

  const issue = {
    key: '42', title: 'Add search', url: 'https://github.com/org/repo/issues/42', state: 'open', author: null,
    createdAt: '2026-11-28T10:00:00Z', assignees: [], revision: null, taskId: null, linkedPr: null,
    launch: { available: false, reasonCode: 'PIECE_OF_ACTIVE_RUN' }, run: { runId: 'run-1', relation: 'piece' },
  };
  const issues = (item: object) => Value.Check(s.issues, { freshness: 'current', items: [item], nextCursor: null, fetchedAt: issue.createdAt });
  expect(issues(issue)).toBe(true);
  expect(issues({ ...issue, run: null })).toBe(true);
  expect(Value.Check(s.issueCreated, { issue, description: { format: 'markdown', content: 'Created **details**' } })).toBe(true);
  expect(Value.Check(s.issueCreated, { issue, description: { format: 'markdown', content: '' } })).toBe(true);
  expect(Value.Check(s.issueCreated, { issue })).toBe(false);
  for (const run of [{ runId: 'run-1', relation: 'child' }, { runId: 'run-1' }, 'run-1']) expect(issues({ ...issue, run })).toBe(false);
  expect(issues({ ...issue, runId: 'run-1' })).toBe(false);
});

it('validates the shared Insights windows, cost buckets and paginated run drill contracts', () => {
  for (const range of ['1h', '3h', '6h', '24h', '3d', '7d', '14d', '30d', '3m', '6m', '1y', '3y', '10y']) {
    expect(Value.Check(s.insightsQuery, { range })).toBe(true);
  }
  expect(Value.Check(s.insightsQuery, { range: '2d' })).toBe(false);
  expect(Value.Check(s.insightsRunsQuery, {
    range: '7d', provider: 'openai', model: 'gpt-5', stage: 'implementation', bucket: '100-300', limit: '100', cursor: 'signed-cursor',
  })).toBe(true);
  for (const changed of [
    { range: '2d' }, { stage: 'build' }, { bucket: '100-301' }, { limit: '0' }, { limit: '101' },
    { cursor: '' }, { extra: 'value' }, { provider: 'unsupported' },
  ]) {
    expect(Value.Check(s.insightsRunsQuery, { range: '7d', ...changed }), JSON.stringify(changed)).toBe(false);
  }

  const metrics = {
    runs: 2, measuredRuns: 1, sessions: 3, credits: 125, averageCreditsPerRun: 125,
    premiumRequests: 4, unmeasuredRuns: 1, unmeasuredSessions: 1,
  };
  const bucket = {
    id: '100-300', label: '100 to <300 credits', minimumCredits: 100, maximumCreditsExclusive: 300,
    runs: 1, credits: 125,
  };
  const buckets = [
    {
      id: '0-100', label: '0 to <100 credits', minimumCredits: 0, maximumCreditsExclusive: 100,
      runs: 0, credits: 0,
    },
    bucket,
    {
      id: '300-1000', label: '300 to <1000 credits', minimumCredits: 300, maximumCreditsExclusive: 1000,
      runs: 0, credits: 0,
    },
    {
      id: '1000+', label: '1000+ credits', minimumCredits: 1000, maximumCreditsExclusive: null,
      runs: 0, credits: 0,
    },
  ];
  const summary = {
    range: '7d',
    repositories: [{ id: 'repo-1', connectionId: 'connection-1', name: 'org/repo', provider: 'github' }],
    unchecked: [],
    totals: metrics,
    models: [{ model: 'gpt-5', ...metrics }],
    stages: [{ stage: 'implementation', ...metrics }],
    modelStages: [{ model: 'gpt-5', stage: 'implementation', ...metrics }],
    costBuckets: buckets,
  };
  expect(Value.Check(s.insights, summary)).toBe(true);
  type InsightBuckets = ApiDto<'insights'>['costBuckets'];
  expectTypeOf<InsightBuckets[0]['id']>().toEqualTypeOf<'0-100'>();
  expectTypeOf<InsightBuckets[1]['label']>().toEqualTypeOf<'100 to <300 credits'>();
  expectTypeOf<InsightBuckets[2]['minimumCredits']>().toEqualTypeOf<300>();
  expectTypeOf<InsightBuckets[3]['maximumCreditsExclusive']>().toEqualTypeOf<null>();
  expectTypeOf<InsightBuckets[number]['runs']>().toEqualTypeOf<number>();
  expectTypeOf<InsightBuckets[number]['credits']>().toEqualTypeOf<number>();
  expect(Value.Check(s.insights, { ...summary, costBuckets: buckets.slice(0, 3) })).toBe(false);
  expect(Value.Check(s.insights, { ...summary, costBuckets: [buckets[1], buckets[0], buckets[2], buckets[3]] })).toBe(false);
  expect(Value.Check(s.insights, {
    ...summary, costBuckets: buckets.map((item, index) => index === 1 ? { ...item, maximumCreditsExclusive: 301 } : item),
  })).toBe(false);
  expect(Value.Check(s.insights, {
    ...summary, costBuckets: buckets.map((item, index) => index === 1 ? { ...item, label: '100-300' } : item),
  })).toBe(false);
  expect(Value.Check(s.insights, { ...summary, stages: [{ stage: 'build', ...metrics }] })).toBe(false);

  expect(Value.Check(s.insightsRuns, {
    items: [{
      runId: 'run-1', repoId: 'repo-1', repoName: 'org/repo', workItemKey: '42', title: 'Add analytics',
      issueUrl: 'https://github.com/org/repo/issues/42', state: 'completed', credits: 125, premiumRequests: 4,
      unmeasuredSessions: 1, models: ['gpt-5'], stages: ['implementation'], updatedAt: '2026-12-07T09:00:00Z',
      selection: { credits: 125, sessions: 3, unmeasuredSessions: 1, byModelStage: [
        { model: 'gpt-5', stage: 'implementation', credits: 125, sessions: 3, unmeasuredSessions: 1 },
      ] },
      wholeRun: { credits: 130, sessions: 4, unmeasuredSessions: 1 },
    }],
    nextCursor: 'next-page',
  })).toBe(true);
  expect(Value.Check(s.insightsRuns, { items: [], nextCursor: '' })).toBe(false);
});

it('validates capability-driven issue edit details and rejects ambiguous sparse updates', () => {
  const person = { id: 'u1', displayName: 'Alice' };
  const edit = {
    available: true, revision: 'rev-1', fields: [
      { name: 'title', required: true, generation: 'available', value: 'Old title' },
      {
        name: 'description', required: false, generation: 'available',
        value: { format: 'markdown', content: 'Old body' },
      },
      {
        name: 'labels', required: false, generation: 'available', value: ['bug'], options: ['bug', 'frontend'],
      },
      {
        name: 'assignees', required: false, generation: 'unavailable', value: [person], options: [person],
      },
    ],
  };
  const issue = {
    key: '42', title: 'Old title', url: 'https://github.com/org/repo/issues/42', state: 'open',
    author: null, createdAt: '2026-11-28T10:00:00Z', assignees: [person], revision: 'rev-1',
    taskId: null, linkedPr: null, launch: { available: true },
  };
  expect(Value.Check(s.issue, {
    issue, edit, description: edit.fields[1]!.value, fields: [], related: [], comments: { items: [], nextCursor: null },
  })).toBe(true);
  expect(Value.Check(s.issue, {
    issue, edit: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
    description: { format: 'markdown', content: 'Old body' }, fields: [], related: [],
    comments: { items: [], nextCursor: null },
  })).toBe(true);
  const manyLabels = Array.from({ length: 101 }, (_, index) => `label-${index}`);
  expect(Value.Check(s.issue, {
    issue, edit: {
      ...edit,
      fields: edit.fields.map((field) => field.name === 'labels' ? { ...field, options: manyLabels } : field),
    },
    description: { format: 'markdown', content: 'Old body' }, fields: [], related: [],
    comments: { items: [], nextCursor: null },
  })).toBe(true);
  expect(Value.Check(s.updateIssue, {
    requestId: 'update-1', expectedRevision: 'rev-1',
    changes: { title: 'New title', labels: [], assignees: ['u1'] },
  })).toBe(true);
  expect(Value.Check(s.updateIssue, {
    requestId: 'update-1', expectedRevision: 'rev-1', changes: {},
  })).toBe(false);
  expect(Value.Check(s.updateIssue, {
    requestId: 'update-1', expectedRevision: 'rev-1', changes: { state: 'closed' },
  })).toBe(false);
  expect(Value.Check(s.updateIssue, {
    requestId: 'update-1', expectedRevision: 'rev-1', changes: { title: '' },
  })).toBe(false);
});

it('validates one-field draft requests and discriminated field results', () => {
  expect(Value.Check(s.draftIssueField, {
    field: 'labels', prompt: 'Emphasize accessibility', title: 'Improve keyboard navigation',
    body: 'Current description', labels: ['ui'], assignees: ['u1'],
  })).toBe(true);
  expect(Value.Check(s.draftIssueField, { field: 'milestone' })).toBe(false);
  expect(Value.Check(s.draftIssueField, { field: 'title', extra: true })).toBe(false);
  expect(Value.Check(s.draftIssueField, { field: 'labels', labelPage: 2 })).toBe(true);
  expect(Value.Check(s.draftIssueField, { field: 'labels', labelPage: 0 })).toBe(false);
  expect(Value.Check(s.issueCreateOptionsQuery, { page: '2' })).toBe(true);
  expect(Value.Check(s.issueCreateOptionsQuery, { page: '1000000' })).toBe(false);
  expect(Value.Check(s.draftedIssueField, { field: 'title', value: 'Improve keyboard navigation' })).toBe(true);
  expect(Value.Check(s.draftedIssueField, { field: 'description', value: 'Structured description' })).toBe(true);
  expect(Value.Check(s.draftedIssueField, { field: 'labels', value: ['ui'] })).toBe(true);
  expect(Value.Check(s.draftedIssueField, { field: 'assignees', value: ['u1'] })).toBe(true);
  expect(Value.Check(s.draftedIssueField, { field: 'title', value: '' })).toBe(false);
  expect(Value.Check(s.draftedIssueField, { field: 'labels', value: 'ui' })).toBe(false);
  expect(Value.Check(s.draftedIssueField, { field: 'title', value: 'T', sibling: 'B' })).toBe(false);
});

it('validates artifact branch status and optional connection artifactBranch snapshots', () => {
  const sha = 'a'.repeat(40);
  const status = {
    connectionId: 'conn-1',
    branchName: 'software-factory-artifacts-arolariu',
    ownerAlias: 'arolariu',
    state: 'ready',
    reasonCode: null,
    rootCommitSha: sha,
    lastFactoryCommitSha: sha,
    observedHeadSha: sha,
    lastVerifiedAt: '2026-12-09T00:00:00.000Z',
  };
  expect(Value.Check(s.artifactBranchStatus, status)).toBe(true);
  expect(Value.Check(s.artifactBranchStatus, {
    ...status,
    state: 'unavailable',
    reasonCode: 'MISSING_WRITE_PERMISSION',
    rootCommitSha: null,
    lastFactoryCommitSha: null,
    observedHeadSha: null,
    lastVerifiedAt: null,
  })).toBe(true);
  expect(Value.Check(s.artifactBranchStatus, {
    ...status,
    branchName: null,
    ownerAlias: null,
    state: 'needs_recovery',
    reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
    rootCommitSha: null,
    lastFactoryCommitSha: null,
    observedHeadSha: null,
    lastVerifiedAt: null,
  })).toBe(true);
  for (const invalid of [
    { ...status, state: 'unknown' },
    { ...status, reasonCode: 'NOT_A_REASON' },
    { ...status, branchName: 'software-factory/issue-attachments' },
    { ...status, branchName: null, ownerAlias: null },
    { ...status, branchName: null, ownerAlias: null, state: 'needs_recovery', reasonCode: 'PROVISIONING_UNCERTAIN', rootCommitSha: null, lastFactoryCommitSha: null, observedHeadSha: null },
    { ...status, branchName: null, state: 'needs_recovery', reasonCode: 'OWNER_ALIAS_UNAVAILABLE', rootCommitSha: null, lastFactoryCommitSha: null, observedHeadSha: null },
    { ...status, ownerAlias: 'Bad/Alias' },
    { ...status, rootCommitSha: 'short-sha' },
    { ...status, lastVerifiedAt: 'not-a-date' },
    { ...status, extra: true },
  ]) {
    expect(Value.Check(s.artifactBranchStatus, invalid), JSON.stringify(invalid)).toBe(false);
  }

  const connection = {
    id: 'conn-1',
    repoId: 'repo-1',
    name: 'org/repo',
    provider: 'github',
    host: 'github.com',
    repositoryUrl: 'https://github.com/org/repo',
    accountLabel: 'arolariu',
    state: 'connected',
    access: 'checked',
  };
  expect(Value.Check(s.connections, { items: [connection] })).toBe(true);
  expect(Value.Check(s.connections, { items: [{ ...connection, artifactBranch: null }] })).toBe(true);
  expect(Value.Check(s.connections, { items: [{ ...connection, artifactBranch: status }] })).toBe(true);
  expect(Value.Check(s.connections, { items: [{ ...connection, artifactBranch: { ...status, state: 'invalid' } }] })).toBe(false);
  expect(Value.Check(s.artifactBranchStatus, { ...status, pendingMetadataCount: 3 })).toBe(true);
  expect(Value.Check(s.artifactBranchStatus, { ...status, pendingMetadataCount: -1 })).toBe(false);
});

it('validates cross-device ownership, createdInFactory, takeoverPreview, and takeoverRun DTOs', () => {
  const ownership = {
    syncMode: 'mirrored',
    deviceId: 'device-a',
    deviceName: 'Alex-Desktop',
    epoch: 2,
  };
  expect(Value.Check(s.runOwnership, ownership)).toBe(true);
  expect(Value.Check(s.runOwnership, { syncMode: 'owned', deviceId: null, deviceName: null, epoch: 1 })).toBe(true);
  for (const invalid of [
    { ...ownership, syncMode: 'shared' },
    { ...ownership, epoch: 0 },
    { ...ownership, deviceName: '' },
    { ...ownership, deviceName: 'x'.repeat(65) },
    { ...ownership, extra: true },
  ]) {
    expect(Value.Check(s.runOwnership, invalid), JSON.stringify(invalid)).toBe(false);
  }

  const issue = {
    key: '42', title: 'Created here', url: 'https://github.com/org/repo/issues/42', state: 'open',
    author: null, createdAt: '2026-12-10T10:00:00.000Z', assignees: [], revision: null,
    taskId: null, linkedPr: null, launch: { available: true }, createdInFactory: true,
  };
  expect(Value.Check(s.issues, { freshness: 'current', items: [issue], nextCursor: null, fetchedAt: issue.createdAt })).toBe(true);
  expect(Value.Check(s.issues, {
    freshness: 'current', items: [{ ...issue, createdInFactory: 'yes' }], nextCursor: null, fetchedAt: issue.createdAt,
  })).toBe(false);

  const row = {
    runId: 'run-1', workItemKey: '42', title: 'Add sync', issueUrl: 'https://github.com/org/repo/issues/42',
    state: 'working', workMode: 'github_managed', pieceCounts: {}, liveSessions: 1,
    usage: { measured: null, unmeasuredSessions: 0 }, updatedAt: '2026-12-10T10:05:00Z',
    ownership,
  };
  expect(Value.Check(s.runs, { items: [row], nextCursor: null })).toBe(true);
  expect(Value.Check(s.runs, { items: [{ ...row, ownership: { ...ownership, epoch: 0 } }], nextCursor: null })).toBe(false);

  const controlRun = {
    runId: 'run-1', connectionId: 'conn-1', repoId: 'repo-1', repoName: 'org/repo', workItemKey: '42',
    title: 'Add sync', issueUrl: 'https://github.com/org/repo/issues/42', state: 'working',
    workMode: 'github_managed', stage: 'build', attention: null, pendingItems: [], pull: null, pieces: [],
    liveSessions: 1, plannerModel: 'claude-opus-4.6',
    usage: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
    hasFailedChecks: false, usedAllReviewRounds: false, planRevisions: 1,
    createdAt: '2026-12-10T10:00:00Z', updatedAt: '2026-12-10T10:05:00Z',
    ownership,
  };
  expect(Value.Check(s.runsOverview, {
    days: 7, repositories: [], unchecked: [], runs: [controlRun],
    summary: {
      runsInFlight: 1, activeSessions: 1, needsYouRuns: 0, needsYouHasDecision: false, oldestWaitAt: null,
      prsOpened: 0, prsMerged: 0, prsClosedUnmerged: 0,
      credits: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
      medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
      dailyCredits: [], dailyRunsInFlight: [], models: [],
      friction: {
        usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0,
        planRevisionsRequested: 0, strayChanges: 0, retries: 0,
      },
    },
  })).toBe(true);

  const unavailable = { available: false, reasonCode: 'ACTION_UNAVAILABLE' };
  const detailWithOwnership = {
    run: row,
    ownership,
    duplicateCollisionRunId: 'run-local-2',
    pull: null,
    planner: { model: 'claude-opus-4.6', reasoningEffort: null },
    implementer: { model: 'gpt-5.3-codex', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4.6', reasoningEffort: null, sameFamily: false },
    attention: null,
    plan: null,
    previousPlan: null,
    revisionsLeft: 3,
    pieces: [],
    sessions: [],
    actions: {
      approve: unavailable, requestChanges: unavailable, reject: unavailable,
      retryPlanning: unavailable, recheck: unavailable, stop: unavailable,
    },
    activity: [],
    observedAt: '2026-12-10T10:05:00Z',
  };
  expect(Value.Check(s.runDetail, detailWithOwnership)).toBe(true);
  expect(Value.Check(s.runDetail, { ...detailWithOwnership, duplicateCollisionRunId: null })).toBe(true);
  expect(Value.Check(s.runDetail, { ...detailWithOwnership, duplicateCollisionRunId: 'bad/id' })).toBe(false);
  expect(Value.Check(s.runDetail, { ...detailWithOwnership, duplicateCollisionSyncMode: 'owned' })).toBe(true);
  expect(Value.Check(s.runDetail, { ...detailWithOwnership, duplicateCollisionSyncMode: 'mirrored' })).toBe(true);
  expect(Value.Check(s.runDetail, { ...detailWithOwnership, duplicateCollisionSyncMode: null })).toBe(true);
  expect(Value.Check(s.runDetail, { ...detailWithOwnership, duplicateCollisionSyncMode: 'remote' })).toBe(false);

  const preview = {
    runId: 'run-1',
    state: 'working',
    workMode: 'github_managed',
    ownerDeviceName: 'Alex-Desktop',
    epoch: 2,
    snapshotBlobSha: 'a'.repeat(40),
    lastSnapshotAt: '2026-12-10T11:58:00.000Z',
    liveDeviceWarning: true,
    provenanceVerified: false,
    provenanceReason: 'COMMIT_UNVERIFIED',
    models: {
      planner: 'claude-opus-4.6',
      implementer: 'gpt-5.3-codex',
      reviewer: 'claude-sonnet-4.6',
      merger: 'gpt-5.3-codex',
    },
    customInstructions: 'Follow ADR 0021.',
    pendingFeedback: null,
    pieceRetryGuidance: [{ pieceId: 'p1', title: 'Shared schemas', guidance: 'Keep strict.' }],
    conflictGuidance: null,
  };
  expect(Value.Check(s.takeoverPreview, preview)).toBe(true);
  expect(Value.Check(s.takeoverPreview, { ...preview, provenanceVerified: true, provenanceReason: null, ownerDeviceName: null })).toBe(true);
  for (const invalid of [
    { ...preview, epoch: 0 },
    { ...preview, snapshotBlobSha: 'not-a-sha' },
    { ...preview, lastSnapshotAt: 'not-a-timestamp' },
    { ...preview, provenanceReason: 'not a code' },
    { ...preview, pieceRetryGuidance: [{ pieceId: 'p1', title: 'T', guidance: '' }] },
    { ...preview, extra: true },
  ]) {
    expect(Value.Check(s.takeoverPreview, invalid), JSON.stringify(invalid)).toBe(false);
  }

  const takeover = {
    requestId: 'req-1',
    expectedEpoch: 2,
    expectedBlobSha: 'a'.repeat(40),
    copilotAccountId: 'copilot-1',
    intent: 'resume',
    clearGuidance: false,
  };
  expect(Value.Check(s.takeoverRun, takeover)).toBe(true);
  expect(Value.Check(s.takeoverRun, { requestId: 'req-1', expectedEpoch: 1, copilotAccountId: 'copilot-1' })).toBe(true);
  expect(Value.Check(s.takeoverRun, { ...takeover, intent: 'stop', clearGuidance: true })).toBe(true);
  for (const invalid of [
    { ...takeover, expectedEpoch: 0 },
    { ...takeover, expectedBlobSha: 'bad-sha' },
    { ...takeover, expectedBlobSha: 'A'.repeat(40) },
    { ...takeover, intent: 'cancel' },
    { requestId: 'req-1', expectedEpoch: 1 },
    { ...takeover, extra: true },
  ]) {
    expect(Value.Check(s.takeoverRun, invalid), JSON.stringify(invalid)).toBe(false);
  }
});

it('validates management InstanceSettings and UpdateInstanceSettings with instanceId and deviceLabel', () => {
  const settings = {
    version: 1,
    repositoryEnabled: true,
    githubClientId: 'factory-client',
    teamRuns: 'all',
    visualEvidenceEnabled: false,
    instanceId: '11111111-1111-4111-8111-111111111111',
    deviceLabel: 'Alex-Desktop',
  };
  expect(Value.Check(InstanceSettings, settings)).toBe(true);
  expect(Value.Check(InstanceSettings, { ...settings, copilotEnabled: true })).toBe(true);
  for (const invalid of [
    { ...settings, instanceId: undefined },
    { ...settings, instanceId: '' },
    { ...settings, instanceId: 'x'.repeat(129) },
    { ...settings, deviceLabel: undefined },
    { ...settings, deviceLabel: '' },
    { ...settings, deviceLabel: 'x'.repeat(65) },
    { ...settings, extra: true },
  ]) {
    expect(Value.Check(InstanceSettings, invalid), JSON.stringify(invalid)).toBe(false);
  }

  expect(Value.Check(UpdateInstanceSettings, { version: 1, repositoryEnabled: true })).toBe(true);
  expect(Value.Check(UpdateInstanceSettings, { version: 1, repositoryEnabled: true, deviceLabel: 'Work-Laptop', factoryManagedMaxConcurrent: 4 })).toBe(true);
  for (const invalid of [
    { version: 1, repositoryEnabled: true, deviceLabel: '' },
    { version: 1, repositoryEnabled: true, deviceLabel: 'x'.repeat(65) },
    { version: 1, repositoryEnabled: true, factoryManagedMaxConcurrent: 0 },
    { version: 1, repositoryEnabled: true, factoryManagedMaxConcurrent: 9 },
    { version: 1, repositoryEnabled: true, instanceId: 'cannot-set' },
  ]) {
    expect(Value.Check(UpdateInstanceSettings, invalid), JSON.stringify(invalid)).toBe(false);
  }
});

it('validates unified runActivity schemas (levels, categories, statuses, query, event, response)', () => {
  for (const level of ['error', 'warn', 'info', 'debug', 'trace']) {
    expect(Value.Check(s.runActivityLevel, level)).toBe(true);
  }
  expect(Value.Check(s.runActivityLevel, 'verbose')).toBe(false);

  for (const category of [
    'lifecycle', 'tool', 'subagent', 'skill', 'message', 'reasoning',
    'permission', 'hook', 'mcp', 'context', 'usage', 'error', 'other',
  ]) {
    expect(Value.Check(s.runActivityCategory, category)).toBe(true);
  }
  expect(Value.Check(s.runActivityCategory, 'bogus')).toBe(false);

  for (const status of ['running', 'succeeded', 'failed', 'denied', 'cancelled', 'info']) {
    expect(Value.Check(s.runActivityStatus, status)).toBe(true);
  }
  expect(Value.Check(s.runActivityStatus, 'unknown')).toBe(false);

  // Query validation
  expect(Value.Check(s.runActivityQuery, {})).toBe(true);
  expect(Value.Check(s.runActivityQuery, {
    minLevel: 'debug',
    categories: 'tool,subagent',
    sessionId: 'sess-1',
    pieceId: 'piece-1',
    afterSeq: '10',
    beforeSeq: '50',
    tail: '1',
    limit: '200',
  })).toBe(true);
  expect(Value.Check(s.runActivityQuery, { tail: 'true', limit: '500' })).toBe(true);
  expect(Value.Check(s.runActivityQuery, { minLevel: 'verbose' })).toBe(false);
  expect(Value.Check(s.runActivityQuery, { categories: 'tool,not_a_category' })).toBe(false);
  expect(Value.Check(s.runActivityQuery, { categories: '' })).toBe(false);
  expect(Value.Check(s.runActivityQuery, { categories: 'tool,' })).toBe(false);
  expect(Value.Check(s.runActivityQuery, { limit: '501' })).toBe(false);
  expect(Value.Check(s.runActivityQuery, { limit: '0' })).toBe(false);

  // Event validation
  const event = {
    seq: 42,
    eventId: 'tool:tc-1',
    parentEventId: 'subagent:sa-1',
    pieceId: 'piece-1',
    sessionRowId: 'sess-1',
    runtimeSource: 'factory_managed',
    sdkType: 'tool.execution_complete',
    category: 'tool',
    level: 'info',
    status: 'succeeded',
    title: 'Ran glob src/**/*.ts',
    occurredAt: '2026-12-13T10:00:00.000Z',
    payload: { toolName: 'glob', durationMs: 12 },
  };
  expect(Value.Check(s.runActivityEvent, event)).toBe(true);
  expect(Value.Check(s.runActivityEvent, { ...event, parentEventId: null, pieceId: null, sessionRowId: null })).toBe(true);
  expect(Value.Check(s.runActivityEvent, { ...event, level: 'fatal' })).toBe(false);
  expect(Value.Check(s.runActivityEvent, { ...event, category: 'bogus' })).toBe(false);
  expect(Value.Check(s.runActivityEvent, { ...event, runtimeSource: 'bogus' })).toBe(false);

  // Full response DTO validation
  const activityDto = {
    runId: 'run-1',
    workMode: 'factory_managed',
    live: true,
    finalized: false,
    mirrored: false,
    sessions: [{
      id: 'sess-1',
      sessionId: 'sdk-1',
      role: 'planner',
      pieceId: null,
      model: 'claude-opus-4.6',
      passKind: 'planner_initial',
      agentName: 'planner',
      state: 'in_progress',
      failureCategory: null,
      startedAt: '2026-12-13T10:00:00.000Z',
      endedAt: null,
    }, {
      id: 'sess-2',
      sessionId: 'sdk-2',
      role: 'planner',
      pieceId: null,
      model: 'claude-opus-4.6',
      passKind: 'planner_fix',
      agentName: null,
      state: 'completed',
      failureCategory: null,
      startedAt: '2026-12-12T10:05:00.000Z',
      endedAt: '2026-12-12T10:06:00.000Z',
    }],
    levelCounts: { error: 0, warn: 1, info: 3, debug: 5, trace: 2 },
    events: [event],
    firstSeq: 42,
    nextSeq: 42,
    hasEarlier: false,
    hasMore: false,
  };
  expect(Value.Check(s.runActivity, activityDto)).toBe(true);
  expect(Value.Check(s.runActivity, { ...activityDto, extra: true })).toBe(false);

  const localDetail = {
    passKind: 'planner_initial',
    status: 'completed',
    startedAt: '2026-12-12T10:00:00.000Z',
    endedAt: '2026-12-12T10:01:00.000Z',
    durationMs: 60_000,
    failureCategory: null,
    errorCode: null,
    errorNote: null,
    errorDetail: null,
    exitCode: 0,
    exitSignal: null,
    retryCount: 0,
    toolCallCount: 4,
    failedToolCount: 0,
    promptSummary: 'Plan issue #1',
    lastOutputExcerpt: 'Plan written',
    agentPackage: 'factory-planner',
    agentName: 'planner',
    agentSkills: ['factory-planner'],
    agentScripts: ['validate-plan.mjs'],
    statusHistory: [{ status: 'completed', at: '2026-12-12T10:01:00.000Z' }],
  };
  const sessionLocalSchema = s.runDetail.properties.sessions.items.properties.local;
  expect(Value.Check(sessionLocalSchema, localDetail)).toBe(true);
  expect(Value.Check(sessionLocalSchema, {
    ...localDetail,
    agentPackage: null,
    agentName: null,
    agentSkills: [],
    agentScripts: [],
  })).toBe(true);
  expect(Value.Check(sessionLocalSchema, { ...localDetail, agentPackage: '' })).toBe(false);
  expect(Value.Check(sessionLocalSchema, { ...localDetail, agentName: '' })).toBe(false);
  expect(Value.Check(sessionLocalSchema, { ...localDetail, agentSkills: [''] })).toBe(false);
  expect(Value.Check(sessionLocalSchema, { ...localDetail, agentScripts: [''] })).toBe(false);
});

it('validates BYOC work mode, runnerId, runOptions BYOC fields, runDetail questions, and answerRunQuestion', () => {
  const runnerId = '11111111-2222-4333-8444-555555555555';
  const baseStart = {
    startRequestId: 'req-byoc-1',
    workItemKey: '42',
    copilotAccountId: 'copilot-1',
    workMode: 'byoc',
  };
  expect(Value.Check(s.startRun, baseStart)).toBe(true);
  expect(Value.Check(s.startRun, { ...baseStart, runnerId })).toBe(true);
  expect(Value.Check(s.startRun, { ...baseStart, runnerId: 'not-a-uuid' })).toBe(false);

  expect(Value.Check(s.runDefaults, {
    workMode: 'byoc', plannerModel: 'gpt-5', implementerModel: 'gpt-5', reviewerModel: 'claude-sonnet-4.6',
  })).toBe(true);

  const byocRunner = {
    id: runnerId,
    name: 'build-box-1',
    online: true,
    linkPath: 'direct',
    capacity: 4,
    runningSessions: 1,
    engineAvailable: true,
    isDefault: true,
  };
  const runOptions = {
    copilotAccountId: 'copilot-1',
    start: { available: true },
    workModes: {
      github_managed: { available: true },
      factory_managed: { available: true },
      byoc: { available: true },
    },
    byocRunners: [byocRunner],
    models: {
      availability: { available: true },
      items: [{ id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['high'], workModes: ['github_managed', 'factory_managed', 'byoc'] }],
    },
    defaults: {
      workMode: 'byoc',
      planner: { model: 'gpt-5' },
      implementer: { model: 'gpt-5' },
      reviewer: { model: 'gpt-5' },
    },
    limits: {
      maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2, maxConflictAttempts: 3, conflictStageMs: 1_800_000,
    },
  };
  expect(Value.Check(s.runOptions, runOptions)).toBe(true);
  expect(Value.Check(s.runOptions, { ...runOptions, byocRunners: [{ ...byocRunner, id: 'bad' }] })).toBe(false);

  const unavailable = { available: false, reasonCode: 'STATE_CHANGED' };
  const byocDetail = {
    run: {
      runId: 'run-byoc-1',
      workItemKey: '42',
      title: 'BYOC run',
      issueUrl: 'https://github.com/org/repo/issues/42',
      state: 'working',
      workMode: 'byoc',
      pieceCounts: {},
      liveSessions: 1,
      usage: { measured: null, unmeasuredSessions: 1 },
      updatedAt: '2026-12-13T10:00:00Z',
    },
    runnerId,
    byocQuestions: [{
      id: 'q-1',
      leaseId: 'lease-1',
      sessionRowId: 'sess-1',
      question: 'Which color?',
      choices: ['blue', 'green'],
      state: 'open',
      answer: null,
      createdAt: '2026-12-13T10:00:00Z',
      answeredAt: null,
    }],
    pull: null,
    planner: { model: 'gpt-5', reasoningEffort: null },
    implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4.6', reasoningEffort: null, sameFamily: false },
    attention: null,
    plan: null,
    previousPlan: null,
    revisionsLeft: 3,
    pieces: [],
    sessions: [],
    actions: {
      approve: unavailable, requestChanges: unavailable, reject: unavailable,
      retryPlanning: unavailable, recheck: unavailable, stop: unavailable,
    },
    activity: [],
    observedAt: '2026-12-13T10:00:00Z',
  };
  expect(Value.Check(s.runDetail, byocDetail)).toBe(true);
  expect(Value.Check(s.runDetail, {
    ...byocDetail,
    byocQuestions: [{
      ...byocDetail.byocQuestions[0]!,
      choices: Array.from({ length: 64 }, (_, i) => `choice-${i + 1}`),
    }],
  })).toBe(true);
  expect(Value.Check(s.runDetail, {
    ...byocDetail,
    byocQuestions: [{
      ...byocDetail.byocQuestions[0]!,
      choices: Array.from({ length: 65 }, (_, i) => `choice-${i + 1}`),
    }],
  })).toBe(false);
  expect(Value.Check(s.runDetail, { ...byocDetail, runnerId: null })).toBe(true);
  expect(Value.Check(s.runDetail, { ...byocDetail, runnerId: 'not-a-uuid' })).toBe(false);

  expect(Value.Check(s.answerRunQuestion, { answer: 'blue' })).toBe(true);
  expect(Value.Check(s.answerRunQuestion, { answer: '   ' })).toBe(false);
  expect(Value.Check(s.answerRunQuestion, { answer: '' })).toBe(false);
  expect(Value.Check(s.answerRunQuestion, { answer: 'a'.repeat(4001) })).toBe(false);
  expect(Value.Check(s.answerRunQuestion, { answer: 'blue', extra: true })).toBe(false);
});
