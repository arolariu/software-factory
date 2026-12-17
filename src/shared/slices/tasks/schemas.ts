import Type, { type Static } from 'typebox';
import {
  at,
  availability,
  availablePage,
  id,
  names,
  nullable,
  page,
  pagination,
  strictObject,
  urlSchema as url,
} from '../../core/schemas.js';
import {
  CLOUD_AGENT_TASK_STATES,
  CLOUD_USAGE_UNITS,
  SESSION_BLOCKERS,
  SESSION_ROLES,
  TASK_PROVIDERS,
  TASK_RUNTIMES,
  TASK_SESSION_STATES,
  TASK_STATES,
  TASK_TERMINAL_STATES,
} from './constants.js';

const text = Type.String();
const nonempty = Type.String({ minLength: 1 });
const count = Type.Integer({ minimum: 0 });
const credits = Type.Number({ minimum: 0 });
const provider = names(...TASK_PROVIDERS);
const runtime = names(...TASK_RUNTIMES);
const sessionState = names(...TASK_SESSION_STATES);
const taskState = names(...TASK_STATES);
const terminalTaskState = names(...TASK_TERMINAL_STATES);
const sessionRole = names(...SESSION_ROLES);

/** Schema for a repository withheld from cross-repository reads because its access is unverified. */
export const WithheldRepositorySchema = strictObject({
  id,
  connectionId: id,
  name: nonempty,
  provider,
});
export type WithheldRepositoryDto = Static<typeof WithheldRepositorySchema>;

/** Discriminated owner reference (`task` vs `run`) for an active session row. */
export const SessionOwnerSchema = Type.Union([
  strictObject({ kind: Type.Literal('task'), taskId: id }),
  strictObject({ kind: Type.Literal('run'), runId: id, pieceId: nullable(id), role: sessionRole }),
]);
export type SessionOwnerDto = Static<typeof SessionOwnerSchema>;

/** Wire DTO schema for a summary task item. */
export const TaskItemSchema = strictObject({
  taskId: id,
  repoId: id,
  workItemKey: id,
  title: nullable(text),
  issueUrl: nullable(url),
  state: taskState,
});
export type TaskItemDto = Static<typeof TaskItemSchema>;

/** Query-string schema for `GET /api/connections/:id/tasks`. */
export const TaskQuery = strictObject({
  state: Type.Literal('active'),
  ...pagination,
});
export type TaskQueryDto = Static<typeof TaskQuery>;

/** Query-string schema for `GET /api/connections/:id/task-options`. */
export const TaskOptionsQuery = strictObject({
  copilotAccountId: Type.Optional(id),
  includeModels: Type.Optional(Type.Literal('1')),
});
export type TaskOptionsQueryDto = Static<typeof TaskOptionsQuery>;

/** Paginated response schema for `GET /api/connections/:id/tasks`. */
export const TasksResponse = page(TaskItemSchema);
export type TasksDto = Static<typeof TasksResponse>;

/** Response schema for `GET /api/active-sessions`. */
export const ActiveSessionsResponse = strictObject({
  repositories: Type.Array(strictObject({ id, name: nonempty, provider })),
  unchecked: Type.Array(WithheldRepositorySchema),
  sessions: Type.Array(
    strictObject({
      sessionId: id,
      owner: SessionOwnerSchema,
      repoId: id,
      workItemKey: id,
      title: nullable(text),
      issueUrl: nullable(url),
      state: sessionState,
      blocker: nullable(names(...SESSION_BLOCKERS)),
      connectionId: Type.Optional(id),
    }),
  ),
});
export type ActiveSessionSummary = Static<typeof ActiveSessionsResponse>;

/** Response schema for `GET /api/unlinked-sessions`. */
export const UnlinkedSessionsResponse = availablePage(
  strictObject({
    id,
    runtimeKind: runtime,
    title: nullable(text),
    url: nullable(url),
  }),
);
export type UnlinkedSessionsDto = Static<typeof UnlinkedSessionsResponse>;

/** Response schema for `GET /api/tasks/:id`. */
export const TaskDetailResponse = strictObject({
  task: TaskItemSchema,
  sessionState: nullable(sessionState),
  observedAt: nullable(at),
  sessionUrl: Type.Optional(url),
  cloudStatusAvailable: Type.Optional(Type.Literal(true)),
  sdkUsage: Type.Optional(
    strictObject({
      observedAt: at,
      nanoAiu: nullable(count),
      premiumRequests: nullable(credits),
    }),
  ),
  pendingQuestion: nullable(strictObject({ id, text })),
  actions: strictObject({ context: availability, answer: availability, archive: availability }),
  draftPrUrl: nullable(url),
});
export type TaskDetailDto = Static<typeof TaskDetailResponse>;

