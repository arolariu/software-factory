import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import Type, { type Static, type TSchema } from 'typebox';
import Value from 'typebox/value';
import {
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
} from '../../shared/api/job-schemas.js';
import { ApiSchemas, strictObject } from '../../shared/api/schemas.js';
import { jobIdPattern, JobRunDraftSchema, runKeyPattern } from '../../shared/jobs-schema.js';
import type { JobsPort, Requester } from './portal-modules.js';
import { ApiFailure, sendProblem } from './problems.js';

export interface JobRouteGuard {
  read(request: FastifyRequest): Promise<Requester>;
  write(request: FastifyRequest): Promise<Requester>;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
type Request<P extends TSchema, Q extends TSchema, B extends TSchema> =
  FastifyRequest<{ Params: Static<P>; Querystring: Static<Q>; Body: Static<B> }>;
interface Parts<P extends TSchema, Q extends TSchema, B extends TSchema> {
  params?: P;
  querystring?: Q;
  body?: B;
  optionalBody?: boolean;
  bodyLimit?: number;
}

const empty: TSchema = ApiSchemas.empty;
const jobIdSchema = Type.String({ pattern: jobIdPattern });
const runKeySchema = Type.String({ pattern: runKeyPattern });
const draftIdSchema = JobRunDraftSchema.properties.id;

const byId = { params: ApiSchemas.byId };
const byJob = {
  params: strictObject({
    ...ApiSchemas.byId.properties,
    jobId: jobIdSchema,
  }),
};
const byJobDraft = {
  params: strictObject({
    ...byJob.params.properties,
    runKey: runKeySchema,
    draftId: draftIdSchema,
  }),
};

const smallBodyLimit = 256 * 1024;

function route<P extends TSchema, Q extends TSchema, B extends TSchema>(
  app: FastifyInstance,
  method: Method,
  url: string,
  parts: Parts<P, Q, B>,
  handler: (request: Request<P, Q, B>, reply: FastifyReply) => Promise<FastifyReply>,
): void {
  const { params, querystring, body, optionalBody, bodyLimit } = parts;
  app.route<{ Params: Static<P>; Querystring: Static<Q>; Body: Static<B> }>({
    method,
    url,
    ...(method === 'GET' && { exposeHeadRoute: false }),
    schema: {
      querystring: querystring ?? empty,
      ...(params && { params }),
      ...(body && { body }),
    },
    ...(bodyLimit !== undefined && { bodyLimit }),
    ...(optionalBody && {
      preValidation: (request, _reply, done) => {
        if (request.body === undefined) Object.assign(request, { body: {} });
        done();
      },
    }),
    errorHandler: sendProblem,
    async handler(request, reply) {
      reply.header('Cache-Control', 'no-store');
      return handler(request, reply);
    },
  });
}

function send<S extends TSchema>(reply: FastifyReply, status: number, schema: S, output: Static<S>): FastifyReply {
  if (!Value.Check(schema, output)) throw new ApiFailure('INTERNAL_ERROR');
  return reply.code(status).send(output);
}

export function registerJobRoutes(
  app: FastifyInstance,
  resolveJobs: () => JobsPort | undefined,
  guard: JobRouteGuard,
): void {
  function requireJobs(): JobsPort {
    const port = resolveJobs();
    if (!port) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return port;
  }

  route(app, 'GET', '/api/jobs', {}, async (request, reply) => {
    const principal = await guard.read(request);
    return send(reply, 200, JobsListResponse, await requireJobs().list(principal));
  });

  route(
    app,
    'POST',
    '/api/jobs/sync',
    { body: JobsSyncRequest, optionalBody: true, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      const principal = await guard.write(request);
      return send(reply, 200, JobsSyncResponse, await requireJobs().sync(principal, request.body));
    },
  );

  route(
    app,
    'POST',
    '/api/connections/:id/jobs',
    { ...byId, body: CreateJobRequest, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      const principal = await guard.write(request);
      return send(reply, 201, JobDto, await requireJobs().create(principal, request.params.id, request.body));
    },
  );

  route(
    app,
    'PATCH',
    '/api/connections/:id/jobs/:jobId/contract',
    { ...byJob, body: UpdateJobContractRequest, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      const principal = await guard.write(request);
      return send(
        reply,
        200,
        JobDto,
        await requireJobs().updateContract(principal, request.params.id, request.params.jobId, request.body),
      );
    },
  );

  route(
    app,
    'POST',
    '/api/connections/:id/jobs/:jobId/versions',
    { ...byJob, body: SaveJobVersionRequest, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      const principal = await guard.write(request);
      return send(
        reply,
        201,
        JobDto,
        await requireJobs().saveVersion(principal, request.params.id, request.params.jobId, request.body),
      );
    },
  );

  route(
    app,
    'POST',
    '/api/connections/:id/jobs/:jobId/status',
    { ...byJob, body: SetJobStatusRequest, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      const principal = await guard.write(request);
      return send(
        reply,
        200,
        JobDto,
        await requireJobs().setStatus(principal, request.params.id, request.params.jobId, request.body),
      );
    },
  );

  route(
    app,
    'DELETE',
    '/api/connections/:id/jobs/:jobId',
    { ...byJob, body: DeleteJobRequest, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      const principal = await guard.write(request);
      return send(
        reply,
        200,
        DeleteJobResponse,
        await requireJobs().delete(principal, request.params.id, request.params.jobId, request.body),
      );
    },
  );

  route(
    app,
    'POST',
    '/api/connections/:id/jobs/:jobId/run',
    { ...byJob, body: TriggerJobRunRequest, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      const principal = await guard.write(request);
      return send(
        reply,
        202,
        JobExecutionDto,
        await requireJobs().runNow(principal, request.params.id, request.params.jobId, request.body),
      );
    },
  );

  route(
    app,
    'POST',
    '/api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/publish',
    { ...byJobDraft, body: ResolveJobDraftRequest, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      const principal = await guard.write(request);
      return send(
        reply,
        200,
        JobDto,
        await requireJobs().publishDraft(
          principal,
          request.params.id,
          request.params.jobId,
          request.params.runKey,
          request.params.draftId,
          request.body,
        ),
      );
    },
  );

  route(
    app,
    'POST',
    '/api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/discard',
    { ...byJobDraft, body: ResolveJobDraftRequest, bodyLimit: smallBodyLimit },
    async (request, reply) => {
      const principal = await guard.write(request);
      return send(
        reply,
        200,
        JobDto,
        await requireJobs().discardDraft(
          principal,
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
