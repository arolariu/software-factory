import type { FastifyInstance } from 'fastify';
import { ByIdParams } from '../../../shared/core/schemas.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  ByJobDraftParams,
  ByJobParams,
  CreateJobRequest,
  DeleteJobRequest,
  DeleteJobResponse,
  JobDto,
  JobExecutionDto,
  JobsListResponse,
  JobsSyncRequest,
  JobsSyncResponse,
  ResolveJobDraftRequest,
  SaveJobVersionRequest,
  SetJobStatusRequest,
  TriggerJobRunRequest,
  UpdateJobContractRequest,
} from '../../../shared/slices/jobs/schemas.js';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import {
  CONNECTION_JOBS_ROUTE_PATH,
  JOB_CONTRACT_ROUTE_PATH,
  JOB_DETAIL_ROUTE_PATH,
  JOB_DRAFT_DISCARD_ROUTE_PATH,
  JOB_DRAFT_PUBLISH_ROUTE_PATH,
  JOB_RUN_ROUTE_PATH,
  JOB_STATUS_ROUTE_PATH,
  JOB_VERSIONS_ROUTE_PATH,
  JOBS_LIST_ROUTE_PATH,
  JOBS_SYNC_ROUTE_PATH,
} from './constants.js';

/** Domain port backing the 10 scheduled-jobs HTTP endpoints (`/api/jobs*`, `/api/connections/:id/jobs*`). */
export interface JobRoutesPort {
  list(requester: Requester): MaybePromise<JobsListResponse>;
  sync(requester: Requester, input?: JobsSyncRequest): MaybePromise<JobsSyncResponse>;
  create(requester: Requester, connectionId: string, input: CreateJobRequest, checkedHead?: string): MaybePromise<JobDto>;
  updateContract(
    requester: Requester,
    connectionId: string,
    jobId: string,
    input: UpdateJobContractRequest,
  ): MaybePromise<JobDto>;
  saveVersion(
    requester: Requester,
    connectionId: string,
    jobId: string,
    input: SaveJobVersionRequest,
  ): MaybePromise<JobDto>;
  setStatus(
    requester: Requester,
    connectionId: string,
    jobId: string,
    input: SetJobStatusRequest,
  ): MaybePromise<JobDto>;
  delete(
    requester: Requester,
    connectionId: string,
    jobId: string,
    input: DeleteJobRequest,
  ): MaybePromise<DeleteJobResponse>;
  runNow(
    requester: Requester,
    connectionId: string,
    jobId: string,
    input: TriggerJobRunRequest,
  ): MaybePromise<JobExecutionDto>;
  publishDraft(
    requester: Requester,
    connectionId: string,
    jobId: string,
    runKey: string,
    draftId: string,
    input: ResolveJobDraftRequest,
  ): MaybePromise<JobDto>;
  discardDraft(
    requester: Requester,
    connectionId: string,
    jobId: string,
    runKey: string,
    draftId: string,
    input: ResolveJobDraftRequest,
  ): MaybePromise<JobDto>;
}

/** Options configuring HTTP route registration for the `jobs` vertical slice. */
export interface JobRoutesOptions {
  /** Jobs domain port (or lazy resolver), returning `409 CAPABILITY_UNAVAILABLE` when `undefined`. */
  readonly jobs?: JobRoutesPort | (() => JobRoutesPort | undefined) | undefined;
  /** Unified session read and Origin/CSRF write guards bound to the portal origin. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
}

/**
 * Registers all 10 `/api/jobs*` and `/api/connections/:id/jobs*` endpoints on `app` with
 * `Cache-Control: no-store`, `256 KiB` body limits, Origin/CSRF write guards, and TypeBox validation.
 */
export function registerJobRoutes(app: FastifyInstance, options: JobRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  const { guards } = options;

  function requireJobs(): JobRoutesPort {
    const port = typeof options.jobs === 'function' ? options.jobs() : options.jobs;
    if (!port) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return port;
  }

  registrar.route('GET', JOBS_LIST_ROUTE_PATH, {}, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, JobsListResponse, await requireJobs().list(requester));
  });

  registrar.route(
    'POST',
    JOBS_SYNC_ROUTE_PATH,
    { body: JobsSyncRequest, optionalBody: true, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        200,
        JobsSyncResponse,
        await requireJobs().sync(requester, request.body),
      );
    },
  );

  registrar.route(
    'POST',
    CONNECTION_JOBS_ROUTE_PATH,
    { params: ByIdParams, body: CreateJobRequest, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const match = request.headers['if-match'];
      if (match !== undefined && !/^"[0-9a-f]{40}"$/.test(match)) throw new ApiFailure('INVALID_REQUEST');
      return registrar.sendJson(
        reply,
        201,
        JobDto,
        await requireJobs().create(requester, request.params.id, request.body, match?.slice(1, -1)),
      );
    },
  );

  registrar.route(
    'PATCH',
    JOB_CONTRACT_ROUTE_PATH,
    { params: ByJobParams, body: UpdateJobContractRequest, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        200,
        JobDto,
        await requireJobs().updateContract(
          requester,
          request.params.id,
          request.params.jobId,
          request.body,
        ),
      );
    },
  );

  registrar.route(
    'POST',
    JOB_VERSIONS_ROUTE_PATH,
    { params: ByJobParams, body: SaveJobVersionRequest, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        201,
        JobDto,
        await requireJobs().saveVersion(
          requester,
          request.params.id,
          request.params.jobId,
          request.body,
        ),
      );
    },
  );

  registrar.route(
    'POST',
    JOB_STATUS_ROUTE_PATH,
    { params: ByJobParams, body: SetJobStatusRequest, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        200,
        JobDto,
        await requireJobs().setStatus(
          requester,
          request.params.id,
          request.params.jobId,
          request.body,
        ),
      );
    },
  );

  registrar.route(
    'DELETE',
    JOB_DETAIL_ROUTE_PATH,
    { params: ByJobParams, body: DeleteJobRequest, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        200,
        DeleteJobResponse,
        await requireJobs().delete(
          requester,
          request.params.id,
          request.params.jobId,
          request.body,
        ),
      );
    },
  );

  registrar.route(
    'POST',
    JOB_RUN_ROUTE_PATH,
    { params: ByJobParams, body: TriggerJobRunRequest, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        202,
        JobExecutionDto,
        await requireJobs().runNow(
          requester,
          request.params.id,
          request.params.jobId,
          request.body,
        ),
      );
    },
  );

  registrar.route(
    'POST',
    JOB_DRAFT_PUBLISH_ROUTE_PATH,
    { params: ByJobDraftParams, body: ResolveJobDraftRequest, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        200,
        JobDto,
        await requireJobs().publishDraft(
          requester,
          request.params.id,
          request.params.jobId,
          request.params.runKey,
          request.params.draftId,
          request.body,
        ),
      );
    },
  );

  registrar.route(
    'POST',
    JOB_DRAFT_DISCARD_ROUTE_PATH,
    { params: ByJobDraftParams, body: ResolveJobDraftRequest, bodyLimit: SMALL_JSON_BODY_LIMIT },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      return registrar.sendJson(
        reply,
        200,
        JobDto,
        await requireJobs().discardDraft(
          requester,
          request.params.id,
          request.params.jobId,
          request.params.runKey,
          request.params.draftId,
          request.body,
        ),
      );
    },
  );
}