/** Response schema for `GET /api/tasks/:id/cloud-status`. */
export const CloudTaskStatusResponse = strictObject({
  state: nullable(names(...CLOUD_AGENT_TASK_STATES)),
  usage: Type.Optional(
    strictObject({
      unit: names(...CLOUD_USAGE_UNITS),
      amount: credits,
    }),
  ),
  recordableOutcome: Type.Optional(terminalTaskState),
});
export type CloudTaskStatusDto = Static<typeof CloudTaskStatusResponse>;

/** Request body schema for `POST /api/tasks/:id/record-cloud-outcome`. */
export const RecordCloudOutcomeRequest = strictObject({
  expectedState: terminalTaskState,
});
export type RecordCloudOutcomeDto = Static<typeof RecordCloudOutcomeRequest>;

/** Response schema for `POST /api/tasks/:id/record-cloud-outcome`. */
export const RecordedCloudOutcomeResponse = strictObject({
  state: terminalTaskState,
});
export type RecordedCloudOutcomeDto = Static<typeof RecordedCloudOutcomeResponse>;

/** Response schema for `GET /api/tasks/:id/activity`. */
export const TaskActivityResponse = availablePage(
  strictObject({
    id,
    at,
    kind: id,
    summary: text,
  }),
);
export type TaskActivityDto = Static<typeof TaskActivityResponse>;

/** Response schema for `GET /api/connections/:id/task-options`. */
export const TaskOptionsResponse = strictObject({
  copilotAccountId: nullable(id),
  launch: availability,
  featureBranch: availability,
  modelPicker: Type.Optional(Type.Literal(true)),
  models: strictObject({
    availability,
    items: Type.Array(strictObject({ id, name: text, supportedEfforts: Type.Array(nonempty) })),
  }),
});
export type TaskOptionsDto = Static<typeof TaskOptionsResponse>;

/** Usage summary schema shared across task and run statistics responses. */
export const TaskCreditsUsageSchema = strictObject({
  measured: nullable(credits),
  unmeasuredTasks: count,
});

const taskOutcomesProperties = {
  activeTasks: count,
  completed: count,
  stopped: count,
  failed: count,
  draftPrs: count,
  credits: TaskCreditsUsageSchema,
};

const runStatisticsUsageSchema = strictObject({
  aiCredits: nullable(credits),
  premiumRequests: nullable(credits),
  unmeasuredSessions: count,
});

/** Response schema for `GET /api/statistics`. */
export const StatisticsResponse = strictObject({
  ...taskOutcomesProperties,
  repositories: Type.Array(strictObject({ repoId: id, name: nonempty, ...taskOutcomesProperties })),
  unchecked: Type.Array(WithheldRepositorySchema),
  weekly: Type.Array(
    strictObject({
      weekStart: Type.String({ format: 'date' }),
      completed: nullable(count),
      credits: nullable(credits),
    }),
  ),
  runs: Type.Optional(
    strictObject({
      active: count,
      completed: count,
      deliveredPrs: count,
      usage: runStatisticsUsageSchema,
    }),
  ),
});
export type StatisticsDto = Static<typeof StatisticsResponse>;

/** Request body schema for `POST /api/connections/:id/tasks`. */
export const StartTaskRequest = strictObject({
  startRequestId: id,
  workItemKey: id,
  copilotAccountId: id,
  overrides: Type.Optional(
    strictObject({
      model: Type.Optional(nonempty),
      reasoningEffort: Type.Optional(nonempty),
      featureBranch: Type.Optional(nonempty),
      extraInstructions: Type.Optional(text),
    }),
  ),
});
export type StartTask = Static<typeof StartTaskRequest>;

/** Request body schema for `POST /api/tasks/:id/inputs`. */
export const TaskInputRequest = Type.Union([
  strictObject({ requestId: id, kind: Type.Literal('context'), text: nonempty }),
  strictObject({ requestId: id, kind: Type.Literal('answer'), questionId: id, text: nonempty }),
]);
export type TaskInputDto = Static<typeof TaskInputRequest>;

/** `202 Accepted` receipt schema for `POST /api/connections/:id/tasks`. */
export const TaskAcceptedResponse = strictObject({
  taskId: id,
  state: Type.Literal('queued'),
});
export type TaskAcceptedDto = Static<typeof TaskAcceptedResponse>;

/** Grouped TypeBox schema registry for the `tasks` vertical slice. */
export const TaskSchemas = {
  taskQuery: TaskQuery,
  optionsQuery: TaskOptionsQuery,
  tasks: TasksResponse,
  activeSessions: ActiveSessionsResponse,
  unlinkedSessions: UnlinkedSessionsResponse,
  task: TaskDetailResponse,
  cloudTaskStatus: CloudTaskStatusResponse,
  recordCloudOutcome: RecordCloudOutcomeRequest,
  recordedCloudOutcome: RecordedCloudOutcomeResponse,
  activity: TaskActivityResponse,
  taskOptions: TaskOptionsResponse,
  statistics: StatisticsResponse,
  startTask: StartTaskRequest,
  taskInput: TaskInputRequest,
  taskAccepted: TaskAcceptedResponse,
} as const;
