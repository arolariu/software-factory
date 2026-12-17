import { resolve } from 'node:path';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ActiveSessionSummary,
  CloudTaskStatusDto,
  RecordedCloudOutcomeDto,
  StartTask,
  StatisticsDto,
  TaskAcceptedDto,
  TaskActivityDto,
  TaskDetailDto,
  TaskInputDto,
  TaskOptionsDto,
  TasksDto,
  UnlinkedSessionsDto,
} from '../../../shared/slices/tasks/schemas.js';
import { scanArchitectureViolations } from '../../core/architecture-rules.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { sendProblem } from '../../core/http/problems.js';
import { registerTaskRoutes, type TaskRoutesPort } from './routes.js';

const origin = 'https://factory.example';
const cookie = 'factory_session=session-one';
const authHeaders = { cookie };
const writeHeaders = { cookie, origin, 'x-csrf-token': 'test-token' };
const requester = { id: 'user-one' };

const sampleTasksPage: TasksDto = {
  items: [
    {
      taskId: 'task-1',
      repoId: 'repo-1',
      workItemKey: '42',
      title: 'Fix login redirect',
      issueUrl: 'https://github.com/octo/repo/issues/42',
      state: 'running',
    },
  ],
  nextCursor: null,
};

const sampleActiveSessions: ActiveSessionSummary = {
  repositories: [{ id: 'repo-1', name: 'octo/repo', provider: 'github' }],
  unchecked: [],
  sessions: [
    {
      sessionId: 'task-1',
      owner: { kind: 'task', taskId: 'task-1' },
      repoId: 'repo-1',
      workItemKey: '42',
      title: 'Fix login redirect',
      issueUrl: 'https://github.com/octo/repo/issues/42',
      state: 'running',
      blocker: null,
    },
  ],
};

const sampleUnlinkedSessions: UnlinkedSessionsDto = {
  availability: { available: true },
  items: [],
  nextCursor: null,
};

const sampleTaskDetail: TaskDetailDto = {
  task: sampleTasksPage.items[0]!,
  sessionState: 'running',
  observedAt: '2026-12-10T09:00:00Z',
  sessionUrl: 'https://github.com/copilot/tasks/sess-1',
  cloudStatusAvailable: true,
  pendingQuestion: null,
  actions: {
    context: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
    answer: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
    archive: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
  },
  draftPrUrl: null,
};

const sampleActivity: TaskActivityDto = {
  availability: { available: true },
  items: [],
  nextCursor: null,
};

const sampleTaskOptions: TaskOptionsDto = {
  copilotAccountId: 'acc-1',
  launch: { available: true },
  featureBranch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
  modelPicker: true,
  models: {
    availability: { available: true },
    items: [{ id: 'gpt-5', name: 'GPT-5', supportedEfforts: ['low', 'high'] }],
  },
};

const sampleStatistics: StatisticsDto = {
  activeTasks: 1,
  completed: 2,
  stopped: 0,
  failed: 0,
  draftPrs: 1,
  credits: { measured: 3.5, unmeasuredTasks: 0 },
  repositories: [],
  unchecked: [],
  weekly: [],
};

const startTaskPayload: StartTask = {
  startRequestId: 'req-start-1',
  workItemKey: '42',
  copilotAccountId: 'acc-1',
};

const taskInputPayload: TaskInputDto = {
  requestId: 'req-input-1',
  kind: 'answer',
  questionId: 'q-1',
  text: 'Proceed with option A',
};

