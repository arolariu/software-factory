import Value from 'typebox/value';
import { expect, it } from 'vitest';
import { ApiSchemas as s } from './schemas.js';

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
    sessions: [{ taskId: 't', repoId: 'r', workItemKey: '42', title: null, issueUrl: null, state: 'unverified', blocker: null }],
  })).toBe(true);
  expect(Value.Check(s.issues, { freshness: 'unavailable', items: [], nextCursor: null, fetchedAt: null })).toBe(false);
  expect(Value.Check(s.issues, { freshness: 'unavailable', items: null, nextCursor: null, fetchedAt: null })).toBe(true);
  const unavailable = { headRevision: 'rev', availability: { available: false, reasonCode: 'UNVERIFIED' } };
  expect(Value.Check(s.checks, { ...unavailable, passed: 0, total: 0, items: null })).toBe(false);
  expect(Value.Check(s.checks, { ...unavailable, passed: null, total: null, items: null })).toBe(true);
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
      workMode: 'factory_managed', implementer: { model: 'gpt-5', reasoningEffort: 'high' },
      reviewer: { model: 'claude-sonnet-4.5' },
    },
    limits: { maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2 },
  };
  const startRun = {
    startRequestId: 'start-1', workItemKey: '42', copilotAccountId: 'copilot-1', workMode: 'github_managed',
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
  };
  const plan = {
    revision: 2, summary: 'Split search into an API and a UI piece.',
    pieces: [
      { id: 'api', title: 'Search API', scope: 'Server routes', acceptanceChecks: ['Route tests pass'], dependsOn: [] },
      { id: 'ui', title: 'Search UI', scope: 'Web page', acceptanceChecks: [], dependsOn: ['api'] },
    ],
    decision: null, feedback: null,
  };
  const runDetail = {
    run: {
      runId: 'run-1', connectionId: 'conn-1', repoId: 'repo-1', workItemKey: '42', title: 'Add search',
      issueUrl: 'https://github.com/org/repo/issues/42', state: 'working', workMode: 'factory_managed',
      createdAt: '2026-11-28T10:00:00.000Z', updatedAt: '2026-11-28T10:05:00Z',
      pieces: { total: 2, ready: 1, merged: 0 }, usage: { aiCredits: 1.5, premiumRequests: null, unmeasuredSessions: 1 },
    },
    implementer: { model: 'gpt-5', reasoningEffort: 'high' },
    reviewer: { model: 'claude-sonnet-4.5', reasoningEffort: null, sameFamily: false },
    attention: null,
    plan: { ...plan, decision: 'approve' },
    previousPlan: { ...plan, revision: 1, decision: 'request_changes', feedback: 'Split the UI out.' },
    revisionsLeft: 1,
    pieces: [{
      id: 'api', ordinal: 1, title: 'Search API', state: 'in_review', blocker: null, dependsOn: [], label: 'Reviewing',
      issue: { number: 43, url: 'https://github.com/org/repo/issues/43' },
      pr: { number: 44, url: 'https://github.com/org/repo/pull/44', headSha: 'a1b2c3' },
      checks: 'passed', checkCounts: { passed: 4, total: 4 }, round: 1, openFindings: null,
      review: { verdict: 'approve', findings: [{ severity: 'low', path: 'src/search.ts', line: 3, summary: 'Rename the route.' }] },
      blockerNote: null,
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
  expect(Value.Check(s.runDetail, runDetail)).toBe(true);
  const [piece] = runDetail.pieces;
  const finding = { severity: 'low', path: 'src/search.ts', summary: 'Rename the route.' };
  const reviewed = (findings: unknown[]) => ({ ...runDetail, pieces: [{ ...piece, review: { verdict: 'approve', findings } }] });
  expect(Value.Check(s.runDetail, reviewed(Array.from({ length: 20 }, () => finding)))).toBe(true);
  expect(Value.Check(s.runDetail, reviewed(Array.from({ length: 21 }, () => finding)))).toBe(false);
  expect(Value.Check(s.runDetail, reviewed([{ ...finding, suggestion: 'Rename it.' }]))).toBe(false);
  expect(Value.Check(s.planDecision, changes)).toBe(true);
  expect(Value.Check(s.runAction, retryPiece)).toBe(true);
  expect(Value.Check(s.runDefaults, { workMode: null, implementerModel: 'gpt-5', reviewerModel: null })).toBe(true);
  expect(Value.Check(s.planDecision, { requestId: 'decision-1', revision: 2, decision: 'request_changes' })).toBe(false);
  expect(Value.Check(s.startRun, { ...startRun, workMode: 'hybrid' })).toBe(false);
  expect(Value.Check(s.runAction, { requestId: 'action-1', action: 'retry_piece' })).toBe(false);
});
