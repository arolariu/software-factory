import type SQLite from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PROBLEM_TYPE_URI } from '../../../shared/core/constants.js';
import {
  TelemetrySchemas,
  type BrowserIngestRecord,
  type TelemetryConfigResponse,
  type TelemetryIngestRequest,
  type TelemetryQuery,
  type TelemetryRecentResponse,
  type TelemetryRecord,
} from '../../../shared/core/telemetry-schemas.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import {
  CSRF_HEADER_NAME,
  NO_STORE_CACHE_CONTROL,
  PROBLEM_CONTENT_TYPE,
  SSE_KEEPALIVE_INTERVAL_MS,
} from '../http/constants.js';
import { readSessionId } from '../http/guards.js';
import { ApiFailure, sendProblem } from '../http/problems.js';
import type { SseSessionRegistry } from '../http/sse-registry.js';
import type { BackendTelemetryConfig } from './config.js';
import {
  DEFAULT_BROWSER_FLUSH_INTERVAL_MS,
  MAX_BROWSER_BASE_SERVICE_NAME_LENGTH,
  MAX_DEPLOYMENT_ENV_LENGTH,
  MAX_RESOURCE_ATTR_VALUE_LENGTH,
  MAX_TELEMETRY_QUERY_LIMIT,
  SSE_LAST_EVENT_ID_PATTERN,
  TELEMETRY_INGEST_BODY_LIMIT_BYTES,
  TELEMETRY_INGEST_PATH,
  TELEMETRY_INGEST_RATE_LIMIT_RECORDS,
  TELEMETRY_INGEST_RATE_WINDOW_MS,
} from './constants.js';
import { sanitizeBrowserIngestRecord } from './exporters/browser-ingest.js';
import { runWithTelemetrySuppressed } from './fastify.js';
import { sanitizeDeploymentEnvironment, sanitizeServiceName } from './sanitize.js';
import type { BackendTelemetry } from './sdk.js';
import type { TelemetryRecordInput, TelemetrySinkFilter } from './sink.js';

/** Minimal identity session port required by telemetry HTTP routes. */
interface TelemetryIdentityPort {
  resolveRequester(sessionId: string): MaybePromise<Requester | null>;
  verifyCsrf(sessionId: string, token: string): MaybePromise<boolean>;
}

/** Minimal portal options port required by telemetry HTTP routes. */
export interface TelemetryPortalPort {
  readonly publicOrigin: string;
  readonly slices: {
    readonly identity: TelemetryIdentityPort;
  };
}

/** Minimal unclaimed-setup port required by telemetry HTTP routes. */
export interface TelemetryManagementPort {
  readonly origin: string;
  readonly setup: {
    status(): { readonly state: string };
    validateAnonymous(sessionId: string, csrfToken: string): boolean;
  };
}

/** Options configuring `/api/telemetry/{config,ingest,recent,stream}` route registration. */
interface TelemetryRoutesOptions {
  telemetry: BackendTelemetry;
  db?: SQLite.Database | undefined;
  sseRegistry?: SseSessionRegistry | undefined;
  assertOwner?: ((requester: Requester) => void) | undefined;
  portal?: TelemetryPortalPort | undefined;
  management?: TelemetryManagementPort | undefined;
  clock?: (() => number) | undefined;
  keepaliveMs?: number | undefined;
}

interface RateBucketEntry {
  ts: number;
  count: number;
}

/** Checks the owner in the database. Used when the caller brings no check of its own. */
export function createDatabaseOwnerAssertion(db: SQLite.Database): (requester: Requester) => void {
  const owner = db.prepare<[string]>(`SELECT 1 FROM management_owner o JOIN identities i
    ON i.provider=o.provider AND i.issuer='portal:'||o.host AND i.subject=o.subject
    JOIN delegated_grants g ON g.identity_id=i.id AND g.purpose='portal' AND
      g.registration_binding=o.registration_id AND g.revoked_at IS NULL
    WHERE i.user_id=?`);
  return (requester) => {
    if (!owner.get(requester.id)) throw new ApiFailure('ACCESS_DENIED');
  };
}

