import { trace } from '@opentelemetry/api';
import cookiePlugin from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from 'fastify';
import Type, { type TSchema } from 'typebox';
import Value from 'typebox/value';
import { ApiSchemas as s, type ApiDto } from '../../shared/api/schemas.js';
import { ATTACHMENT_MAX_BYTES, attachmentMimeTypes, AttachmentUploadRequest, AttachmentUploadResponse } from '../../shared/attachments.js';
import { classifyDraftFailure, type DraftFailureCategory } from '../../shared/work-item-draft.js';
import { isPortalPath } from './navigation.js';
import { registerJobRoutes } from './job-routes.js';
import type { GatedEffect, PortalModules, PortalOptions, Requester } from './portal-modules.js';
import { ApiFailure, sendProblem } from './problems.js';
import { DraftExecutionError, DraftResponseError } from '../identity/work-item-draft.js';
import {
  levelToNumber,
  numberToLevel,
  type ActivityCategory,
  type ActivityLevelName,
} from '../runs/activity/types.js';
import { logEvent } from '../telemetry/logger.js';

const cookieName = 'factory_session';
const cookieOptionsFor = (secure: boolean) => ({ httpOnly: true, secure, sameSite: 'lax', path: '/' }) as const;
const sessionIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const noStore = (reply: FastifyReply) => reply.header('Cache-Control', 'no-store');

type Request<P, Q, B> = FastifyRequest<{ Params: P; Querystring: Q; Body: B }>;
type Part = keyof typeof s;
type Parsed<K> = K extends Part ? ApiDto<K> : unknown;
type Parts<P, Q, B> = { params?: P; querystring?: Q; body?: B };

function validated<T>(schema: TSchema, output: unknown): T {
  if (!Value.Check(schema, output)) throw new ApiFailure('INTERNAL_ERROR');
  return output as T;
}

function json(reply: FastifyReply, schema: TSchema, output: unknown) {
  return reply.send(validated(schema, output));
}

function accepted(reply: FastifyReply, kind: 'tasks' | 'operations', result: unknown) {
  const body = validated<ApiDto<'taskAccepted'> | ApiDto<'operationAccepted'>>(
    kind === 'tasks' ? s.taskAccepted : s.operationAccepted, result);
  const id = 'taskId' in body ? body.taskId : body.operationId;
  return reply.header('Location', `/api/${kind}/${encodeURIComponent(id)}`).code(202).send(body);
}

// A run command is accepted at the run it changes.
function acceptedRun(reply: FastifyReply, runId: string, body: ApiDto<'runAccepted'> | ApiDto<'operationAccepted'>) {
  return reply.header('Location', `/api/runs/${encodeURIComponent(runId)}`).code(202).send(body);
}

const operation = (result: unknown) => validated<ApiDto<'operationAccepted'>>(s.operationAccepted, result);

const draftProblemCodes: Record<DraftFailureCategory, ApiFailure['code']> = {
  invalid_response: 'DRAFT_INVALID_RESPONSE',
  timeout: 'DRAFT_TIMEOUT',
  network: 'DRAFT_NETWORK',
  auth: 'DRAFT_AUTH',
  rate_limit: 'DRAFT_RATE_LIMIT',
  quota: 'DRAFT_QUOTA',
  cancelled: 'DRAFT_CANCELLED',
  invalid_input: 'DRAFT_INVALID_INPUT',
  unknown: 'DRAFT_UNKNOWN',
};

export function logDraftFailure(error: unknown): DraftFailureCategory {
  const category = classifyDraftFailure(error);
  const diagnostics = error instanceof DraftExecutionError || error instanceof DraftResponseError
    ? error.diagnostics
    : undefined;
  const phase = diagnostics?.phase && ['auth', 'start', 'send', 'validate'].includes(diagnostics.phase)
    ? diagnostics.phase : 'service';
  const attempts = Number.isSafeInteger(diagnostics?.attempts) && (diagnostics?.attempts ?? -1) >= 0 && (diagnostics?.attempts ?? 0) <= 3
    ? diagnostics!.attempts! : 0;
  logEvent('warn', 'WORK_ITEM_DRAFT_FAILED', { category, phase, attempts });
  return category;
}

export function sessionId(request: FastifyRequest): string | undefined {
  const cookie = request.cookies[cookieName];
  return cookie && sessionIdPattern.test(cookie) ? cookie : undefined;
}

export function setSession(reply: FastifyReply, session: string, secure = true) {
  if (!sessionIdPattern.test(session)) throw new ApiFailure('INTERNAL_ERROR');
  reply.setCookie(cookieName, session, cookieOptionsFor(secure));
}

