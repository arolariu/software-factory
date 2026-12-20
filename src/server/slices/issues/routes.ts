import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ByIdParams, ByKeyParams, EmptySchema } from '../../../shared/core/schemas.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  ATTACHMENT_MAX_BYTES,
  attachmentMimeTypes,
  AttachmentUploadRequest,
  AttachmentUploadResponse,
  type AttachmentMimeType,
} from '../../../shared/slices/artifacts/attachments.js';
import {
  classifyDraftFailure,
  type DraftFailureCategory,
} from '../../../shared/slices/issues/draft.js';
import {
  CloseIssueRequest,
  CreateIssueRequest,
  DraftedIssueFieldResponse,
  DraftedIssueResponse,
  DraftIssueFieldRequest,
  DraftIssueRequest,
  IssueClosedResponse,
  IssueCommentRequest,
  IssueCreatedResponse,
  IssueCreateOptionsQuery,
  IssueCreateOptionsResponse,
  IssueDetailQuery,
  IssueDetailResponse,
  IssueQuery,
  IssuesSnapshotResponse,
  IssueUpdatedResponse,
  UpdateIssueRequest,
  type CloseIssueDto,
  type CreateIssueDto,
  type DraftedIssueDto,
  type DraftedIssueFieldDto,
  type DraftIssueDto,
  type DraftIssueFieldDto,
  type IssueClosedDto,
  type IssueCommentDto,
  type IssueCreatedDto,
  type IssueCreateOptionsDto,
  type IssueCreateOptionsQueryDto,
  type IssueDetailDto,
  type IssueDetailQueryDto,
  type IssueQueryDto,
  type IssuesSnapshotDto,
  type IssueUpdatedDto,
  type UpdateIssueDto,
} from '../../../shared/slices/issues/schemas.js';
import { NO_STORE_CACHE_CONTROL } from '../../core/http/constants.js';
import { ensureCookiePlugin, type HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure, sendProblem } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';
import type { SseSessionRegistry } from '../../core/http/sse-registry.js';
import { registerBrainstormRoutes } from './brainstorming/routes.js';
import type { BrainstormService } from './brainstorming/service.js';
import { logEvent } from '../../core/telemetry/logger.js';
import {
  ATTACHMENT_BATCH_ABANDON_ROUTE_PATH,
  ATTACHMENT_CANCEL_ROUTE_PATH,
  ATTACHMENT_PREVIEW_ROUTE_PATH,
  ATTACHMENT_RECHECK_ROUTE_PATH,
  ATTACHMENT_UPLOAD_BODY_LIMIT,
  ATTACHMENTS_ROUTE_PATH,
  DRAFT_LOG_PHASES,
  DRAFT_PROBLEM_CODES,
  ISSUE_CLOSE_ROUTE_PATH,
  ISSUE_CREATE_OPTIONS_ROUTE_PATH,
  ISSUE_DETAIL_ROUTE_PATH,
  ISSUE_DRAFT_FIELD_ROUTE_PATH,
  ISSUE_DRAFT_ROUTE_PATH,
  ISSUES_ROUTE_PATH,
  MAX_DRAFT_ATTEMPTS,
} from './constants.js';
import { DraftExecutionError, DraftResponseError } from './drafting/drafter.js';

/**
 * Emits a bounded, redacted `WORK_ITEM_DRAFT_FAILED` warning log (never recording prompts, titles,
 * bodies, secrets, or raw model responses) and returns the classified {@link DraftFailureCategory}.
 */
export function logDraftFailure(error: unknown): DraftFailureCategory {
  const category = classifyDraftFailure(error);
  const diagnostics =
    error instanceof DraftExecutionError || error instanceof DraftResponseError
      ? error.diagnostics
      : undefined;
  const phase =
    diagnostics?.phase && (DRAFT_LOG_PHASES as readonly string[]).includes(diagnostics.phase)
      ? diagnostics.phase
      : 'service';
  const attempts =
    Number.isSafeInteger(diagnostics?.attempts) &&
    (diagnostics?.attempts ?? -1) >= 0 &&
    (diagnostics?.attempts ?? 0) <= MAX_DRAFT_ATTEMPTS
      ? diagnostics!.attempts!
      : 0;
  logEvent('warn', 'WORK_ITEM_DRAFT_FAILED', { category, phase, attempts });
  return category;
}

