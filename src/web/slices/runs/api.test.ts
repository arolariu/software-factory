import { afterEach, expect, it, vi } from 'vitest';
import type { ByocQuestionDto, PlanDecisionDto, RunAcceptedDto, RunActionDto, RunOptionsDto, StartRunDto } from '../../../shared/slices/runs/schemas.js';
import { accessProblem, problemCode } from '../../shell/http/client.js';
import {
  answerRunQuestion, byocRunnerOptionLabel, confirmedRunId, customRunLaunch, defaultByocRunnerId, defaultRunLaunch, decidePlan,
  readRun, readRunOptions, readRunPullFile, readRuns, runAction, startRun, stopRun,
} from './api.js';

type Call = { url: string; init: RequestInit | undefined };

afterEach(() => {
  vi.unstubAllGlobals();
});

function serve(handler: (url: string) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return handler(url);
  }));
  return calls;
}

const signal = new AbortController().signal;
const start: StartRunDto = {
  startRequestId: 'start-1', workItemKey: '42', copilotAccountId: 'copilot-1', workMode: 'factory_managed',
};

it('reads a named piece disclosure once, without a CSRF write, retry or provider request', async () => {
  const { readPieceDecision } = await import('./api.js');
  const unavailable = { available: false, reasonCode: 'EVIDENCE_CHANGED' };
  const evidence = {
    runId: 'run:1', decisionId: 'decision:2', pieceId: 'p1', status: 'stale', reasonCode: 'EVIDENCE_CHANGED',
    reviewAttempt: 5, branchHeadSha: 'b'.repeat(40), reviewedSha: 'a'.repeat(40),
    actions: { requestFixReview: unavailable, acceptPieceRisk: unavailable, recheckPiece: { available: true } },
  };
  const calls = serve(() => Response.json(evidence));
  expect(await readPieceDecision('run:1', 'decision:2', signal)).toEqual(evidence);
  expect(calls.map(({ url }) => url)).toEqual(['/api/runs/run%3A1/piece-decisions/decision%3A2']);
  expect(calls[0]?.init?.signal).toBe(signal);
  expect(calls[0]?.init?.body).toBeUndefined();
  await expect(readPieceDecision('run:1', 'another', signal)).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' });
  await expect(readPieceDecision('run:3', 'decision:2', signal)).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' });
  await expect(readPieceDecision('run:1', '..', signal)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(readPieceDecision('../runs', 'decision:2', signal)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(calls).toHaveLength(3);
});

it('sends the branch publication, not the reviewed code, on a piece recheck and keeps scope rechecks distinct', async () => {
  const calls = serve((url) => Response.json(url === '/api/auth/csrf' ? { csrfToken: 'test' } : { operationId: 'op' }));
  const action: RunActionDto = {
    requestId: 'request-1', action: 'recheck_piece', pieceId: 'p1', decisionId: 'choice',
    reviewAttempt: 5, expectedHeadSha: 'b'.repeat(40),
  };
  await runAction('run:1', action, signal);
  await runAction('run:1', { requestId: 'request-2', action: 'recheck_scope', holdId: 'scope' }, signal);
  expect(calls.filter(({ init }) => init?.method === 'POST').map(({ url, init }) => [url, JSON.parse(String(init?.body))]))
    .toEqual([
      ['/api/runs/run%3A1/actions', action],
      ['/api/runs/run%3A1/actions', { requestId: 'request-2', action: 'recheck_scope', holdId: 'scope' }],
    ]);
});

it('sends only the head and opaque base and row identifiers to the file read', async () => {
  const query = {
    headSha: 'a'.repeat(40), baseSnapshot: 'c'.repeat(64), fileId: 'b'.repeat(64), fileProof: 'd'.repeat(64),
    path: 'ignored', baseRef: 'ignored',
  };
  const calls = serve(() => Response.json({}));
  await readRunPullFile('run:1', query, signal);
  expect(calls[0]?.url).toBe(`/api/runs/run%3A1/pull/file?headSha=${query.headSha}&baseSnapshot=${query.baseSnapshot}` +
    `&fileId=${query.fileId}&fileProof=${query.fileProof}`);
  expect(calls[0]?.init?.signal).toBe(signal);
});

it('includes the resolved merger in GitHub-managed default launches', () => {
  const options: RunOptionsDto = {
    copilotAccountId: 'copilot-1', start: { available: true },
    workModes: { github_managed: { available: true }, factory_managed: { available: true } },
    models: { availability: { available: true }, items: [] },
    defaults: {
      workMode: 'github_managed', planner: { model: 'planner' }, implementer: { model: 'auto' }, reviewer: { model: 'auto' },
      merger: { model: 'merger' },
    },
    limits: {
      maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2,
      maxConflictAttempts: 3, conflictStageMs: 1_800_000,
    },
  };
  expect(defaultRunLaunch(options)).toEqual({
    copilotAccountId: 'copilot-1', workMode: 'github_managed', planner: { model: 'planner' }, merger: { model: 'merger' },
  });
});

it('includes planner, implementer, reviewer, merger, and efforts in Factory-managed default launches', () => {
  const options: RunOptionsDto = {
    copilotAccountId: 'copilot-1', start: { available: true },
    workModes: { github_managed: { available: false, reasonCode: 'MODE_DISABLED' }, factory_managed: { available: true } },
    models: { availability: { available: true }, items: [] },
    defaults: {
      workMode: 'factory_managed',
      planner: { model: 'gpt-5', reasoningEffort: 'high' },
      implementer: { model: 'gpt-5', reasoningEffort: 'low' },
      reviewer: { model: 'claude-sonnet-4' },
      merger: { model: 'gpt-5' },
    },
    limits: {
      maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2,
      maxConflictAttempts: 3, conflictStageMs: 1_800_000,
    },
  };
  expect(defaultRunLaunch(options)).toEqual({
    copilotAccountId: 'copilot-1',
    workMode: 'factory_managed',
    planner: { model: 'gpt-5', reasoningEffort: 'high' },
    implementer: { model: 'gpt-5', reasoningEffort: 'low' },
    reviewer: { model: 'claude-sonnet-4' },
    merger: { model: 'gpt-5' },
  });
  expect(defaultRunLaunch({
    ...options,
    workModes: { github_managed: { available: true }, factory_managed: { available: false, reasonCode: 'GIT_UNAVAILABLE' } },
  })).toBeUndefined();
});

it('builds custom run launches when the planner model is supported and rejects invalid options', () => {
  const baseOptions: RunOptionsDto = {
    copilotAccountId: 'copilot-1', start: { available: true },
    workModes: { github_managed: { available: true }, factory_managed: { available: true } },
    models: {
      availability: { available: true },
      items: [
        { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['high'], workModes: ['github_managed', 'factory_managed'] },
        { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', family: 'anthropic', supportedEfforts: [], workModes: ['github_managed', 'factory_managed'] },
        { id: 'gh-only', name: 'GH Only', family: 'other', supportedEfforts: [], workModes: ['github_managed'] },
      ],
    },
    defaults: {
      workMode: 'factory_managed', planner: { model: 'gpt-5', reasoningEffort: 'high' },
      implementer: { model: 'gpt-5' }, reviewer: { model: 'gpt-5' },
    },
    limits: {
      maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2,
      maxConflictAttempts: 3, conflictStageMs: 1_800_000,
    },
  };

  expect(customRunLaunch({ ...baseOptions, start: { available: false, reasonCode: 'RUNS_DISABLED' } }, 'gpt-5', '')).toBeUndefined();
  expect(customRunLaunch(baseOptions, 'unknown-model', '')).toBeUndefined();
  expect(customRunLaunch(baseOptions, 'gh-only', '')).toBeUndefined();
  expect(customRunLaunch(baseOptions, 'gpt-5', '  Focus on edge cases  ')).toEqual({
    copilotAccountId: 'copilot-1', workMode: 'factory_managed',
    planner: { model: 'gpt-5', reasoningEffort: 'high' },
    implementer: { model: 'gpt-5' }, reviewer: { model: 'gpt-5' },
    customInstructions: 'Focus on edge cases',
  });
  // Drops planner reasoningEffort when the chosen model does not support it.
  expect(customRunLaunch(baseOptions, 'claude-sonnet-4', '')).toEqual({
    copilotAccountId: 'copilot-1', workMode: 'factory_managed',
    planner: { model: 'claude-sonnet-4' },
    implementer: { model: 'gpt-5' }, reviewer: { model: 'gpt-5' },
  });
  // Supports overriding from factory_managed defaults to github_managed.
  expect(customRunLaunch(baseOptions, 'gh-only', 'Keep small', 'github_managed')).toEqual({
    copilotAccountId: 'copilot-1', workMode: 'github_managed', planner: { model: 'gh-only' },
    customInstructions: 'Keep small',
  });
  expect(customRunLaunch({
    ...baseOptions,
    defaults: { ...baseOptions.defaults!, merger: { model: 'gpt-5' } },
  }, 'gpt-5', '', 'github_managed')).toEqual({
    copilotAccountId: 'copilot-1', workMode: 'github_managed', planner: { model: 'gpt-5' }, merger: { model: 'gpt-5' },
  });
  // Rejects an override targeting an unavailable workMode.
  expect(customRunLaunch({
    ...baseOptions,
    workModes: { github_managed: { available: true }, factory_managed: { available: false, reasonCode: 'GIT_UNAVAILABLE' } },
  }, 'gpt-5', '', 'factory_managed')).toBeUndefined();

  const ghOptions: RunOptionsDto = {
    ...baseOptions,
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'auto' }, reviewer: { model: 'auto' },
      merger: { model: 'auto' },
    },
  };
  const { merger: _omittedMerger, ...ghDefaultsWithoutMerger } = ghOptions.defaults!;
  expect(customRunLaunch({ ...ghOptions, defaults: ghDefaultsWithoutMerger }, 'gh-only', '   ')).toEqual({
    copilotAccountId: 'copilot-1', workMode: 'github_managed', planner: { model: 'gh-only' },
  });
  // Supports overriding from github_managed defaults (with 'auto' placeholders) to factory_managed.
  expect(customRunLaunch(ghOptions, 'claude-sonnet-4', 'Local SDK run', 'factory_managed')).toEqual({
    copilotAccountId: 'copilot-1', workMode: 'factory_managed',
    planner: { model: 'claude-sonnet-4' },
    implementer: { model: 'claude-sonnet-4' },
    reviewer: { model: 'claude-sonnet-4' },
    merger: { model: 'claude-sonnet-4' },
    customInstructions: 'Local SDK run',
  });
  // Preserves concrete factory-compatible reviewer/implementer/merger defaults when overriding to factory_managed.
  const ghWithConcreteDefaults: RunOptionsDto = {
    ...baseOptions,
    defaults: {
      workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' },
      reviewer: { model: 'claude-sonnet-4' }, merger: { model: 'gpt-5' },
    },
  };
  expect(customRunLaunch(ghWithConcreteDefaults, 'claude-sonnet-4', '', 'factory_managed')).toEqual({
    copilotAccountId: 'copilot-1', workMode: 'factory_managed',
    planner: { model: 'claude-sonnet-4' },
    implementer: { model: 'gpt-5' },
    reviewer: { model: 'claude-sonnet-4' },
    merger: { model: 'gpt-5' },
  });
});

it('sends the CSRF token on unsafe calls', async () => {
  let tokens = 0;
  const calls = serve((url) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: `token-${++tokens}` });
    return Response.json(url.endsWith('/runs') ? { runId: 'run-1', state: 'planning' } : { operationId: 'op-1' }, { status: 202 });
  });
  const decision: PlanDecisionDto = { requestId: 'decision-1', revision: 2, decision: 'approve' };
  const action: RunActionDto = { requestId: 'action-1', action: 'retry_piece', pieceId: 'piece-1' };
  await expect(startRun('conn:1', start, signal)).resolves.toEqual({ runId: 'run-1', state: 'planning' });
  await expect(decidePlan('run:1', decision, signal)).resolves.toEqual({ operationId: 'op-1' });
  await expect(runAction('run:1', action, signal)).resolves.toEqual({ operationId: 'op-1' });
  await expect(stopRun('run:1', signal)).resolves.toEqual({ operationId: 'op-1' });
  const posted = (token: string) => ({ 'X-CSRF-Token': token, 'Content-Type': 'application/json' });
  expect(calls.map(({ url, init }) => [url, init?.method, init?.headers, init?.body])).toEqual([
    ['/api/auth/csrf', undefined, undefined, undefined],
    ['/api/connections/conn%3A1/runs', 'POST', posted('token-1'), JSON.stringify(start)],
    ['/api/auth/csrf', undefined, undefined, undefined],
    ['/api/runs/run%3A1/plan-decisions', 'POST', posted('token-2'), JSON.stringify(decision)],
    ['/api/auth/csrf', undefined, undefined, undefined],
    ['/api/runs/run%3A1/actions', 'POST', posted('token-3'), JSON.stringify(action)],
    ['/api/auth/csrf', undefined, undefined, undefined],
    ['/api/runs/run%3A1/stop', 'POST', posted('token-4'), '{"confirmed":true}'],
  ]);
  expect(calls.every(({ init }) => init?.signal === signal)).toBe(true);
});

