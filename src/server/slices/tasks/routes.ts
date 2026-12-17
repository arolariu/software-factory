import type { FastifyInstance, FastifyReply } from 'fastify';
import { ByIdParams, PagingQuery } from '../../../shared/core/schemas.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  ConfirmedRequest,
  OperationAcceptedResponse,
  type OperationAcceptedDto,
} from '../../../shared/slices/repositories/schemas.js';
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
  TasksResponse,
  UnlinkedSessionsResponse,
  type ActiveSessionSummary,
  type CloudTaskStatusDto,
  type RecordCloudOutcomeDto,
  type RecordedCloudOutcomeDto,
  type StartTask,
  type StatisticsDto,
  type TaskAcceptedDto,
  type TaskActivityDto,
  type TaskDetailDto,
  type TaskInputDto,
  type TaskOptionsDto,
  type TaskOptionsQueryDto,
  type TaskQueryDto,
  type TasksDto,
  type UnlinkedSessionsDto,
} from '../../../shared/slices/tasks/schemas.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import {
  ACTIVE_SESSIONS_ROUTE_PATH,
  CONNECTION_TASKS_ROUTE_PATH,
  STATISTICS_ROUTE_PATH,
  TASK_ACTIVITY_ROUTE_PATH,
  TASK_ARCHIVE_ROUTE_PATH,
  TASK_CLOUD_STATUS_ROUTE_PATH,
  TASK_DETAIL_ROUTE_PATH,
  TASK_INPUTS_ROUTE_PATH,
  TASK_OPTIONS_ROUTE_PATH,
  TASK_RECORD_CLOUD_OUTCOME_ROUTE_PATH,
  UNLINKED_SESSIONS_ROUTE_PATH,
} from './constants.js';

/** Domain port backing the `tasks` vertical slice HTTP endpoints (`/api/tasks*`, `/api/active-sessions`, `/api/statistics`). */
export interface TaskRoutesPort {
  tasks(requester: Requester, connectionId: string, query: TaskQueryDto): MaybePromise<TasksDto>;
  activeSessions(requester: Requester): MaybePromise<ActiveSessionSummary>;
  unlinkedSessions(requester: Requester, query: { cursor?: string; limit?: string }): MaybePromise<UnlinkedSessionsDto>;
  task(requester: Requester, taskId: string): MaybePromise<TaskDetailDto>;
  activity(
    requester: Requester,
    taskId: string,
    query: { cursor?: string; limit?: string },
  ): MaybePromise<TaskActivityDto>;
  options(requester: Requester, connectionId: string, query: TaskOptionsQueryDto): MaybePromise<TaskOptionsDto>;
  statistics(requester: Requester): MaybePromise<StatisticsDto>;
  start(requester: Requester, connectionId: string, input: StartTask): MaybePromise<TaskAcceptedDto>;
  cloudStatus?: ((requester: Requester, taskId: string) => MaybePromise<CloudTaskStatusDto>) | undefined;
  recordCloudOutcome?:
    | ((requester: Requester, taskId: string, input: RecordCloudOutcomeDto) => MaybePromise<RecordedCloudOutcomeDto>)
    | undefined;
  authorizeStart?:
    | ((requester: Requester, connectionId: string, input: StartTask) => MaybePromise<void>)
    | undefined;
  authorizeInput?: ((requester: Requester, taskId: string) => MaybePromise<void>) | undefined;
  input?:
    | ((requester: Requester, taskId: string, input: TaskInputDto) => MaybePromise<OperationAcceptedDto>)
    | undefined;
  authorizeArchive?: ((requester: Requester, taskId: string) => MaybePromise<void>) | undefined;
  archive?: ((requester: Requester, taskId: string) => MaybePromise<OperationAcceptedDto>) | undefined;
}