/** Prepares the check on first use: the app also starts, and reports that it isn't ready, before the schema exists. */
function checkedInDatabase(db: SQLite.Database): (requester: Requester) => void {
  let assertOwner: ((requester: Requester) => void) | undefined;
  return (requester) => {
    assertOwner ??= createDatabaseOwnerAssertion(db);
    assertOwner(requester);
  };
}

function createRecordRateLimiter(clock: () => number) {
  const entries: RateBucketEntry[] = [];
  let windowCount = 0;

  return function consume(count: number): { allowed: true } | { allowed: false; retryAfter: number } {
    const now = clock();
    while (entries.length > 0 && now - entries[0]!.ts >= TELEMETRY_INGEST_RATE_WINDOW_MS) {
      windowCount -= entries.shift()!.count;
    }
    if (windowCount + count > TELEMETRY_INGEST_RATE_LIMIT_RECORDS) {
      const oldest = entries[0]?.ts ?? now;
      const retryAfter = Math.max(
        1,
        Math.ceil((oldest + TELEMETRY_INGEST_RATE_WINDOW_MS - now) / 1_000),
      );
      return { allowed: false, retryAfter };
    }
    entries.push({ ts: now, count });
    windowCount += count;
    return { allowed: true };
  };
}

function resolveSamplingRatio(config: BackendTelemetryConfig): number {
  switch (config.sampler) {
    case 'always_off':
    case 'parentbased_always_off':
      return 0;
    case 'traceidratio':
    case 'parentbased_traceidratio':
      return config.samplerArgument ?? 1;
    default:
      return 1;
  }
}

function buildConfigResponse(config: BackendTelemetryConfig): TelemetryConfigResponse {
  const safeServiceName = sanitizeServiceName(config.serviceName);
  const serviceName = safeServiceName.endsWith('-web')
    ? safeServiceName.length <= MAX_RESOURCE_ATTR_VALUE_LENGTH
      ? safeServiceName
      : `${safeServiceName.slice(0, MAX_BROWSER_BASE_SERVICE_NAME_LENGTH)}-web`
    : `${safeServiceName.slice(0, MAX_BROWSER_BASE_SERVICE_NAME_LENGTH)}-web`;
  return {
    enabled: !config.disabled,
    serviceName,
    serviceVersion: config.serviceVersion.slice(0, MAX_DEPLOYMENT_ENV_LENGTH),
    deploymentEnvironment: sanitizeDeploymentEnvironment(config.deploymentEnvironment),
    samplingRatio: resolveSamplingRatio(config),
    ingestPath: TELEMETRY_INGEST_PATH,
    flushIntervalMs: DEFAULT_BROWSER_FLUSH_INTERVAL_MS,
  };
}

function isBrowserSignalEnabled(
  config: BackendTelemetryConfig,
  signal: BrowserIngestRecord['signal'],
): boolean {
  if (signal === 'trace') return config.tracesExporter !== 'none';
  if (signal === 'metric') return config.metricsExporter !== 'none';
  return config.logsExporter !== 'none';
}

function toSanitizedBrowserRecord(
  original: BrowserIngestRecord,
  sanitized: TelemetryRecordInput,
): BrowserIngestRecord {
  if (sanitized.signal === 'trace') {
    const src = original as Extract<BrowserIngestRecord, { signal: 'trace' }>;
    const { source: _s, service: _svc, ...rest } = sanitized;
    return {
      ...rest,
      traceId: sanitized.traceId!,
      spanId: sanitized.spanId!,
      startTimeUnixNano: src.startTimeUnixNano,
      endTimeUnixNano: src.endTimeUnixNano,
    };
  }
  if (sanitized.signal === 'metric') {
    const src = original as Extract<BrowserIngestRecord, { signal: 'metric' }>;
    const { source: _s, service: _svc, parentSpanId: _p, ...rest } = sanitized;
    return {
      ...rest,
      ...(src.timeUnixNano ? { timeUnixNano: src.timeUnixNano } : {}),
    };
  }
  const src = original as Extract<BrowserIngestRecord, { signal: 'log' }>;
  const { source: _s, service: _svc, parentSpanId: _p, ...rest } = sanitized;
  return {
    ...rest,
    ...(src.timeUnixNano ? { timeUnixNano: src.timeUnixNano } : {}),
  };
}

