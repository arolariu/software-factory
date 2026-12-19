import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ByIdParams } from '../../../shared/core/schemas.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  ConfirmedRequest,
  OperationAcceptedResponse,
  type OperationAcceptedDto,
} from '../../../shared/slices/repositories/schemas.js';
import {
  AnswerRunQuestionRequest,
  ByPieceDecisionParams,
  ByocQuestionSchema,
  ByRunQuestionParams,
  MergeRunRequest,
  PieceDecisionEvidenceResponse,
  PlanDecisionRequest,
  RunAcceptedResponse,
  RunActionRequest,
  RunActivityQuery,
  RunActivityResponse,
  RunDefaultsBody,
  RunDetailResponse,
  RunOptionsQuery,
  RunOptionsResponse,
  RunPullFileQuery,
  RunPullFileResponse,
  RunPullResponse,
  RunQuery,
  RunsOverviewQuery,
  RunsOverviewResponse,
  RunsResponse,
  StartRunRequest,
  TakeoverPreviewResponse,
  TakeoverRunRequest,
  type AnswerRunQuestionDto,
  type ByocQuestionDto,
  type MergeRunDto,
  type PieceDecisionEvidenceDto,
  type PlanDecisionDto,
  type RunAcceptedDto,
  type RunActionDto,
  type RunActivityDto,
  type RunActivityQueryDto,
  type RunDefaultsDto,
  type RunDetailDto,
  type RunOptionsDto,
  type RunOptionsQueryDto,
  type RunPullDto,
  type RunPullFileDto,
  type RunPullFileQueryDto,
  type RunQueryDto,
  type RunsDto,
  type RunsOverviewDto,
  type RunsOverviewQueryDto,
  type StartRunDto,
  type TakeoverPreviewDto,
  type TakeoverRunDto,
} from '../../../shared/slices/runs/schemas.js';
import { ensureCookiePlugin, type AuthenticatedSession, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import type { SseSessionRegistry } from '../../core/http/sse-registry.js';
import {
  registerRunActivityStreamRoute,
  type RunActivityStreamHandle,
} from './activity-stream-route.js';
import {
  CONNECTION_RUN_OPTIONS_ROUTE_PATH,
  CONNECTION_RUNS_ROUTE_PATH,
  RUN_ACTIONS_ROUTE_PATH,
  RUN_ACTIVITY_ROUTE_PATH,
  RUN_DEFAULTS_ROUTE_PATH,
  RUN_DETAIL_ROUTE_PATH,
  RUN_MERGE_ROUTE_PATH,
  RUN_PIECE_DECISION_ROUTE_PATH,
  RUN_PLAN_DECISIONS_ROUTE_PATH,
  RUN_PULL_FILE_ROUTE_PATH,
  RUN_PULL_ROUTE_PATH,
  RUN_QUESTION_ANSWER_ROUTE_PATH,
  RUN_REFRESH_ROUTE_PATH,
  RUN_STOP_ROUTE_PATH,
  RUN_TAKEOVER_PREVIEW_ROUTE_PATH,
  RUN_TAKEOVER_ROUTE_PATH,
  RUNS_OVERVIEW_ROUTE_PATH,
} from './constants.js';

export type { RunActivityStreamHandle };

/** Domain port backing the `runs` vertical slice HTTP endpoints (`/api/runs*`, `/api/connections/:id/{runs,run-options}`, `/api/copilot/run-defaults`). */
export interface RunRoutesPort {
  options(requester: Requester, connectionId: string, query: RunOptionsQueryDto): MaybePromise<RunOptionsDto>;
  start(requester: Requester, connectionId: string, input: StartRunDto): MaybePromise<RunAcceptedDto>;
  list(requester: Requester, connectionId: string, query: RunQueryDto): MaybePromise<RunsDto>;
  overview?: ((requester: Requester, query: RunsOverviewQueryDto) => MaybePromise<RunsOverviewDto>) | undefined;
  detail(requester: Requester, runId: string): MaybePromise<RunDetailDto>;
  pieceDecision?(requester: Requester, runId: string, decisionId: string): MaybePromise<PieceDecisionEvidenceDto>;
  activity?:
    | ((requester: Requester, runId: string, query: RunActivityQueryDto) => MaybePromise<RunActivityDto>)
    | undefined;
  activityStream?:
    | ((
        requester: Requester,
        runId: string,
        query: RunActivityQueryDto,
      ) => MaybePromise<RunActivityStreamHandle>)
    | undefined;
  pull?: ((requester: Requester, runId: string) => MaybePromise<RunPullDto>) | undefined;
  pullFile?:
    | ((
        requester: Requester,
        runId: string,
        query: RunPullFileQueryDto,
      ) => MaybePromise<RunPullFileDto>)
    | undefined;
  refresh?: ((requester: Requester, runId: string) => MaybePromise<RunDetailDto>) | undefined;
  takeoverPreview?: ((requester: Requester, runId: string) => MaybePromise<TakeoverPreviewDto>) | undefined;
  takeover?:
    | ((requester: Requester, runId: string, input: TakeoverRunDto) => MaybePromise<RunDetailDto>)
    | undefined;
  merge?:
    | ((
        requester: Requester,
        runId: string,
        input: MergeRunDto,
      ) => MaybePromise<{ statusCode: 200 | 202; detail: RunDetailDto }>)
    | undefined;
  answerQuestion?:
    | ((
        requester: Requester,
        runId: string,
        questionId: string,
        input: AnswerRunQuestionDto,
      ) => MaybePromise<ByocQuestionDto>)
    | undefined;
  decide(requester: Requester, runId: string, input: PlanDecisionDto, confirmOwner?: () => Promise<void>): MaybePromise<OperationAcceptedDto>;
  act(requester: Requester, runId: string, input: RunActionDto, confirmOwner?: () => Promise<void>): MaybePromise<OperationAcceptedDto>;
  stop(requester: Requester, runId: string): MaybePromise<OperationAcceptedDto>;
  defaults(requester: Requester): MaybePromise<RunDefaultsDto>;
  saveDefaults(requester: Requester, input: RunDefaultsDto): MaybePromise<RunDefaultsDto>;
}

/** Options configuring HTTP route registration for the `runs` vertical slice. */
export interface RunRoutesOptions {
  /** Runs domain port (or lazy resolver), returning `409 CAPABILITY_UNAVAILABLE` when `undefined`. */
  readonly runs?: RunRoutesPort | (() => RunRoutesPort | undefined) | undefined;
  /** Unified session read and Origin/CSRF write guards bound to the portal origin. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
  /** Shared SSE session registry closing live activity streams on logout and shutdown. */
  readonly sseRegistry?: SseSessionRegistry | undefined;
}

/**
 * Registers all `/api/runs*`, `/api/connections/:id/run-options`, `/api/connections/:id/runs`,
 * and `/api/copilot/run-defaults` endpoints on `app`.
 */
export function registerRunRoutes(app: FastifyInstance, options: RunRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { guards } = options;

  function requireRuns(): RunRoutesPort {
    const port = typeof options.runs === 'function' ? options.runs() : options.runs;
    if (!port) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return port;
  }

  function confirmOwner(request: FastifyRequest, original: AuthenticatedSession) {
    return async () => {
      const current = await guards.requireWrite(request);
      if (current.sessionId !== original.sessionId || current.requester.id !== original.requester.id) {
        throw new ApiFailure('AUTH_REQUIRED');
      }
    };
  }

  function sendRunAccepted(reply: FastifyReply, result: RunAcceptedDto): FastifyReply {
    return registrar.sendAccepted(
      reply,
      `/api/runs/${encodeURIComponent(result.runId)}`,
      RunAcceptedResponse,
      result,
    );
  }

  function sendRunOperationAccepted(
    reply: FastifyReply,
    runId: string,
    result: OperationAcceptedDto,
  ): FastifyReply {
    return registrar.sendAccepted(
      reply,
      `/api/runs/${encodeURIComponent(runId)}`,
      OperationAcceptedResponse,
      result,
    );
  }

  registrar.route(
    'GET',
    CONNECTION_RUN_OPTIONS_ROUTE_PATH,
    { params: ByIdParams, querystring: RunOptionsQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      return registrar.sendJson(
        reply,
        200,
        RunOptionsResponse,
        await requireRuns().options(requester, request.params.id, request.query),
      );
    },
  );

  registrar.route(
    'GET',
    CONNECTION_RUNS_ROUTE_PATH,
    { params: ByIdParams, querystring: RunQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      return registrar.sendJson(
        reply,
        200,
        RunsResponse,
        await requireRuns().list(requester, request.params.id, request.query),
      );
    },
  );

  registrar.route(
    'GET',
    RUNS_OVERVIEW_ROUTE_PATH,
    { querystring: RunsOverviewQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const readOverview = requireRuns().overview;
      if (!readOverview) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(reply, 200, RunsOverviewResponse, await readOverview(requester, request.query));
    },
  );

  registrar.route('GET', RUN_DETAIL_ROUTE_PATH, { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(
      reply,
      200,
      RunDetailResponse,
      await requireRuns().detail(requester, request.params.id),
    );
  });

  registrar.route('GET', RUN_PIECE_DECISION_ROUTE_PATH, { params: ByPieceDecisionParams }, async (request, reply) => {
    const owner = await guards.requireRead(request);
    const read = requireRuns().pieceDecision;
    if (!read) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    const evidence = await read(owner.requester, request.params.id, request.params.decisionId);
    const current = await guards.requireRead(request);
    if (current.sessionId !== owner.sessionId || current.requester.id !== owner.requester.id) {
      throw new ApiFailure('AUTH_REQUIRED');
    }
    return registrar.sendJson(reply, 200, PieceDecisionEvidenceResponse, evidence);
  });

  registrar.route(
    'GET',
    RUN_ACTIVITY_ROUTE_PATH,
    { params: ByIdParams, querystring: RunActivityQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const readActivity = requireRuns().activity;
      if (!readActivity) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        RunActivityResponse,
        await readActivity(requester, request.params.id, request.query),
      );
    },
  );

  registerRunActivityStreamRoute(registrar, {
    resolveActivityStream: () => requireRuns().activityStream,
    guards,
    sseRegistry: options.sseRegistry,
    querySchema: RunActivityQuery,
  });

  registrar.route('GET', RUN_PULL_ROUTE_PATH, { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    const readPull = requireRuns().pull;
    if (!readPull) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return registrar.sendJson(reply, 200, RunPullResponse, await readPull(requester, request.params.id));
  });

  registrar.route(
    'GET',
    RUN_PULL_FILE_ROUTE_PATH,
    { params: ByIdParams, querystring: RunPullFileQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const readPullFile = requireRuns().pullFile;
      if (!readPullFile) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        RunPullFileResponse,
        await readPullFile(requester, request.params.id, request.query),
      );
    },
  );

  registrar.route('GET', RUN_TAKEOVER_PREVIEW_ROUTE_PATH, { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    const readPreview = requireRuns().takeoverPreview;
    if (!readPreview) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return registrar.sendJson(
      reply,
      200,
      TakeoverPreviewResponse,
      await readPreview(requester, request.params.id),
    );
  });

  registrar.route('GET', RUN_DEFAULTS_ROUTE_PATH, {}, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, RunDefaultsBody, await requireRuns().defaults(requester));
  });

  registrar.route(
    'POST',
    CONNECTION_RUNS_ROUTE_PATH,
    { params: ByIdParams, body: StartRunRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return sendRunAccepted(reply, await requireRuns().start(requester, request.params.id, request.body));
    },
  );

  registrar.route(
    'POST',
    RUN_PLAN_DECISIONS_ROUTE_PATH,
    { params: ByIdParams, body: PlanDecisionRequest },
    async (request, reply) => {
      const session = await guards.requireWrite(request);
      const runId = request.params.id;
      const runs = requireRuns();
      const result = request.body.decision === 'approve'
        ? await runs.decide(session.requester, runId, request.body, confirmOwner(request, session))
        : await runs.decide(session.requester, runId, request.body);
      return sendRunOperationAccepted(reply, runId, result);
    },
  );

  registrar.route(
    'POST',
    RUN_ACTIONS_ROUTE_PATH,
    { params: ByIdParams, body: RunActionRequest },
    async (request, reply) => {
      const session = await guards.requireWrite(request);
      const runId = request.params.id;
      const runs = requireRuns();
      const result = 'decisionId' in request.body || 'holdId' in request.body
        ? await runs.act(session.requester, runId, request.body, confirmOwner(request, session))
        : await runs.act(session.requester, runId, request.body);
      return sendRunOperationAccepted(reply, runId, result);
    },
  );

  registrar.route(
    'POST',
    RUN_STOP_ROUTE_PATH,
    { params: ByIdParams, body: ConfirmedRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const runId = request.params.id;
      return sendRunOperationAccepted(reply, runId, await requireRuns().stop(requester, runId));
    },
  );

  registrar.route('POST', RUN_REFRESH_ROUTE_PATH, { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireWrite(request);
    const refresh = requireRuns().refresh;
    if (!refresh) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return registrar.sendJson(reply, 200, RunDetailResponse, await refresh(requester, request.params.id));
  });

  registrar.route(
    'POST',
    RUN_TAKEOVER_ROUTE_PATH,
    { params: ByIdParams, body: TakeoverRunRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const takeover = requireRuns().takeover;
      if (!takeover) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        RunDetailResponse,
        await takeover(requester, request.params.id, request.body),
      );
    },
  );

  registrar.route(
    'POST',
    RUN_MERGE_ROUTE_PATH,
    { params: ByIdParams, body: MergeRunRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const merge = requireRuns().merge;
      if (!merge) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const result = await merge(requester, request.params.id, request.body);
      return registrar.sendJson(reply, result.statusCode, RunDetailResponse, result.detail);
    },
  );

  registrar.route(
    'POST',
    RUN_QUESTION_ANSWER_ROUTE_PATH,
    { params: ByRunQuestionParams, body: AnswerRunQuestionRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const answerQuestion = requireRuns().answerQuestion;
      if (!answerQuestion) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        ByocQuestionSchema,
        await answerQuestion(requester, request.params.id, request.params.questionId, request.body),
      );
    },
  );

  registrar.route('PUT', RUN_DEFAULTS_ROUTE_PATH, { body: RunDefaultsBody }, async (request, reply) => {
    const { requester } = await guards.requireWrite(request);
    return registrar.sendJson(
      reply,
      200,
      RunDefaultsBody,
      await requireRuns().saveDefaults(requester, request.body),
    );
  });
}