/** Options configuring HTTP route registration for the `tasks` vertical slice. */
export interface TaskRoutesOptions {
  /** Task, session, and statistics port (`503 TEMPORARILY_UNAVAILABLE` when `undefined`). */
  readonly tasks?: TaskRoutesPort | undefined;
  /** Unified session read and Origin/CSRF write guards bound to the portal origin. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
}

/**
 * Registers all `/api/tasks*`, `/api/connections/:id/tasks`, `/api/connections/:id/task-options`,
 * `/api/active-sessions`, `/api/unlinked-sessions`, and `/api/statistics` endpoints on `app`.
 */
export function registerTaskRoutes(app: FastifyInstance, options: TaskRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { guards } = options;

  function requireTasks(): TaskRoutesPort {
    if (!options.tasks) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return options.tasks;
  }

  function sendTaskAccepted(reply: FastifyReply, result: TaskAcceptedDto): FastifyReply {
    return registrar.sendAccepted(
      reply,
      `/api/tasks/${encodeURIComponent(result.taskId)}`,
      TaskAcceptedResponse,
      result,
    );
  }

  function sendOperationAccepted(reply: FastifyReply, result: OperationAcceptedDto): FastifyReply {
    return registrar.sendAccepted(
      reply,
      `/api/operations/${encodeURIComponent(result.operationId)}`,
      OperationAcceptedResponse,
      result,
    );
  }

  registrar.route(
    'GET',
    CONNECTION_TASKS_ROUTE_PATH,
    { params: ByIdParams, querystring: TaskQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const port = requireTasks();
      return registrar.sendJson(reply, 200, TasksResponse, await port.tasks(requester, request.params.id, request.query));
    },
  );

  registrar.route('GET', ACTIVE_SESSIONS_ROUTE_PATH, {}, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    const port = requireTasks();
    return registrar.sendJson(reply, 200, ActiveSessionsResponse, await port.activeSessions(requester));
  });

  registrar.route('GET', UNLINKED_SESSIONS_ROUTE_PATH, { querystring: PagingQuery }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    const port = requireTasks();
    return registrar.sendJson(reply, 200, UnlinkedSessionsResponse, await port.unlinkedSessions(requester, request.query));
  });

  registrar.route('GET', TASK_DETAIL_ROUTE_PATH, { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    const port = requireTasks();
    return registrar.sendJson(reply, 200, TaskDetailResponse, await port.task(requester, request.params.id));
  });

  registrar.route(
    'GET',
    TASK_ACTIVITY_ROUTE_PATH,
    { params: ByIdParams, querystring: PagingQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const port = requireTasks();
      return registrar.sendJson(
        reply,
        200,
        TaskActivityResponse,
        await port.activity(requester, request.params.id, request.query),
      );
    },
  );

  registrar.route('GET', TASK_CLOUD_STATUS_ROUTE_PATH, { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    const port = requireTasks();
    if (!port.cloudStatus) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return registrar.sendJson(
      reply,
      200,
      CloudTaskStatusResponse,
      await port.cloudStatus(requester, request.params.id),
    );
  });

  registrar.route(
    'GET',
    TASK_OPTIONS_ROUTE_PATH,
    { params: ByIdParams, querystring: TaskOptionsQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const port = requireTasks();
      return registrar.sendJson(
        reply,
        200,
        TaskOptionsResponse,
        await port.options(requester, request.params.id, request.query),
      );
    },
  );

  registrar.route('GET', STATISTICS_ROUTE_PATH, {}, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    const port = requireTasks();
    return registrar.sendJson(reply, 200, StatisticsResponse, await port.statistics(requester));
  });

  registrar.route(
    'POST',
    CONNECTION_TASKS_ROUTE_PATH,
    { params: ByIdParams, body: StartTaskRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireTasks();
      const connectionId = request.params.id;
      if (port.authorizeStart) {
        await port.authorizeStart(requester, connectionId, request.body);
      }
      return sendTaskAccepted(reply, await port.start(requester, connectionId, request.body));
    },
  );

  registrar.route(
    'POST',
    TASK_INPUTS_ROUTE_PATH,
    { params: ByIdParams, body: TaskInputRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireTasks();
      const taskId = request.params.id;
      if (port.authorizeInput) {
        await port.authorizeInput(requester, taskId);
      }
      if (!port.input) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return sendOperationAccepted(reply, await port.input(requester, taskId, request.body));
    },
  );

  registrar.route(
    'POST',
    TASK_ARCHIVE_ROUTE_PATH,
    { params: ByIdParams, body: ConfirmedRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireTasks();
      const taskId = request.params.id;
      if (port.authorizeArchive) {
        await port.authorizeArchive(requester, taskId);
      }
      if (!port.archive) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return sendOperationAccepted(reply, await port.archive(requester, taskId));
    },
  );

  registrar.route(
    'POST',
    TASK_RECORD_CLOUD_OUTCOME_ROUTE_PATH,
    { params: ByIdParams, body: RecordCloudOutcomeRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireTasks();
      if (!port.recordCloudOutcome) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        RecordedCloudOutcomeResponse,
        await port.recordCloudOutcome(requester, request.params.id, request.body),
      );
    },
  );
}