export function registerPortalRoutes(app: FastifyInstance, options?: PortalOptions,
  preSession?: PortalModules['identity']['csrf']): void {
  const secureCookies = !options || options.publicOrigin.startsWith('https:');
  app.register(cookiePlugin);
  function modules(): PortalModules {
    if (!options) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return options.modules;
  }

  // Team runs exist only where the portal serves them.
  function runs(ports: PortalModules): NonNullable<PortalModules['runs']> {
    if (!ports.runs) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return ports.runs;
  }

  async function optionalRequester(request: FastifyRequest): Promise<Requester | null> {
    const session = sessionId(request);
    return session && options ? options.modules.identity.resolveRequester(session) : null;
  }

  async function requester(request: FastifyRequest): Promise<Requester> {
    const principal = await optionalRequester(request);
    if (!principal) throw new ApiFailure('AUTH_REQUIRED');
    return principal;
  }

  async function verifyUnsafe(request: FastifyRequest): Promise<string> {
    const session = sessionId(request);
    const token = request.headers['x-csrf-token'];
    if (!options || request.headers.origin !== options.publicOrigin || !session ||
        typeof token !== 'string' || !token || !await options.modules.identity.verifyCsrf(session, token)) {
      throw new ApiFailure('CSRF_INVALID');
    }
    return session;
  }

  function route<P extends Part, Q extends Part, B extends Part>(
    method: HTTPMethods, url: string, parts: Parts<P, Q, B>,
    handler: (request: Request<Parsed<P>, Parsed<Q>, Parsed<B>>, reply: FastifyReply) => Promise<unknown>,
  ): void {
    app.route<{ Params: Parsed<P>; Querystring: Parsed<Q>; Body: Parsed<B> }>({
      method, url,
      ...(method === 'GET' && { exposeHeadRoute: false }),
      schema: {
        querystring: s[parts.querystring ?? 'empty'],
        ...(parts.params && { params: s[parts.params] }),
        ...(parts.body && { body: s[parts.body] }),
      },
      ...((parts.body === 'empty' || parts.body === 'syncRequest') && {
        preValidation: (request, _reply, done) => {
          if (request.body === undefined) Object.assign(request, { body: {} });
          done();
        },
      }),
      errorHandler: sendProblem,
      async handler(request, reply) {
        noStore(reply);
        return handler(request, reply);
      },
    });
  }

  function read<P extends Part, Q extends Part, O extends Part>(
    path: string, parts: Parts<P, Q, never>, output: O,
    select: (ports: PortalModules, principal: Requester, request: Request<Parsed<P>, Parsed<Q>, unknown>) => ApiDto<O> | Promise<ApiDto<O>>,
  ) {
    route('GET', path, parts, async (request, reply) => {
      const principal = await requester(request);
      return json(reply, s[output], await select(modules(), principal, request));
    });
  }

  route('GET', '/api/auth/csrf', {}, async (request, reply) => {
    const csrf = await (preSession ?? modules().identity.csrf)(sessionId(request));
    if (csrf.sessionId !== undefined) setSession(reply, csrf.sessionId, secureCookies);
    return json(reply, s.csrf, { csrfToken: csrf.csrfToken });
  });
  route('GET', '/api/auth/github/hosts', {}, async (_request, reply) =>
    json(reply, s.hosts, { items: await modules().identity.githubHosts() }));
  route('POST', '/api/auth/:provider/start', { params: 'providerPath', body: 'authorizationIntent' }, async (request, reply) => {
    const identity = modules().identity;
    const { provider } = request.params;
    const intent = request.body;
    if (provider === 'azure-devops' && (intent.intent === 'sign_in' || intent.intent === 'link_copilot' || intent.intent === 'reconnect_copilot')) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    const session = await verifyUnsafe(request);
    const principal = intent.intent === 'sign_in' ? await optionalRequester(request) : await requester(request);
    if ('hostId' in intent && !(await identity.githubHosts()).some(({ id }) => id === intent.hostId)) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    return json(reply, s.authorizationStarted, await identity.beginAuthorization(provider, intent, session, principal));
  });
  route('GET', '/auth/:provider/callback', { params: 'providerPath', querystring: 'callbackQuery' }, async (request, reply) => {
    const session = sessionId(request);
    if (!session) throw new ApiFailure('AUTH_REQUIRED');
    const ports = modules();
    const result = await ports.identity.completeAuthorization(request.params.provider, session, {
      state: request.query.state, code: request.query.code ?? null,
    });
    const target = result.redirectTo;
    if (!isPortalPath(target)) throw new ApiFailure('INTERNAL_ERROR');
    if (result.sessionId !== undefined) setSession(reply, result.sessionId, secureCookies);
    if (result.connectionId && ports.repositories.initializeArtifactBranch) {
      const principal = await ports.identity.resolveRequester(result.sessionId ?? session);
      if (principal) void Promise.resolve(ports.repositories.initializeArtifactBranch(principal, result.connectionId)).catch(() => {});
    }
    return reply.redirect(target, 303);
  });
  const activeActivityStreams = new Set<{ sessionId: string | undefined; close: () => void }>();
  app.addHook('preClose', async () => {
    for (const entry of [...activeActivityStreams]) entry.close();
  });

  route('POST', '/api/auth/logout', { body: 'empty' }, async (request, reply) => {
    const principal = await requester(request);
    const sid = await verifyUnsafe(request);
    await modules().identity.logout(principal, sid);
    for (const entry of [...activeActivityStreams]) {
      if (entry.sessionId === sid) entry.close();
    }
    reply.clearCookie(cookieName, cookieOptionsFor(secureCookies));
    return reply.code(204).send();
  });

  read('/api/me', {}, 'me', (m, p) => m.identity.me(p));
  read('/api/copilot/accounts', {}, 'copilotAccounts', (m, p) => m.identity.copilotAccounts(p));
  route('POST', '/api/copilot/accounts/:id/catalog', { params: 'byId', body: 'empty' }, async (request, reply) => {
    const principal = await requester(request);
    await verifyUnsafe(request);
    const catalog = modules().identity.copilotCatalog;
    if (!catalog) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return json(reply, s.copilotCatalog, await catalog(principal, request.params.id));
  });
  read('/api/connections', {}, 'connections', (m, p) => m.repositories.connections(p));
  read('/api/connections/:id/issues', { params: 'byId', querystring: 'issueQuery' }, 'issues',
    (m, p, r) => m.repositories.issues(p, r.params.id, r.query));
  read('/api/connections/:id/issue-create-options', { params: 'byId', querystring: 'issueCreateOptionsQuery' }, 'issueCreateOptions', (m, p, r) => {
    if (!m.repositories.issueCreateOptions) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return m.repositories.issueCreateOptions(p, r.params.id, r.query);
  });
  read('/api/connections/:id/issues/:key', { params: 'byKey', querystring: 'issueDetailQuery' }, 'issue',
    (m, p, r) => m.repositories.issue(p, r.params.id, r.params.key, r.query));
  read('/api/connections/:id/pull-requests', { params: 'byId', querystring: 'prQuery' }, 'pullRequests',
    (m, p, r) => m.repositories.pullRequests(p, r.params.id, r.query));
  read('/api/operations/:id', { params: 'byId' }, 'operation', (m, p, r) => m.operations.read(p, r.params.id));
  read('/api/connections/:id/tasks', { params: 'byId', querystring: 'taskQuery' }, 'tasks',
    (m, p, r) => m.tasks.tasks(p, r.params.id, r.query));
  read('/api/active-sessions', {}, 'activeSessions', (m, p) => m.tasks.activeSessions(p));
  read('/api/unlinked-sessions', { querystring: 'paging' }, 'unlinkedSessions', (m, p, r) => m.tasks.unlinkedSessions(p, r.query));
  read('/api/tasks/:id', { params: 'byId' }, 'task', (m, p, r) => m.tasks.task(p, r.params.id));
  read('/api/tasks/:id/activity', { params: 'byId', querystring: 'paging' }, 'activity',
    (m, p, r) => m.tasks.activity(p, r.params.id, r.query));
  read('/api/tasks/:id/cloud-status', { params: 'byId' }, 'cloudTaskStatus', (m, p, r) => {
    if (!m.tasks.cloudStatus) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return m.tasks.cloudStatus(p, r.params.id);
  });
  read('/api/connections/:id/task-options', { params: 'byId', querystring: 'optionsQuery' }, 'taskOptions',
    (m, p, r) => m.tasks.options(p, r.params.id, r.query));
  read('/api/statistics', {}, 'statistics', (m, p) => m.tasks.statistics(p));
  read('/api/connections/:id/run-options', { params: 'byId', querystring: 'runOptionsQuery' }, 'runOptions',
    (m, p, r) => runs(m).options(p, r.params.id, r.query));
  read('/api/connections/:id/runs', { params: 'byId', querystring: 'runQuery' }, 'runs',
    (m, p, r) => runs(m).list(p, r.params.id, r.query));
  read('/api/runs', { querystring: 'runsOverviewQuery' }, 'runsOverview', (m, p, r) => {
    const readOverview = runs(m).overview;
    if (!readOverview) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return readOverview(p, r.query);
  });
  read('/api/insights', { querystring: 'insightsQuery' }, 'insights', (m, p, r) => {
    const readInsights = runs(m).insights;
    if (!readInsights) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return readInsights(p, r.query);
  });
  read('/api/insights/runs', { querystring: 'insightsRunsQuery' }, 'insightsRuns', (m, p, r) => {
    const readInsightsRuns = runs(m).insightsRuns;
    if (!readInsightsRuns) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return readInsightsRuns(p, r.query);
  });
  read('/api/runs/:id', { params: 'byId' }, 'runDetail', (m, p, r) => runs(m).detail(p, r.params.id));
  read('/api/runs/:id/activity', { params: 'byId', querystring: 'runActivityQuery' }, 'runActivity', (m, p, r) => {
    const readActivity = runs(m).activity;
    if (!readActivity) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return readActivity(p, r.params.id, r.query);
  });
  route('GET', '/api/runs/:id/activity/stream', { params: 'byId', querystring: 'runActivityQuery' }, async (request, reply) => {
    const principal = await requester(request);
    const streamSessionId = sessionId(request);
    const openActivityStream = runs(modules()).activityStream;
    if (!openActivityStream) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    const rawLastEventId = request.headers['last-event-id'];
    const lastEventHeader = Array.isArray(rawLastEventId) ? rawLastEventId[0] : rawLastEventId;
    const resumedAfterSeq =
      typeof lastEventHeader === 'string' && /^(?:0|[1-9][0-9]{0,14})$/.test(lastEventHeader.trim())
        ? lastEventHeader.trim()
        : undefined;
    const query: ApiDto<'runActivityQuery'> = {
      ...request.query,
      ...(resumedAfterSeq !== undefined ? { afterSeq: resumedAfterSeq } : {}),
    };
    const minLevelNum = levelToNumber((query.minLevel ?? 'info') as ActivityLevelName);
    const categorySet = query.categories !== undefined
      ? new Set(query.categories.split(',') as ActivityCategory[])
      : null;
    const stream = await openActivityStream(principal, request.params.id, query);

    reply.hijack();
    const raw = reply.raw;
    const sseSpan = trace.getTracer('software-factory.sse').startSpan('sse.activity.stream', {
      attributes: {
        'run.id': request.params.id,
        'sse.state': 'connecting',
      },
    });
    let closed = false;
    let lastSentSeq = Number(query.afterSeq ?? 0);
    let replayedCount = 0;
    let unsubscribe = () => {};
    let untrack = () => {};
    let keepalive: ReturnType<typeof setInterval> | undefined;
    const drainWaiters = new Set<() => void>();

    const closeStream = (): void => {
      if (closed) return;
      closed = true;
      activeActivityStreams.delete(streamEntry);
      request.raw.off('close', closeStream);
      raw.off('close', closeStream);
      raw.off('error', closeStream);
      clearInterval(keepalive);
      unsubscribe();
      stream.dispose?.();
      untrack();
      for (const wake of [...drainWaiters]) wake();
      drainWaiters.clear();
      if (!raw.writableEnded) raw.end();
      sseSpan.setAttribute('sse.state', 'closed');
      sseSpan.setAttribute('sse.replayed_count', replayedCount);
      sseSpan.addEvent('sse.closed', { 'run.id': request.params.id, 'sse.replayed_count': replayedCount });
      sseSpan.end();
    };
    const streamEntry = { sessionId: streamSessionId, close: closeStream };

    const writeChunk = async (chunk: string): Promise<boolean> => {
      if (closed || raw.writableEnded || raw.destroyed) return false;
      if (raw.write(chunk)) return true;
      return await new Promise<boolean>((resolveDrain) => {
        const cleanup = (): void => {
          raw.off('drain', onDrain);
          raw.off('close', onStop);
          raw.off('error', onStop);
          request.raw.off('close', onStop);
          drainWaiters.delete(onStop);
        };
        const onDrain = (): void => {
          cleanup();
          resolveDrain(!closed);
        };
        const onStop = (): void => {
          cleanup();
          resolveDrain(false);
        };
        drainWaiters.add(onStop);
        raw.once('drain', onDrain);
        raw.once('close', onStop);
        raw.once('error', onStop);
        request.raw.once('close', onStop);
      });
    };

    const stillAuthorized = async (): Promise<boolean> => {
      if (closed) return false;
      try {
        const current = await requester(request);
        if (current.id !== principal.id) return false;
      } catch {
        return false;
      }
      if (stream.isAuthorized && !stream.isAuthorized()) return false;
      return true;
    };

    if (request.raw.destroyed || raw.destroyed) {
      closeStream();
      return;
    }

    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    raw.flushHeaders();

    let lastCountedSeq = lastSentSeq;

    const writeEvent = async (event: ApiDto<'runActivityEvent'>, countReplay = false): Promise<boolean> => {
      if (closed || event.seq <= lastSentSeq) return !closed;
      if (query.sessionId !== undefined && event.sessionRowId !== query.sessionId) return !closed;
      if (query.pieceId !== undefined && event.pieceId !== query.pieceId) return !closed;
      if (levelToNumber(event.level) > minLevelNum) return !closed;
      if (categorySet !== null && !categorySet.has(event.category)) return !closed;
      lastSentSeq = event.seq;
      if (event.seq > lastCountedSeq) lastCountedSeq = event.seq;
      const wrote = await writeChunk(`id: ${event.seq}\nevent: activity\ndata: ${JSON.stringify(event)}\n\n`);
      if (wrote && countReplay) replayedCount += 1;
      return wrote;
    };

    const writeCountUpdate = async (seq: number, level: ApiDto<'runActivityLevel'>): Promise<boolean> => {
      if (closed || seq <= lastCountedSeq) return !closed;
      lastCountedSeq = seq;
      return await writeChunk(`event: count\ndata: ${JSON.stringify({ seq, level })}\n\n`);
    };

    const writeDone = async (state: string): Promise<void> => {
      if (closed) return;
      await writeChunk(`event: done\ndata: ${JSON.stringify({ runId: request.params.id, state, finalized: true })}\n\n`);
      closeStream();
    };

    activeActivityStreams.add(streamEntry);
    request.raw.on('close', closeStream);
    raw.on('close', closeStream);
    raw.on('error', closeStream);
    untrack = stream.trackStream(closeStream);
    sseSpan.setAttribute('sse.state', 'connected');
    sseSpan.addEvent('sse.connected', { 'run.id': request.params.id });

    // Flush ALL persisted SQLite replay pages (honoring socket backpressure) BEFORE attaching the live subscriber.
    for (const event of stream.initial) {
      if (!(await writeEvent(event, true))) {
        closeStream();
        return;
      }
    }
    if (stream.replayMore) {
      for (const page of stream.replayMore()) {
        if (closed) return;
        for (const event of page) {
          if (!(await writeEvent(event, true))) {
            closeStream();
            return;
          }
        }
      }
    }

    if (closed) return;
    sseSpan.setAttribute('sse.replayed_count', replayedCount);
    sseSpan.addEvent('sse.replayed', { 'sse.replayed_count': replayedCount });

    // Reconcile scoped level counts at the replay boundary so excluded events committed during a disconnect stay accurate.
    if (stream.countsSnapshot) {
      const snapshot = stream.countsSnapshot();
      if (snapshot.seq > lastCountedSeq) {
        lastCountedSeq = snapshot.seq;
      }
      if (!(await writeChunk(`event: counts\ndata: ${JSON.stringify(snapshot)}\n\n`))) {
        closeStream();
        return;
      }
    }

    if (closed) return;

    if (!stream.live) {
      if (stream.finalized && stream.terminalState !== null) {
        await writeDone(stream.terminalState);
      } else {
        closeStream();
      }
      return;
    }

    let deliveryChain = Promise.resolve();
    const enqueueAuthorized = (deliver: () => Promise<void>): void => {
      deliveryChain = deliveryChain.then(async () => {
        if (closed) return;
        if (!(await stillAuthorized())) {
          closeStream();
          return;
        }
        await deliver();
      });
    };

    const nextUnsubscribe = stream.subscribe((msg) => {
      enqueueAuthorized(async () => {
        if (msg.type === 'done') {
          if (msg.finalized) {
            await writeDone(msg.state);
          }
          return;
        }
        const ev = msg.event;
        if (query.sessionId !== undefined && ev.sessionRowId !== query.sessionId) return;
        if (query.pieceId !== undefined && ev.pieceId !== query.pieceId) return;
        const levelName = numberToLevel(ev.level);
        if (ev.level > minLevelNum || (categorySet !== null && !categorySet.has(ev.category))) {
          await writeCountUpdate(ev.seq, levelName);
          return;
        }
        await writeEvent({
          seq: ev.seq,
          eventId: ev.eventId,
          parentEventId: ev.parentEventId,
          pieceId: ev.pieceId,
          sessionRowId: ev.sessionRowId,
          runtimeSource: ev.runtimeSource,
          sdkType: ev.sdkType,
          category: ev.category,
          level: levelName,
          status: ev.status,
          title: ev.title,
          occurredAt: new Date(ev.occurredAt).toISOString(),
          payload: ev.payload,
        });
      });
    });

    if (closed) {
      nextUnsubscribe();
      return;
    }
    unsubscribe = nextUnsubscribe;

    keepalive = setInterval(() => {
      enqueueAuthorized(async () => {
        if (!closed && !raw.writableEnded) {
          await writeChunk(': keepalive\n\n');
        }
      });
    }, 15_000);
    keepalive.unref();
  });
  read('/api/runs/:id/pull', { params: 'byId' }, 'runPull', (m, p, r) => {
    const readPull = runs(m).pull;
    if (!readPull) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return readPull(p, r.params.id);
  });
  read('/api/runs/:id/pull/file', { params: 'byId', querystring: 'runPullFileQuery' }, 'runPullFile', (m, p, r) => {
    const readFile = runs(m).pullFile;
    if (!readFile) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return readFile(p, r.params.id, r.query);
  });
  read('/api/runs/:id/takeover-preview', { params: 'byId' }, 'takeoverPreview', (m, p, r) => {
    const readPreview = runs(m).takeoverPreview;
    if (!readPreview) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return readPreview(p, r.params.id);
  });
  read('/api/copilot/run-defaults', {}, 'runDefaults', (m, p) => runs(m).defaults(p));

  async function command(request: FastifyRequest, effect?: GatedEffect) {
    const principal = await requester(request);
    await verifyUnsafe(request);
    const ports = modules();
    if (effect) await ports.operations.authorizeEffect(principal, effect);
    return { principal, ports };
  }

  app.route<{ Params: ApiDto<'byKey'> }>({
    method: 'GET', url: '/api/connections/:id/attachments/:key/preview', exposeHeadRoute: false,
    schema: { params: s.byKey, querystring: s.empty },
    onRequest: async (_request, reply) => {
      noStore(reply).header('X-Content-Type-Options', 'nosniff');
    },
    errorHandler: sendProblem,
    async handler(request, reply) {
      const origin = request.headers.origin;
      const fetchSite = request.headers['sec-fetch-site'];
      if (origin !== undefined && (!options || origin !== options.publicOrigin) ||
        fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        throw new ApiFailure('ACCESS_DENIED');
      }
      const principal = await requester(request);
      const preview = modules().repositories.previewAttachment;
      if (!preview) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const result = await preview(principal, request.params.id, request.params.key);
      if (!Buffer.isBuffer(result.bytes) || result.bytes.length < 1 || result.bytes.length > ATTACHMENT_MAX_BYTES ||
        !attachmentMimeTypes.includes(result.mimeType)) throw new ApiFailure('INTERNAL_ERROR');
      return reply.type(result.mimeType).send(result.bytes);
    },
  });

  route('PUT', '/api/copilot/accounts/default', { body: 'copilotDefault' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    await ports.identity.setDefaultCopilotAccount(principal, request.body.accountId);
    return reply.code(204).send();
  });
  route('POST', '/api/connections/:id/sync', { params: 'byId', body: 'syncRequest' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    const result = request.body.trigger === 'automatic'
      ? await ports.operations.sync(principal, request.params.id, { provisionArtifactBranch: false })
      : await ports.operations.sync(principal, request.params.id);
    return accepted(reply, 'operations', result);
  });
  route('POST', '/api/access-checks', { body: 'accessCheck' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    return json(reply, s.connections, await ports.repositories.checkAccess(principal, request.body.connectionId ?? null));
  });
  route('POST', '/api/connections/:id/tasks', { params: 'byId', body: 'startTask' }, async (request, reply) => {
    const connectionId = request.params.id;
    const { principal, ports } = await command(request, { kind: 'start', connectionId, input: request.body });
    return accepted(reply, 'tasks', await ports.tasks.start(principal, connectionId, request.body));
  });
  route('POST', '/api/tasks/:id/inputs', { params: 'byId', body: 'taskInput' }, async (request, reply) => {
    const taskId = request.params.id;
    const { principal, ports } = await command(request, { kind: 'input', taskId });
    return accepted(reply, 'operations', await ports.operations.input(principal, taskId, request.body));
  });
  route('POST', '/api/tasks/:id/archive', { params: 'byId', body: 'confirmed' }, async (request, reply) => {
    const taskId = request.params.id;
    const { principal, ports } = await command(request, { kind: 'archive', taskId });
    return accepted(reply, 'operations', await ports.operations.archive(principal, taskId));
  });
  route('POST', '/api/tasks/:id/record-cloud-outcome', { params: 'byId', body: 'recordCloudOutcome' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    if (!ports.tasks.recordCloudOutcome) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return json(reply, s.recordedCloudOutcome, await ports.tasks.recordCloudOutcome(principal, request.params.id, request.body));
  });
  route('POST', '/api/connections/:id/remove', { params: 'byId', body: 'confirmed' }, async (request, reply) => {
    const connectionId = request.params.id;
    const { principal, ports } = await command(request, { kind: 'remove', connectionId });
    return accepted(reply, 'operations', await ports.operations.remove(principal, connectionId));
  });
  const nullableArtifactBranchStatus = Type.Union([s.artifactBranchStatus, Type.Null()]);
  route('GET', '/api/connections/:id/artifacts/branch', { params: 'byId' }, async (request, reply) => {
    const principal = await requester(request);
    const getBranch = modules().repositories.getArtifactBranch;
    if (!getBranch) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    const result = validated<ApiDto<'artifactBranchStatus'> | null>(
      nullableArtifactBranchStatus,
      await getBranch(principal, request.params.id),
    );
    if (result === null) return reply.type('application/json; charset=utf-8').send('null');
    return reply.send(result);
  });
  route('GET', '/api/connections/:id/artifacts/branch/drift', { params: 'byId', querystring: 'artifactBranchDriftQuery' }, async (request, reply) => {
    const principal = await requester(request);
    const getDrift = modules().repositories.getArtifactBranchDrift;
    if (!getDrift) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    const query: { offset?: number; limit?: number } = {};
    if (request.query.offset !== undefined) query.offset = Number(request.query.offset);
    if (request.query.limit !== undefined) query.limit = Number(request.query.limit);
    const result = Object.keys(query).length > 0
      ? await getDrift(principal, request.params.id, query)
      : await getDrift(principal, request.params.id);
    return json(reply, s.artifactBranchDrift, result);
  });
  route('POST', '/api/connections/:id/artifacts/branch/initialize', { params: 'byId', body: 'empty' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    if (!ports.repositories.ensureArtifactBranch) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return json(reply, s.artifactBranchStatus, await ports.repositories.ensureArtifactBranch(principal, request.params.id));
  });
  route('POST', '/api/connections/:id/artifacts/branch/recheck', { params: 'byId', body: 'empty' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    if (!ports.repositories.recheckArtifactBranch) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return json(reply, s.artifactBranchStatus, await ports.repositories.recheckArtifactBranch(principal, request.params.id));
  });
  route('POST', '/api/connections/:id/artifacts/branch/acknowledge-drift', { params: 'byId', body: 'empty' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    if (!ports.repositories.acknowledgeArtifactBranchDrift) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return json(reply, s.artifactBranchStatus, await ports.repositories.acknowledgeArtifactBranchDrift(principal, request.params.id));
  });
  app.route<{ Params: ApiDto<'byId'>; Body: AttachmentUploadRequest }>({
    method: 'POST', url: '/api/connections/:id/attachments',
    bodyLimit: Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4 + 8192,
    schema: { params: s.byId, querystring: s.empty, body: AttachmentUploadRequest },
    errorHandler: sendProblem,
    async onRequest(request, reply) {
      noStore(reply);
      await command(request);
    },
    async handler(request, reply) {
      noStore(reply);
      const { principal, ports } = await command(request);
      if (!ports.repositories.uploadAttachment) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return reply.code(201).send(validated(AttachmentUploadResponse,
        await ports.repositories.uploadAttachment(principal, request.params.id, request.body)));
    },
  });
  route('POST', '/api/connections/:id/attachments/:key/recheck', { params: 'byKey', body: 'empty' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    if (!ports.repositories.recheckAttachment) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return json(reply, AttachmentUploadResponse,
      await ports.repositories.recheckAttachment(principal, request.params.id, request.params.key));
  });
  route('POST', '/api/connections/:id/attachments/:key/cancel', { params: 'byKey', body: 'empty' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    if (!ports.repositories.cancelAttachment) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    await ports.repositories.cancelAttachment(principal, request.params.id, request.params.key);
    return reply.code(204).send();
  });
  route('POST', '/api/connections/:id/attachments/batches/:key/abandon', { params: 'byKey', body: 'empty' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    if (!ports.repositories.abandonAttachmentBatch) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    await ports.repositories.abandonAttachmentBatch(principal, request.params.id, request.params.key);
    return reply.code(204).send();
  });
  route('POST', '/api/connections/:id/issues', { params: 'byId', body: 'createIssue' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    const create = ports.repositories.createIssue;
    if (!create) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return reply.code(201).send(validated(s.issueCreated, await create(principal, request.params.id, request.body)));
  });
  route('PATCH', '/api/connections/:id/issues/:key', { params: 'byKey', body: 'updateIssue' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    const update = ports.repositories.updateIssue;
    if (!update) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return json(reply, s.issueUpdated, await update(principal, request.params.id, request.params.key, request.body));
  });
  route('POST', '/api/connections/:id/issues/draft', { params: 'byId', body: 'draftIssue' }, async (request, reply) => {
    const controller = new AbortController();
    const aborted = () => controller.abort();
    const closed = () => { if (!reply.raw.writableEnded) controller.abort(); };
    request.raw.once('aborted', aborted);
    reply.raw.once('close', closed);
    if (request.raw.aborted || reply.raw.destroyed) controller.abort();
    try {
      const { principal, ports } = await command(request);
      controller.signal.throwIfAborted();
      const draft = ports.repositories.draftIssue;
      if (!draft) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      let result: ApiDto<'draftedIssue'>;
      try {
        result = await draft(principal, request.params.id, request.body, controller.signal);
      } catch (error) {
        const category = classifyDraftFailure(error);
        if (error instanceof ApiFailure && category === 'unknown'
          && !(error instanceof DraftExecutionError) && !(error instanceof DraftResponseError)) throw error;
        logDraftFailure(error);
        throw new ApiFailure(draftProblemCodes[category]);
      }
      return json(reply, s.draftedIssue, result);
    } finally {
      request.raw.off('aborted', aborted);
      reply.raw.off('close', closed);
    }
  });
  route('POST', '/api/connections/:id/issues/draft-field',
    { params: 'byId', body: 'draftIssueField' }, async (request, reply) => {
      const controller = new AbortController();
      const aborted = () => controller.abort();
      const closed = () => { if (!reply.raw.writableEnded) controller.abort(); };
      request.raw.once('aborted', aborted);
      reply.raw.once('close', closed);
      if (request.raw.aborted || reply.raw.destroyed) controller.abort();
      try {
        const { principal, ports } = await command(request);
        controller.signal.throwIfAborted();
        const draft = ports.repositories.draftIssueField;
        if (!draft) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        let result: ApiDto<'draftedIssueField'>;
        try {
          result = await draft(principal, request.params.id, request.body, controller.signal);
        } catch (error) {
          const category = classifyDraftFailure(error);
          if (error instanceof ApiFailure && category === 'unknown'
            && !(error instanceof DraftExecutionError) && !(error instanceof DraftResponseError)) throw error;
          logDraftFailure(error);
          throw new ApiFailure(draftProblemCodes[category]);
        }
        return json(reply, s.draftedIssueField, result);
      } finally {
        request.raw.off('aborted', aborted);
        reply.raw.off('close', closed);
      }
    });
  route('POST', '/api/connections/:id/issues/:key/close', { params: 'byKey', body: 'closeIssue' }, async (request, reply) => {
    const { id: connectionId, key: workItemKey } = request.params;
    const { principal, ports } = await command(request, { kind: 'close', connectionId, workItemKey });
    return json(reply, s.issueClosed, await ports.repositories.closeIssue(principal, connectionId, workItemKey, request.body));
  });
  route('POST', '/api/connections/:id/runs', { params: 'byId', body: 'startRun' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    const result = await runs(ports).start(principal, request.params.id, request.body);
    const receipt = validated<ApiDto<'runAccepted'>>(s.runAccepted, result);
    return acceptedRun(reply, receipt.runId, receipt);
  });
  route('POST', '/api/runs/:id/plan-decisions', { params: 'byId', body: 'planDecision' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    const runId = request.params.id;
    return acceptedRun(reply, runId, operation(await runs(ports).decide(principal, runId, request.body)));
  });
  route('POST', '/api/runs/:id/actions', { params: 'byId', body: 'runAction' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    const runId = request.params.id;
    return acceptedRun(reply, runId, operation(await runs(ports).act(principal, runId, request.body)));
  });
  route('POST', '/api/runs/:id/stop', { params: 'byId', body: 'confirmed' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    const runId = request.params.id;
    return acceptedRun(reply, runId, operation(await runs(ports).stop(principal, runId)));
  });
  route('POST', '/api/runs/:id/refresh', { params: 'byId' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    const refresh = runs(ports).refresh;
    if (!refresh) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return json(reply, s.runDetail, await refresh(principal, request.params.id));
  });
  route('POST', '/api/runs/:id/takeover', { params: 'byId', body: 'takeoverRun' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    const takeover = runs(ports).takeover;
    if (!takeover) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return json(reply, s.runDetail, await takeover(principal, request.params.id, request.body));
  });
  route('POST', '/api/runs/:id/merge', { params: 'byId', body: 'mergeRun' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    const merge = runs(ports).merge;
    if (!merge) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    const result = await merge(principal, request.params.id, request.body);
    return reply.header('Cache-Control', 'no-store').code(result.statusCode).send(validated(s.runDetail, result.detail));
  });
  route('POST', '/api/runs/:id/questions/:questionId/answer', { params: 'byRunQuestion', body: 'answerRunQuestion' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    const answerQuestion = runs(ports).answerQuestion;
    if (!answerQuestion) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return json(reply, s.byocQuestion, await answerQuestion(principal, request.params.id, request.params.questionId, request.body));
  });
  route('PUT', '/api/copilot/run-defaults', { body: 'runDefaults' }, async (request, reply) => {
    const { principal, ports } = await command(request);
    return json(reply, s.runDefaults, await runs(ports).saveDefaults(principal, request.body));
  });

  registerJobRoutes(app, () => modules().jobs, {
    read: requester,
    async write(request) {
      const principal = await requester(request);
      await verifyUnsafe(request);
      return principal;
    },
  });
}