function parseQueryFilter(query: TelemetryQuery): TelemetrySinkFilter {
  const afterSeq = query.afterSeq !== undefined ? Number(query.afterSeq) : undefined;
  const limit =
    query.limit !== undefined
      ? Math.min(MAX_TELEMETRY_QUERY_LIMIT, Number(query.limit))
      : undefined;
  return {
    ...(query.signal !== undefined ? { signal: query.signal } : {}),
    ...(query.source !== undefined ? { source: query.source } : {}),
    ...(query.traceId !== undefined ? { traceId: query.traceId } : {}),
    ...(query.level !== undefined ? { level: query.level } : {}),
    ...(query.namePrefix !== undefined ? { namePrefix: query.namePrefix } : {}),
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function telemetryErrorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  if (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    error.statusCode === 413
  ) {
    return reply
      .header('Cache-Control', NO_STORE_CACHE_CONTROL)
      .code(413)
      .type(PROBLEM_CONTENT_TYPE)
      .send({
        type: PROBLEM_TYPE_URI,
        title: 'Payload too large',
        status: 413,
        code: 'INVALID_REQUEST',
        requestId: request.id,
      });
  }
  return sendProblem(error, request, reply);
}

/** Registers `/api/telemetry/{config,ingest,recent,stream}` on `app` and tracks SSE streams in `sseRegistry`. */
export function registerTelemetryRoutes(app: FastifyInstance, options: TelemetryRoutesOptions): void {
  const { telemetry, portal, management, sseRegistry } = options;
  const consumeRate = createRecordRateLimiter(options.clock ?? Date.now);
  const keepaliveMs = options.keepaliveMs ?? SSE_KEEPALIVE_INTERVAL_MS;
  const expectedOrigin = portal?.publicOrigin ?? management?.origin;
  const assertOwner: (requester: Requester) => void =
    options.assertOwner ??
    (options.db ? checkedInDatabase(options.db) : undefined) ??
    (() => {
      throw new ApiFailure('ACCESS_DENIED');
    });

  async function requireOwner(
    request: FastifyRequest,
  ): Promise<{ requester: Requester; sessionId: string }> {
    const sid = readSessionId(request);
    const requester = sid && portal ? await portal.slices.identity.resolveRequester(sid) : null;
    if (!requester || !sid) throw new ApiFailure('AUTH_REQUIRED');
    assertOwner(requester);
    return { requester, sessionId: sid };
  }

  function assertSameOrigin(request: FastifyRequest): void {
    const secFetchSite = request.headers['sec-fetch-site'];
    if (secFetchSite !== undefined && secFetchSite !== 'same-origin') {
      throw new ApiFailure('CSRF_INVALID');
    }
    const origin = request.headers.origin;
    if (expectedOrigin) {
      if (origin !== expectedOrigin) throw new ApiFailure('CSRF_INVALID');
      return;
    }
    const host = request.headers.host;
    if (
      typeof origin !== 'string' ||
      !host ||
      (origin !== `http://${host}` && origin !== `https://${host}`)
    ) {
      throw new ApiFailure('CSRF_INVALID');
    }
  }

  async function authorizeIngest(request: FastifyRequest): Promise<void> {
    assertSameOrigin(request);

    const sid = readSessionId(request);
    const rawCsrf = request.headers[CSRF_HEADER_NAME];
    const csrfToken = typeof rawCsrf === 'string' && rawCsrf.length > 0 ? rawCsrf : undefined;
    const identity = portal?.slices.identity;
    const isUnclaimed = management?.setup.status().state === 'unclaimed';

    const requester = sid && identity ? await identity.resolveRequester(sid) : null;
    if (requester && sid && identity) {
      assertOwner(requester);
      if (!csrfToken || !(await identity.verifyCsrf(sid, csrfToken))) {
        throw new ApiFailure('CSRF_INVALID');
      }
      return;
    }

    if (isUnclaimed && management) {
      if (!sid || !csrfToken || !management.setup.validateAnonymous(sid, csrfToken)) {
        throw new ApiFailure('CSRF_INVALID');
      }
      return;
    }

    throw new ApiFailure('AUTH_REQUIRED');
  }

  app.get(
    '/api/telemetry/config',
    {
      exposeHeadRoute: false,
      schema: { response: { 200: TelemetrySchemas.configResponse } },
      errorHandler: telemetryErrorHandler,
    },
    (_request, reply) => {
      reply.header('Cache-Control', NO_STORE_CACHE_CONTROL);
      return buildConfigResponse(telemetry.config);
    },
  );

  app.post<{ Body: TelemetryIngestRequest }>(
    TELEMETRY_INGEST_PATH,
    {
      bodyLimit: TELEMETRY_INGEST_BODY_LIMIT_BYTES,
      schema: { body: TelemetrySchemas.ingestRequest },
      preValidation: async (request) => {
        await authorizeIngest(request);
      },
      errorHandler: telemetryErrorHandler,
    },
    (request, reply) => {
      reply.header('Cache-Control', NO_STORE_CACHE_CONTROL);
      const records = request.body.records;
      const rate = consumeRate(records.length);
      if (!rate.allowed) {
        throw new ApiFailure('RATE_LIMITED', rate.retryAfter);
      }

      if (!telemetry.config.disabled) {
        const sanitizedForForward: BrowserIngestRecord[] = [];
        for (const record of records) {
          if (!isBrowserSignalEnabled(telemetry.config, record.signal)) continue;
          const sanitized = sanitizeBrowserIngestRecord(record, telemetry.config.serviceName);
          telemetry.sink.write(sanitized);
          sanitizedForForward.push(toSanitizedBrowserRecord(record, sanitized));
        }
        if (sanitizedForForward.length > 0) {
          telemetry.forwardBrowserRecords(sanitizedForForward);
        }
      }

      return reply.code(204).send();
    },
  );

  app.get<{ Querystring: TelemetryQuery }>(
    '/api/telemetry/recent',
    {
      exposeHeadRoute: false,
      schema: {
        querystring: TelemetrySchemas.query,
        response: { 200: TelemetrySchemas.recentResponse },
      },
      errorHandler: telemetryErrorHandler,
    },
    async (request, reply) => {
      reply.header('Cache-Control', NO_STORE_CACHE_CONTROL);
      await requireOwner(request);
      const filter = parseQueryFilter(request.query);
      const records = telemetry.sink.query({
        ...filter,
        limit: filter.limit ?? MAX_TELEMETRY_QUERY_LIMIT,
      });
      return {
        records,
        lastSeq: telemetry.sink.lastSeq(),
        dropped: telemetry.sink.droppedCount(),
      } satisfies TelemetryRecentResponse;
    },
  );

  app.get<{ Querystring: TelemetryQuery }>(
    '/api/telemetry/stream',
    {
      exposeHeadRoute: false,
      schema: { querystring: TelemetrySchemas.query },
      errorHandler: telemetryErrorHandler,
    },
    async (request, reply) => {
      const { requester: principal, sessionId } = await requireOwner(request);
      const baseFilter = parseQueryFilter(request.query);

      const rawLastEventId = request.headers['last-event-id'];
      const resumedAfterSeq =
        typeof rawLastEventId === 'string' && SSE_LAST_EVENT_ID_PATTERN.test(rawLastEventId.trim())
          ? Number(rawLastEventId.trim())
          : undefined;
      const afterSeq = resumedAfterSeq ?? baseFilter.afterSeq;

      const liveFilter: TelemetrySinkFilter = {
        ...(baseFilter.signal !== undefined ? { signal: baseFilter.signal } : {}),
        ...(baseFilter.source !== undefined ? { source: baseFilter.source } : {}),
        ...(baseFilter.traceId !== undefined ? { traceId: baseFilter.traceId } : {}),
        ...(baseFilter.level !== undefined ? { level: baseFilter.level } : {}),
        ...(baseFilter.namePrefix !== undefined ? { namePrefix: baseFilter.namePrefix } : {}),
      };

      reply.hijack();
      const raw = reply.raw;
      if (request.raw.destroyed || raw.destroyed) return;

      let closed = false;
      let unsubscribe: (() => void) | undefined;
      let untrackSink: (() => void) | undefined;
      let untrackSession: (() => void) | undefined;
      let keepalive: ReturnType<typeof setInterval> | undefined;
      const drainWaiters = new Set<() => void>();

      const closeStream = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        unsubscribe?.();
        untrackSink?.();
        untrackSession?.();
        request.raw.off('close', closeStream);
        raw.off('close', closeStream);
        raw.off('error', closeStream);
        for (const wake of [...drainWaiters]) wake();
        drainWaiters.clear();
        if (!raw.writableEnded) raw.end();
      };

      const writeChunk = async (chunk: string): Promise<boolean> => {
        if (closed || raw.writableEnded || raw.destroyed) return false;
        if (raw.write(chunk)) return true;
        return await new Promise<boolean>((resolveDrain) => {
          const finish = (ok: boolean): void => {
            raw.off('drain', onDrain);
            raw.off('close', onStop);
            raw.off('error', onStop);
            request.raw.off('close', onStop);
            drainWaiters.delete(onStop);
            resolveDrain(ok);
          };
          const onDrain = (): void => finish(!closed);
          const onStop = (): void => finish(false);
          drainWaiters.add(onStop);
          raw.once('drain', onDrain);
          raw.once('close', onStop);
          raw.once('error', onStop);
          request.raw.once('close', onStop);
        });
      };

      const stillAuthorized = async (): Promise<boolean> =>
        runWithTelemetrySuppressed(async () => {
          try {
            const current = await requireOwner(request);
            return current.requester.id === principal.id;
          } catch {
            return false;
          }
        });

      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      raw.flushHeaders();

      request.raw.on('close', closeStream);
      raw.on('close', closeStream);
      raw.on('error', closeStream);
      untrackSink = telemetry.sink.trackStream(closeStream);
      untrackSession = sseRegistry?.track(sessionId, closeStream);

      const currentLastSeq = telemetry.sink.lastSeq();
      const effectiveAfterSeq = afterSeq !== undefined && afterSeq > currentLastSeq ? 0 : afterSeq;
      const hasExplicitLimit = baseFilter.limit !== undefined;
      const shouldReplay = hasExplicitLimit || effectiveAfterSeq !== undefined;
      const replayRecords = hasExplicitLimit
        ? telemetry.sink.query({
            ...liveFilter,
            ...(effectiveAfterSeq !== undefined ? { afterSeq: effectiveAfterSeq } : {}),
            limit: baseFilter.limit,
          })
        : null;

      let lastSentSeq = effectiveAfterSeq ?? (hasExplicitLimit ? 0 : currentLastSeq);
      let scannedThroughSeq = effectiveAfterSeq ?? (shouldReplay ? 0 : currentLastSeq);
      let liveStarted = !shouldReplay;
      let draining = false;
      let drainScheduled = false;
      let replayPending = replayRecords !== null;
      let needsDrain = !hasExplicitLimit && effectiveAfterSeq !== undefined;
      let keepalivePending = false;

      const matchesLiveFilter = (record: TelemetryRecord): boolean => {
        if (liveFilter.signal !== undefined && record.signal !== liveFilter.signal) return false;
        if (liveFilter.source !== undefined && record.source !== liveFilter.source) return false;
        if (liveFilter.traceId !== undefined && record.traceId !== liveFilter.traceId) return false;
        if (liveFilter.level !== undefined) {
          if (record.signal !== 'log' || record.level !== liveFilter.level) return false;
        }
        if (liveFilter.namePrefix !== undefined) {
          const label = record.signal === 'log' ? record.event : record.name;
          if (!label.startsWith(liveFilter.namePrefix)) return false;
        }
        return true;
      };

      const fellBehind = (): boolean => {
        if (!liveStarted) return false;
        const oldest = telemetry.sink.oldestSeq();
        return oldest !== undefined && scannedThroughSeq < oldest - 1;
      };

      const writeRecord = async (
        record: TelemetryRecord,
        nextScannedSeq = record.seq,
      ): Promise<boolean> => {
        if (closed || record.seq <= lastSentSeq) return false;
        lastSentSeq = record.seq;
        scannedThroughSeq = Math.max(scannedThroughSeq, nextScannedSeq);
        return await writeChunk(
          `id: ${record.seq}\nevent: telemetry\ndata: ${JSON.stringify(record)}\n\n`,
        );
      };

      const drain = async (): Promise<void> => {
        if (closed || draining) return;
        draining = true;
        try {
          await runWithTelemetrySuppressed(async () => {
            if (replayPending && replayRecords !== null) {
              replayPending = false;
              let lastReplayedSeq = 0;
              for (const record of replayRecords) {
                if (closed) return;
                if (!(await stillAuthorized())) {
                  closeStream();
                  return;
                }
                if (!(await writeRecord(record))) {
                  if (closed) return;
                  break;
                }
                lastReplayedSeq = record.seq;
              }
              if (closed) return;
              if (lastSentSeq < currentLastSeq) {
                lastSentSeq = currentLastSeq;
              }
              scannedThroughSeq = Math.max(scannedThroughSeq, lastReplayedSeq, currentLastSeq);
              if (!needsDrain) {
                scannedThroughSeq = Math.max(scannedThroughSeq, telemetry.sink.lastSeq());
              }
              liveStarted = true;
            }

            while (!closed && (needsDrain || keepalivePending)) {
              if (needsDrain) {
                needsDrain = false;
                if (fellBehind()) {
                  closeStream();
                  return;
                }
                const latestSeq = telemetry.sink.lastSeq();
                const records = telemetry.sink.query({
                  ...liveFilter,
                  afterSeq: scannedThroughSeq,
                });
                for (let i = 0; i < records.length; i += 1) {
                  const record = records[i]!;
                  if (closed) return;
                  if (!(await stillAuthorized())) {
                    closeStream();
                    return;
                  }
                  const nextScannedSeq =
                    i === records.length - 1 ? Math.max(record.seq, latestSeq) : record.seq;
                  const wrote = await writeRecord(record, nextScannedSeq);
                  if (closed) return;
                  if (fellBehind()) {
                    closeStream();
                    return;
                  }
                  if (!wrote) break;
                }
                scannedThroughSeq = Math.max(scannedThroughSeq, latestSeq);
                if (!liveStarted) {
                  if (lastSentSeq < currentLastSeq) {
                    lastSentSeq = currentLastSeq;
                  }
                  scannedThroughSeq = Math.max(scannedThroughSeq, currentLastSeq);
                  if (!needsDrain) {
                    scannedThroughSeq = Math.max(scannedThroughSeq, telemetry.sink.lastSeq());
                  }
                  liveStarted = true;
                }
              }

              if (keepalivePending && !closed) {
                keepalivePending = false;
                if (fellBehind()) {
                  closeStream();
                  return;
                }
                if (!(await stillAuthorized())) {
                  closeStream();
                  return;
                }
                await writeChunk(': keepalive\n\n');
              }
            }
          });
        } catch {
          closeStream();
        } finally {
          draining = false;
          if (!closed && (replayPending || needsDrain || keepalivePending)) {
            scheduleDrain();
          }
        }
      };

      const scheduleDrain = (): void => {
        if (closed) return;
        if (fellBehind()) {
          closeStream();
          return;
        }
        if (draining || drainScheduled) return;
        drainScheduled = true;
        runWithTelemetrySuppressed(() => {
          queueMicrotask(() => {
            drainScheduled = false;
            void drain();
          });
        });
      };

      unsubscribe = telemetry.sink.subscribe({}, (record) => {
        if (closed) return;
        if (matchesLiveFilter(record)) {
          needsDrain = true;
          scheduleDrain();
          return;
        }
        if (liveStarted && !replayPending && !needsDrain && scannedThroughSeq === record.seq - 1) {
          scannedThroughSeq = record.seq;
          return;
        }
        if (fellBehind()) {
          closeStream();
        }
      });

      if (replayPending || needsDrain) {
        scheduleDrain();
      }

      keepalive = setInterval(() => {
        keepalivePending = true;
        scheduleDrain();
      }, keepaliveMs);
      keepalive.unref();
    },
  );
}