it('reads options, runs and run details without a CSRF token', async () => {
  const calls = serve(() => Response.json({ items: [], nextCursor: null }));
  await expect(readRunOptions('conn:1', null, signal)).resolves.toEqual({ items: [], nextCursor: null });
  await readRunOptions('conn:1', 'copilot 1', signal);
  await readRuns('conn:1', null, signal);
  await readRuns('conn:1', 'next/page', signal);
  await readRun('run:1', signal);
  expect(calls.map(({ url, init }) => [url, init?.method, init?.signal === signal])).toEqual([
    ['/api/connections/conn%3A1/run-options', undefined, true],
    ['/api/connections/conn%3A1/run-options?copilotAccountId=copilot+1', undefined, true],
    ['/api/connections/conn%3A1/runs?state=active', undefined, true],
    ['/api/connections/conn%3A1/runs?state=active&cursor=next%2Fpage', undefined, true],
    ['/api/runs/run%3A1', undefined, true],
  ]);
});

it('surfaces problem codes', async () => {
  serve((url) => url === '/api/auth/csrf' ? Response.json({ csrfToken: 'token' })
    : Response.json({ code: 'RUN_ALREADY_ACTIVE' }, { status: 409 }));
  const active = await startRun('conn:1', start, signal).catch((error: unknown) => error);
  expect(problemCode(active)).toBe('RUN_ALREADY_ACTIVE');
  const calls = serve(() => Response.json({ code: 'AUTH_REQUIRED' }, { status: 401 }));
  const signedOut = await stopRun('run:1', signal).catch((error: unknown) => error);
  expect(accessProblem(signedOut)).toBe('AUTH_REQUIRED');
  expect(calls.map(({ url }) => url)).toEqual(['/api/auth/csrf']);
});