/** Domain port backing the `issues` vertical slice HTTP endpoints. */
export interface IssueRoutesPort {
  readonly brainstorms?: BrainstormService;
  comment?(requester: Requester, id: string, key: string, input: IssueCommentDto): Promise<void>;
  issues(requester: Requester, connectionId: string, query: IssueQueryDto): MaybePromise<IssuesSnapshotDto>;
  issue(
    requester: Requester,
    connectionId: string,
    key: string,
    query: IssueDetailQueryDto,
  ): MaybePromise<IssueDetailDto>;
  issueCreateOptions?:
    | ((
        requester: Requester,
        connectionId: string,
        query?: IssueCreateOptionsQueryDto,
        signal?: AbortSignal,
      ) => MaybePromise<IssueCreateOptionsDto>)
    | undefined;
  createIssue?:
    | ((
        requester: Requester,
        connectionId: string,
        input: CreateIssueDto,
      ) => MaybePromise<IssueCreatedDto>)
    | undefined;
  updateIssue?:
    | ((
        requester: Requester,
        connectionId: string,
        key: string,
        input: UpdateIssueDto,
      ) => MaybePromise<IssueUpdatedDto>)
    | undefined;
  authorizeClose?:
    | ((requester: Requester, connectionId: string, workItemKey: string) => MaybePromise<void>)
    | undefined;
  closeIssue?:
    | ((
        requester: Requester,
        connectionId: string,
        key: string,
        input: CloseIssueDto,
      ) => MaybePromise<IssueClosedDto>)
    | undefined;
  draftIssue?:
    | ((
        requester: Requester,
        connectionId: string,
        input: DraftIssueDto,
        signal?: AbortSignal,
      ) => MaybePromise<DraftedIssueDto>)
    | undefined;
  draftIssueField?:
    | ((
        requester: Requester,
        connectionId: string,
        input: DraftIssueFieldDto,
        signal?: AbortSignal,
      ) => MaybePromise<DraftedIssueFieldDto>)
    | undefined;
  uploadAttachment?:
    | ((
        requester: Requester,
        connectionId: string,
        input: AttachmentUploadRequest,
      ) => MaybePromise<AttachmentUploadResponse>)
    | undefined;
  recheckAttachment?:
    | ((
        requester: Requester,
        connectionId: string,
        attachmentId: string,
      ) => MaybePromise<AttachmentUploadResponse>)
    | undefined;
  cancelAttachment?:
    | ((requester: Requester, connectionId: string, attachmentId: string) => MaybePromise<void>)
    | undefined;
  abandonAttachmentBatch?:
    | ((requester: Requester, connectionId: string, batchId: string) => MaybePromise<void>)
    | undefined;
  previewAttachment?:
    | ((
        requester: Requester,
        connectionId: string,
        attachmentId: string,
      ) => MaybePromise<{ bytes: Buffer; mimeType: AttachmentMimeType }>)
    | undefined;
}

/** Options configuring HTTP route registration for the `issues` vertical slice. */
export interface IssueRoutesOptions {
  readonly sseRegistry?: SseSessionRegistry;
  /** Issue reads, mutations, drafting, and attachment port (`503 TEMPORARILY_UNAVAILABLE` when `undefined`). */
  readonly issues?: IssueRoutesPort | undefined;
  /** Session read and Origin/CSRF write guards bound to the portal origin. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead' | 'requireWrite'>;
  /** Configured public portal origin enforced on `GET /api/connections/:id/attachments/:key/preview`. */
  readonly publicOrigin?: string | undefined;
}

async function runAbortableDraft<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  guards: Pick<HttpSessionGuards, 'requireWrite'>,
  requirePort: () => IssueRoutesPort,
  execute: (port: IssueRoutesPort, requester: Requester, signal: AbortSignal) => MaybePromise<T>,
): Promise<T> {
  const controller = new AbortController();
  const aborted = () => controller.abort();
  const closed = () => {
    if (!reply.raw.writableEnded) controller.abort();
  };
  request.raw.once('aborted', aborted);
  reply.raw.once('close', closed);
  if (request.raw.aborted || reply.raw.destroyed) controller.abort();
  try {
    const { requester } = await guards.requireWrite(request);
    const port = requirePort();
    controller.signal.throwIfAborted();
    try {
      return await execute(port, requester, controller.signal);
    } catch (error) {
      const category = classifyDraftFailure(error);
      if (
        error instanceof ApiFailure &&
        category === 'unknown' &&
        !(error instanceof DraftExecutionError) &&
        !(error instanceof DraftResponseError)
      ) {
        throw error;
      }
      logDraftFailure(error);
      throw new ApiFailure(DRAFT_PROBLEM_CODES[category]);
    }
  } finally {
    request.raw.off('aborted', aborted);
    reply.raw.off('close', closed);
  }
}

