import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  ActiveSessionsResponse,
  CloudTaskStatusResponse,
  RecordCloudOutcomeRequest,
  RecordedCloudOutcomeResponse,
  StartTaskRequest,
  StatisticsResponse,
  TaskAcceptedResponse,
  TaskActivityResponse,
  TaskDetailResponse,
  TaskInputRequest,
  TaskOptionsQuery,
  TaskOptionsResponse,
  TaskQuery,
  TaskSchemas,
  TasksResponse,
  UnlinkedSessionsResponse,
} from './schemas.js';

describe('tasks slice TypeBox schemas', () => {
  it('validates task starts, session owners, active sessions, statistics, and cloud outcome contracts', () => {
    const start = { startRequestId: 'request-1', workItemKey: '42', copilotAccountId: 'copilot-1' };
    expect(Value.Check(StartTaskRequest, start)).toBe(true);
    expect(Value.Check(StartTaskRequest, { ...start, requesterId: 'user-1' })).toBe(false);
    expect(Value.Check(StartTaskRequest, { startRequestId: 'r', workItemKey: '42' })).toBe(false);
    expect(Value.Check(TaskQuery, { state: 'active', limit: '25' })).toBe(true);
    expect(Value.Check(TaskOptionsQuery, { copilotAccountId: 'copilot-1', includeModels: '1' })).toBe(true);
    expect(Value.Check(TaskAcceptedResponse, { taskId: 'task-1', state: 'queued' })).toBe(true);
    expect(Value.Check(TaskInputRequest, { requestId: 'req-1', kind: 'context', text: 'Use strict mode.' })).toBe(true);
    expect(
      Value.Check(TaskInputRequest, {
        requestId: 'req-2',
        kind: 'answer',
        questionId: 'q-1',
        text: 'Approved.',
      }),
    ).toBe(true);

    const session = {
      sessionId: 'session-1',
      owner: { kind: 'task', taskId: 'task-1' },
      repoId: 'repo',
      workItemKey: '42',
      title: null,
      issueUrl: null,
      state: 'running',
      blocker: null,
    };
    const sessions = (...items: object[]) =>
      Value.Check(ActiveSessionsResponse, {
        repositories: [{ id: 'r', name: 'Repo', provider: 'github' }],
        unchecked: [],
        sessions: items,
      });
    const planner = { kind: 'run', runId: 'run-1', pieceId: null, role: 'planner' };
    expect(
      sessions(session, {
        ...session,
        sessionId: 'run-1:plan',
        owner: planner,
        blocker: 'plan_approval',
        connectionId: 'conn',
      }),
    ).toBe(true);
    for (const blocker of ['checks_approval', 'deployment_approval', 'agent_waiting']) {
      const owner = { kind: 'run', runId: 'run-1', pieceId: 'p2', role: 'implementer' };
      expect(sessions({ ...session, owner, blocker }), blocker).toBe(true);
    }
    for (const changed of [
      { owner: { kind: 'task' } },
      { owner: { kind: 'run', runId: 'run-1', role: 'planner' } },
      { owner: { kind: 'run', runId: 'run-1', pieceId: null, role: 'architect' } },
      { owner: { ...planner, taskId: 'task-1' } },
      { taskId: 'task-1' },
      { runId: 'run-1' },
      { role: 'planner' },
      { sessionId: undefined },
      { blocker: 'workflow_approval' },
    ]) {
      expect(sessions({ ...session, ...changed }), JSON.stringify(changed)).toBe(false);
    }

    expect(
      Value.Check(TasksResponse, {
        items: [
          {
            taskId: 'task-1',
            repoId: 'repo-1',
            workItemKey: '42',
            title: null,
            issueUrl: null,
            state: 'running',
          },
        ],
        nextCursor: null,
      }),
    ).toBe(true);
    expect(
      Value.Check(UnlinkedSessionsResponse, {
        availability: { available: true },
        items: [{ id: 's-1', runtimeKind: 'github_cloud', title: 'Session', url: 'https://github.com/org/repo/pull/1' }],
        nextCursor: null,
      }),
    ).toBe(true);
    expect(
      Value.Check(TaskDetailResponse, {
        task: {
          taskId: 'task-1',
          repoId: 'repo-1',
          workItemKey: '42',
          title: 'Fix',
          issueUrl: 'https://github.com/org/repo/issues/42',
          state: 'running',
        },
        sessionState: 'running',
        observedAt: '2026-12-16T00:00:00Z',
        pendingQuestion: null,
        actions: {
          context: { available: true },
          answer: { available: false, reasonCode: 'NO_PENDING_QUESTION' },
          archive: { available: true },
        },
        draftPrUrl: null,
      }),
    ).toBe(true);
    expect(
      Value.Check(CloudTaskStatusResponse, {
        state: 'completed',
        usage: { unit: 'premium_requests', amount: 2 },
        recordableOutcome: 'completed',
      }),
    ).toBe(true);
    expect(Value.Check(RecordCloudOutcomeRequest, { expectedState: 'completed' })).toBe(true);
    expect(Value.Check(RecordedCloudOutcomeResponse, { state: 'completed' })).toBe(true);
    expect(
      Value.Check(TaskActivityResponse, {
        availability: { available: true },
        items: [{ id: 'a-1', at: '2026-12-16T00:00:00Z', kind: 'started', summary: 'Started' }],
        nextCursor: null,
      }),
    ).toBe(true);
    expect(
      Value.Check(TaskOptionsResponse, {
        copilotAccountId: 'copilot-1',
        launch: { available: true },
        featureBranch: { available: true },
        models: { availability: { available: true }, items: [] },
      }),
    ).toBe(true);
    expect(
      Value.Check(StatisticsResponse, {
        activeTasks: 1,
        completed: 2,
        stopped: 0,
        failed: 0,
        draftPrs: 1,
        credits: { measured: 10, unmeasuredTasks: 0 },
        repositories: [],
        unchecked: [],
        weekly: [{ weekStart: '2026-12-14', completed: 2, credits: 10 }],
      }),
    ).toBe(true);
    expect(TaskSchemas.tasks).toBe(TasksResponse);
  });
});
