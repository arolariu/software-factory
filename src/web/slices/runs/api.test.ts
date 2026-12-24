import { afterEach, expect, it, vi } from 'vitest';
import type { PlanDecisionDto, RunAcceptedDto, RunActionDto, RunOptionsDto, StartRunDto } from '../../../shared/slices/runs/schemas.js';
import { accessProblem, problemCode } from '../../shell/http/client.js';
import {
  confirmedRunId, customRunLaunch, defaultRunLaunch, decidePlan, launchFacts,
  readRun, readRunOptions, readRunPullFile, runAction, startRun, stopRemoteRun, stopRun,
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

it('says which models are defaults, choices or fallbacks before a start', () => {
  const both = ['github_managed' as const, 'factory_managed' as const];
  const options: RunOptionsDto = {
    copilotAccountId: 'copilot-1', start: { available: true },
    workModes: { github_managed: { available: true }, factory_managed: { available: true } },
    models: { availability: { available: true }, items: [
      { id: 'planner', name: 'Planner', family: 'a', supportedEfforts: [], workModes: both },
      { id: 'reviewer', name: 'Reviewer', family: 'b', supportedEfforts: [], workModes: both },
    ] },
    defaults: {
      workMode: 'factory_managed', planner: { model: 'planner' }, implementer: { model: 'retired' },
      reviewer: { model: 'reviewer' }, merger: { model: 'planner' },
    },
    limits: {
      maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2,
      maxConflictAttempts: 3, conflictStageMs: 1_800_000,
    },
  };
  const values = (input: Parameters<typeof launchFacts>[0]) => launchFacts(input, options).map(({ value }) => value);
  expect(values({
    copilotAccountId: 'copilot-1', workMode: 'factory_managed', planner: { model: 'planner', reasoningEffort: 'high' },
    implementer: { model: 'planner' }, reviewer: { model: 'reviewer' }, merger: { model: 'reviewer' },
  })).toEqual(['Factory-managed', 'planner (high effort)', 'planner · planner fallback', 'reviewer · default', 'reviewer · configured']);
  expect(values({ copilotAccountId: 'copilot-1', workMode: 'github_managed' })).toEqual([
    'GitHub-managed', 'Not specified', ...Array(3).fill('GitHub Auto (provider-controlled)'),
  ]);
});

it('stops a remote run with a connected account, and sends nothing without one', async () => {
  let accounts = [{ id: 'offline', state: 'needs_auth' }, { id: 'work', state: 'connected' }];
  const calls = serve((url) => Response.json(url.endsWith('/takeover-preview') ? { epoch: 4 }
    : url === '/api/copilot/accounts' ? { defaultAccountId: 'offline', items: accounts } : { csrfToken: 'token' }));
  await stopRemoteRun('run:1', signal);
  const posts = () => calls.filter(({ init }) => init?.method === 'POST');
  expect(posts().map(({ url }) => url)).toEqual(['/api/runs/run%3A1/takeover']);
  expect(JSON.parse(String(posts()[0]?.init?.body))).toEqual({
    requestId: expect.any(String), expectedEpoch: 4, copilotAccountId: 'work', intent: 'stop',
  });
  accounts = accounts.slice(0, 1);
  expect(problemCode(await stopRemoteRun('run:1', signal).catch((error: unknown) => error))).toBe('COPILOT_ACCOUNT_REQUIRED');
  expect(posts()).toHaveLength(1);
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

it('reads options and run details without a CSRF token', async () => {
  const off = { available: false, reasonCode: 'RUNS_DISABLED' } as const;
  const options: RunOptionsDto = {
    copilotAccountId: null, start: off, workModes: { github_managed: off, factory_managed: off },
    models: { availability: off, items: [] }, defaults: null,
    limits: { maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2, maxConflictAttempts: 3, conflictStageMs: 1_800_000 },
  };
  const calls = serve((url) => Response.json(url.includes('/run-options') ? options : {}));
  await expect(readRunOptions('conn:1', {}, signal)).resolves.toEqual(options);
  await readRunOptions('conn:1', { copilotAccountId: 'copilot 1', refresh: '1' }, signal);
  await readRun('run:1', signal);
  expect(calls.map(({ url, init }) => [url, init?.method, init?.signal === signal])).toEqual([
    ['/api/connections/conn%3A1/run-options', undefined, true],
    ['/api/connections/conn%3A1/run-options?copilotAccountId=copilot+1&refresh=1', undefined, true],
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