/**
 * Registers all `/api/connections/:id/issues*`, `/api/connections/:id/issue-create-options`, and
 * `/api/connections/:id/attachments*` endpoints on `app`.
 */
export function registerIssueRoutes(app: FastifyInstance, options: IssueRoutesOptions): void {
  ensureCookiePlugin(app);
  const registrar = createRouteRegistrar(app);
  registerBrainstormRoutes(registrar, options);
  const { guards } = options;

  function requireIssues(): IssueRoutesPort {
    if (!options.issues) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return options.issues;
  }

  registrar.route(
    'GET',
    ISSUES_ROUTE_PATH,
    { params: ByIdParams, querystring: IssueQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const port = requireIssues();
      return registrar.sendJson(
        reply,
        200,
        IssuesSnapshotResponse,
        await port.issues(requester, request.params.id, request.query),
      );
    },
  );

  registrar.route(
    'GET',
    ISSUE_CREATE_OPTIONS_ROUTE_PATH,
    { params: ByIdParams, querystring: IssueCreateOptionsQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const port = requireIssues();
      if (!port.issueCreateOptions) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        IssueCreateOptionsResponse,
        await port.issueCreateOptions(requester, request.params.id, request.query),
      );
    },
  );

  registrar.route(
    'GET',
    ISSUE_DETAIL_ROUTE_PATH,
    { params: ByKeyParams, querystring: IssueDetailQuery },
    async (request, reply) => {
      const { requester } = await guards.requireRead(request);
      const port = requireIssues();
      return registrar.sendJson(
        reply,
        200,
        IssueDetailResponse,
        await port.issue(requester, request.params.id, request.params.key, request.query),
      );
    },
  );

  registrar.route(
    'POST',
    ISSUES_ROUTE_PATH,
    { params: ByIdParams, body: CreateIssueRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireIssues();
      if (!port.createIssue) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        201,
        IssueCreatedResponse,
        await port.createIssue(requester, request.params.id, request.body),
      );
    },
  );

  registrar.route(
    'PATCH',
    ISSUE_DETAIL_ROUTE_PATH,
    { params: ByKeyParams, body: UpdateIssueRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireIssues();
      if (!port.updateIssue) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        IssueUpdatedResponse,
        await port.updateIssue(requester, request.params.id, request.params.key, request.body),
      );
    },
  );

  registrar.route('POST', `${ISSUE_DETAIL_ROUTE_PATH}/comments`, {
    params: ByKeyParams, body: IssueCommentRequest,
  }, async (request, reply) => {
    const { requester } = await guards.requireWrite(request);
    const port = requireIssues();
    if (!port.comment) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    await port.comment(requester, request.params.id, request.params.key, request.body);
    return reply.code(204).send();
  });
  registrar.route(
    'POST',
    ISSUE_CLOSE_ROUTE_PATH,
    { params: ByKeyParams, body: CloseIssueRequest },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireIssues();
      const { id: connectionId, key: workItemKey } = request.params;
      if (port.authorizeClose) {
        await port.authorizeClose(requester, connectionId, workItemKey);
      }
      if (!port.closeIssue) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        IssueClosedResponse,
        await port.closeIssue(requester, connectionId, workItemKey, request.body),
      );
    },
  );

  registrar.route(
    'POST',
    ISSUE_DRAFT_ROUTE_PATH,
    { params: ByIdParams, body: DraftIssueRequest },
    async (request, reply) => {
      const result = await runAbortableDraft(
        request,
        reply,
        guards,
        requireIssues,
        (port, requester, signal) => {
          if (!port.draftIssue) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
          return port.draftIssue(requester, request.params.id, request.body, signal);
        },
      );
      return registrar.sendJson(reply, 200, DraftedIssueResponse, result);
    },
  );

  registrar.route(
    'POST',
    ISSUE_DRAFT_FIELD_ROUTE_PATH,
    { params: ByIdParams, body: DraftIssueFieldRequest },
    async (request, reply) => {
      const result = await runAbortableDraft(
        request,
        reply,
        guards,
        requireIssues,
        (port, requester, signal) => {
          if (!port.draftIssueField) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
          return port.draftIssueField(requester, request.params.id, request.body, signal);
        },
      );
      return registrar.sendJson(reply, 200, DraftedIssueFieldResponse, result);
    },
  );

  app.route<{
    Params: { id: string };
    Querystring: Record<string, never>;
    Body: AttachmentUploadRequest;
  }>({
    method: 'POST',
    url: ATTACHMENTS_ROUTE_PATH,
    bodyLimit: ATTACHMENT_UPLOAD_BODY_LIMIT,
    schema: { params: ByIdParams, querystring: EmptySchema, body: AttachmentUploadRequest },
    errorHandler: sendProblem,
    async onRequest(request, reply) {
      reply.header('Cache-Control', NO_STORE_CACHE_CONTROL);
      await guards.requireWrite(request);
      requireIssues();
    },
    async handler(request, reply) {
      reply.header('Cache-Control', NO_STORE_CACHE_CONTROL);
      const { requester } = await guards.requireWrite(request);
      const port = requireIssues();
      if (!port.uploadAttachment) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        201,
        AttachmentUploadResponse,
        await port.uploadAttachment(requester, request.params.id, request.body),
      );
    },
  });

  registrar.route(
    'POST',
    ATTACHMENT_RECHECK_ROUTE_PATH,
    { params: ByKeyParams, body: EmptySchema },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireIssues();
      if (!port.recheckAttachment) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return registrar.sendJson(
        reply,
        200,
        AttachmentUploadResponse,
        await port.recheckAttachment(requester, request.params.id, request.params.key),
      );
    },
  );

  registrar.route(
    'POST',
    ATTACHMENT_CANCEL_ROUTE_PATH,
    { params: ByKeyParams, body: EmptySchema },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireIssues();
      if (!port.cancelAttachment) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      await port.cancelAttachment(requester, request.params.id, request.params.key);
      return reply.code(204).send();
    },
  );

  registrar.route(
    'POST',
    ATTACHMENT_BATCH_ABANDON_ROUTE_PATH,
    { params: ByKeyParams, body: EmptySchema },
    async (request, reply) => {
      const { requester } = await guards.requireWrite(request);
      const port = requireIssues();
      if (!port.abandonAttachmentBatch) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      await port.abandonAttachmentBatch(requester, request.params.id, request.params.key);
      return reply.code(204).send();
    },
  );

  app.route<{ Params: { id: string; key: string }; Querystring: Record<string, never> }>({
    method: 'GET',
    url: ATTACHMENT_PREVIEW_ROUTE_PATH,
    exposeHeadRoute: false,
    schema: { params: ByKeyParams, querystring: EmptySchema },
    onRequest: async (_request, reply) => {
      reply
        .header('Cache-Control', NO_STORE_CACHE_CONTROL)
        .header('X-Content-Type-Options', 'nosniff');
    },
    errorHandler: sendProblem,
    async handler(request, reply) {
      const originHeader = request.headers.origin;
      const fetchSite = request.headers['sec-fetch-site'];
      if (
        (originHeader !== undefined &&
          (!options.publicOrigin || originHeader !== options.publicOrigin)) ||
        (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none')
      ) {
        throw new ApiFailure('ACCESS_DENIED');
      }
      const { requester } = await guards.requireRead(request);
      const port = requireIssues();
      if (!port.previewAttachment) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const result = await port.previewAttachment(
        requester,
        request.params.id,
        request.params.key,
      );
      if (
        !Buffer.isBuffer(result.bytes) ||
        result.bytes.length < 1 ||
        result.bytes.length > ATTACHMENT_MAX_BYTES ||
        !attachmentMimeTypes.includes(result.mimeType)
      ) {
        throw new ApiFailure('INTERNAL_ERROR');
      }
      return reply.type(result.mimeType).send(result.bytes);
    },
  });
}