it('confirms only a planning receipt with a safe run id', () => {
  expect(confirmedRunId({ runId: 'run:1', state: 'planning' })).toBe('run:1');
  expect(() => confirmedRunId({ runId: 'not/a/run', state: 'planning' })).toThrow('Unconfirmed receipt');
  expect(() => confirmedRunId({ runId: 'run:1', state: 'queued' } as unknown as RunAcceptedDto))
    .toThrow('Unconfirmed receipt');
});

it('builds BYOC default and custom run launches with runnerId and answers BYOC questions with CSRF', async () => {
  const r1 = '11111111-1111-4111-8111-111111111111';
  const r2 = '22222222-2222-4222-8222-222222222222';
  const rOffline = '33333333-3333-4333-8333-333333333333';
  const rNoEngine = '44444444-4444-4444-8444-444444444444';
  const runners: NonNullable<RunOptionsDto['byocRunners']> = [
    { id: rOffline, name: 'off', online: false, linkPath: null, capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: true },
    { id: rNoEngine, name: 'no-eng', online: true, linkPath: 'direct', capacity: 2, runningSessions: 0, engineAvailable: false, isDefault: false },
    { id: r1, name: 'box-1', online: true, linkPath: 'direct', capacity: 4, runningSessions: 1, engineAvailable: true, isDefault: false },
    { id: r2, name: 'box-2', online: true, linkPath: 'relay', capacity: 2, runningSessions: 0, engineAvailable: true, isDefault: true },
  ];
  expect(defaultByocRunnerId(runners)).toBe(r2);
  expect(defaultByocRunnerId(runners.slice(0, 3))).toBe(r1);
  expect(defaultByocRunnerId(runners.slice(0, 2))).toBeUndefined();
  expect(defaultByocRunnerId(undefined)).toBeUndefined();
  expect(byocRunnerOptionLabel(runners[3]!)).toBe('box-2 (default · relay · 0/2)');
  expect(byocRunnerOptionLabel(runners[2]!)).toBe('box-1 (direct · 1/4)');
  expect(byocRunnerOptionLabel(runners[0]!)).toBe('off (default · offline · 0/2)');
  expect(byocRunnerOptionLabel(runners[1]!)).toBe('no-eng (direct · 0/2 · engine unavailable)');
  expect(byocRunnerOptionLabel({ ...runners[2]!, linkPath: null })).toBe('box-1 (direct · 1/4)');

  const byocOptions: RunOptionsDto = {
    copilotAccountId: 'copilot-1',
    start: { available: true },
    workModes: {
      github_managed: { available: true },
      factory_managed: { available: true },
      byoc: { available: true },
    },
    byocRunners: runners,
    models: {
      availability: { available: true },
      items: [
        { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['high'], workModes: ['github_managed', 'factory_managed', 'byoc'] },
        { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', family: 'anthropic', supportedEfforts: [], workModes: ['byoc'] },
      ],
    },
    defaults: {
      workMode: 'byoc',
      planner: { model: 'gpt-5', reasoningEffort: 'high' },
      implementer: { model: 'gpt-5' },
      reviewer: { model: 'claude-sonnet-4' },
      merger: { model: 'gpt-5' },
    },
    limits: {
      maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2,
      maxConflictAttempts: 3, conflictStageMs: 1_800_000,
    },
  };

  expect(defaultRunLaunch(byocOptions)).toEqual({
    copilotAccountId: 'copilot-1',
    workMode: 'byoc',
    runnerId: r2,
    planner: { model: 'gpt-5', reasoningEffort: 'high' },
    implementer: { model: 'gpt-5' },
    reviewer: { model: 'claude-sonnet-4' },
    merger: { model: 'gpt-5' },
  });
  expect(defaultRunLaunch({ ...byocOptions, byocRunners: [] })).toBeUndefined();
  expect(customRunLaunch(byocOptions, 'claude-sonnet-4', 'Use plugin', 'byoc', r1)).toEqual({
    copilotAccountId: 'copilot-1',
    workMode: 'byoc',
    runnerId: r1,
    planner: { model: 'claude-sonnet-4' },
    implementer: { model: 'gpt-5' },
    reviewer: { model: 'claude-sonnet-4' },
    merger: { model: 'gpt-5' },
    customInstructions: 'Use plugin',
  });
  expect(customRunLaunch(byocOptions, 'gpt-5', '', 'byoc', rOffline)).toBeUndefined();
  expect(customRunLaunch(byocOptions, 'gpt-5', '', 'byoc', rNoEngine)).toBeUndefined();
  expect(customRunLaunch({ ...byocOptions, byocRunners: [] }, 'gpt-5', '', 'byoc')).toBeUndefined();

  const answered: ByocQuestionDto = {
    id: 'q:1',
    leaseId: 'lease-1',
    sessionRowId: 'sess-1',
    question: 'Proceed with migration?',
    choices: ['Yes', 'No'],
    state: 'answered',
    answer: 'Yes',
    createdAt: '2026-12-14T10:00:00.000Z',
    answeredAt: '2026-12-14T10:01:00.000Z',
  };
  const calls = serve((url) => url === '/api/auth/csrf'
    ? Response.json({ csrfToken: 'tok-q' })
    : Response.json(answered));
  await expect(answerRunQuestion('run:1', 'q:1', 'Yes', signal)).resolves.toEqual(answered);
  expect(calls.map(({ url, init }) => [url, init?.method, init?.headers, init?.body])).toEqual([
    ['/api/auth/csrf', undefined, undefined, undefined],
    [
      '/api/runs/run%3A1/questions/q%3A1/answer',
      'POST',
      { 'X-CSRF-Token': 'tok-q', 'Content-Type': 'application/json' },
      JSON.stringify({ answer: 'Yes' }),
    ],
  ]);
});