describe('tasks slice HTTP routes and architecture invariants', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  function createTasksPortMocks(withOptionals = true) {
    return {
      tasks: vi.fn((): TasksDto => sampleTasksPage),
      activeSessions: vi.fn((): ActiveSessionSummary => sampleActiveSessions),
      unlinkedSessions: vi.fn((): UnlinkedSessionsDto => sampleUnlinkedSessions),
      task: vi.fn((): TaskDetailDto => sampleTaskDetail),
      activity: vi.fn((): TaskActivityDto => sampleActivity),
      options: vi.fn((): TaskOptionsDto => sampleTaskOptions),
      statistics: vi.fn((): StatisticsDto => sampleStatistics),
      start: vi.fn((): TaskAcceptedDto => ({ taskId: 'task:fixture', state: 'queued' })),
      authorizeStart: vi.fn(),
      authorizeInput: vi.fn(),
      authorizeArchive: vi.fn(),
      ...(withOptionals && {
        cloudStatus: vi.fn((): CloudTaskStatusDto => ({ state: 'completed', recordableOutcome: 'completed' })),
        recordCloudOutcome: vi.fn((): RecordedCloudOutcomeDto => ({ state: 'completed' })),
        input: vi.fn(() => ({ operationId: 'op:input-1' })),
        archive: vi.fn(() => ({ operationId: 'op:archive-1' })),
      }),
    } satisfies TaskRoutesPort;
  }

  async function buildRoutesApp(tasks?: TaskRoutesPort): Promise<FastifyInstance> {
    app = Fastify({
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
      frameworkErrors: sendProblem,
    });
    const guards = createSessionGuards({
      origin,
      resolveRequester: (sid) => (sid === 'session-one' ? requester : null),
      verifyCsrf: (sid, token) => sid === 'session-one' && token === 'test-token',
    });
    registerTaskRoutes(app, { tasks, guards });
    await app.ready();
    return app;
  }

  async function injectNoStore(server: FastifyInstance, options: InjectOptions) {
    const response = await server.inject(options);
    expect(response.headers['cache-control'], `${options.method ?? 'GET'} ${String(options.url)}`).toBe('no-store');
    return response;
  }

  it('registers all 8 read endpoints and 4 write endpoints with auth, CSRF, Location receipts, and strict validation', async () => {
    const port = createTasksPortMocks(true);
    const server = await buildRoutesApp(port);

    // Unauthenticated reads return 401 and HEAD returns 404
    for (const url of [
      '/api/connections/conn-1/tasks?state=active',
      '/api/active-sessions',
      '/api/unlinked-sessions',
      '/api/tasks/task-1',
      '/api/tasks/task-1/activity',
      '/api/tasks/task-1/cloud-status',
      '/api/connections/conn-1/task-options',
      '/api/statistics',
    ]) {
      expect((await injectNoStore(server, { url })).statusCode, url).toBe(401);
      expect((await server.inject({ method: 'HEAD', url, headers: authHeaders })).statusCode, `HEAD ${url}`).toBe(404);
    }

    expect((await injectNoStore(server, { url: '/api/connections/conn-1/tasks?state=active&limit=10', headers: authHeaders })).json())
      .toEqual(sampleTasksPage);
    expect(port.tasks).toHaveBeenCalledExactlyOnceWith(requester, 'conn-1', { state: 'active', limit: '10' });

    expect((await injectNoStore(server, { url: '/api/active-sessions', headers: authHeaders })).json())
      .toEqual(sampleActiveSessions);
    expect((await injectNoStore(server, { url: '/api/unlinked-sessions?limit=5', headers: authHeaders })).json())
      .toEqual(sampleUnlinkedSessions);
    expect((await injectNoStore(server, { url: '/api/tasks/task-1', headers: authHeaders })).json())
      .toEqual(sampleTaskDetail);
    expect((await injectNoStore(server, { url: '/api/tasks/task-1/activity', headers: authHeaders })).json())
      .toEqual(sampleActivity);
    expect((await injectNoStore(server, { url: '/api/tasks/task-1/cloud-status', headers: authHeaders })).json())
      .toEqual({ state: 'completed', recordableOutcome: 'completed' });
    expect((await injectNoStore(server, { url: '/api/connections/conn-1/task-options?copilotAccountId=acc-1&includeModels=1', headers: authHeaders })).json())
      .toEqual(sampleTaskOptions);
    expect((await injectNoStore(server, { url: '/api/statistics', headers: authHeaders })).json())
      .toEqual(sampleStatistics);

    // Mutations enforce CSRF + Origin before authorization or execution
    for (const mutation of [
      { method: 'POST' as const, url: '/api/connections/conn-1/tasks', payload: startTaskPayload },
      { method: 'POST' as const, url: '/api/tasks/task-1/inputs', payload: taskInputPayload },
      { method: 'POST' as const, url: '/api/tasks/task-1/archive', payload: { confirmed: true } },
      { method: 'POST' as const, url: '/api/tasks/task-1/record-cloud-outcome', payload: { expectedState: 'completed' } },
    ]) {
      expect((await injectNoStore(server, mutation)).statusCode).toBe(401);
      expect((await injectNoStore(server, { ...mutation, headers: authHeaders })).statusCode).toBe(403);
      expect((await injectNoStore(server, { ...mutation, headers: { ...writeHeaders, origin: 'https://evil.example' } })).statusCode).toBe(403);
    }
    expect(port.authorizeStart).not.toHaveBeenCalled();
    expect(port.start).not.toHaveBeenCalled();

    const started = await injectNoStore(server, {
      method: 'POST',
      url: '/api/connections/conn-1/tasks',
      headers: writeHeaders,
      payload: startTaskPayload,
    });
    expect(started.statusCode).toBe(202);
    expect(started.headers.location).toBe('/api/tasks/task%3Afixture');
    expect(started.json()).toEqual({ taskId: 'task:fixture', state: 'queued' });
    expect(port.authorizeStart).toHaveBeenCalledExactlyOnceWith(requester, 'conn-1', startTaskPayload);
    expect(port.start).toHaveBeenCalledExactlyOnceWith(requester, 'conn-1', startTaskPayload);

    const inputRes = await injectNoStore(server, {
      method: 'POST',
      url: '/api/tasks/task-1/inputs',
      headers: writeHeaders,
      payload: taskInputPayload,
    });
    expect(inputRes.statusCode).toBe(202);
    expect(inputRes.headers.location).toBe('/api/operations/op%3Ainput-1');
    expect(port.authorizeInput).toHaveBeenCalledExactlyOnceWith(requester, 'task-1');

    const archiveRes = await injectNoStore(server, {
      method: 'POST',
      url: '/api/tasks/task-1/archive',
      headers: writeHeaders,
      payload: { confirmed: true },
    });
    expect(archiveRes.statusCode).toBe(202);
    expect(archiveRes.headers.location).toBe('/api/operations/op%3Aarchive-1');
    expect(port.authorizeArchive).toHaveBeenCalledExactlyOnceWith(requester, 'task-1');

    const outcomeRes = await injectNoStore(server, {
      method: 'POST',
      url: '/api/tasks/task-1/record-cloud-outcome',
      headers: writeHeaders,
      payload: { expectedState: 'completed' },
    });
    expect(outcomeRes.statusCode).toBe(200);
    expect(outcomeRes.json()).toEqual({ state: 'completed' });
  });

  it('rejects invalid receipts without Location header, guards optional handlers with 409, and returns 503 when tasks port is absent', async () => {
    const port = createTasksPortMocks(false);
    port.start.mockReturnValueOnce({ taskId: '../escape', state: 'queued' });
    const server = await buildRoutesApp(port);

    const invalidReceipt = await injectNoStore(server, {
      method: 'POST',
      url: '/api/connections/conn-1/tasks',
      headers: writeHeaders,
      payload: startTaskPayload,
    });
    expect(invalidReceipt.statusCode).toBe(500);
    expect(invalidReceipt.headers.location).toBeUndefined();

    for (const req of [
      { method: 'GET' as const, url: '/api/tasks/task-1/cloud-status', headers: authHeaders },
      { method: 'POST' as const, url: '/api/tasks/task-1/record-cloud-outcome', headers: writeHeaders, payload: { expectedState: 'completed' } },
      { method: 'POST' as const, url: '/api/tasks/task-1/inputs', headers: writeHeaders, payload: taskInputPayload },
      { method: 'POST' as const, url: '/api/tasks/task-1/archive', headers: writeHeaders, payload: { confirmed: true } },
    ]) {
      const res = await injectNoStore(server, req);
      expect(res.statusCode, req.url).toBe(409);
      expect(res.json()).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    }

    await server.close();
    const withoutAuthHooks = await buildRoutesApp({
      ...createTasksPortMocks(false),
      input: vi.fn(() => ({ operationId: 'op-2' })),
      archive: vi.fn(() => ({ operationId: 'op-3' })),
    });
    expect(
      (await injectNoStore(withoutAuthHooks, { method: 'POST', url: '/api/tasks/task-1/inputs', headers: writeHeaders, payload: taskInputPayload })).statusCode,
    ).toBe(202);
    expect(
      (await injectNoStore(withoutAuthHooks, { method: 'POST', url: '/api/tasks/task-1/archive', headers: writeHeaders, payload: { confirmed: true } })).statusCode,
    ).toBe(202);

    await withoutAuthHooks.close();
    const unconfigured = await buildRoutesApp(undefined);
    const res503 = await injectNoStore(unconfigured, { url: '/api/active-sessions', headers: authHeaders });
    expect(res503.statusCode).toBe(503);
    expect(res503.json()).toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  });

  it('passes zero-violation architecture scan across tasks shared, server, and web slices', () => {
    const repoRoot = resolve(import.meta.dirname, '../../../..');
    expect(
      scanArchitectureViolations({
        rootDir: repoRoot,
        scopedDirs: [
          'src/shared/slices/tasks',
          'src/server/slices/tasks',
          'src/web/slices/tasks',
        ],
      }),
    ).toEqual([]);
  });
});
