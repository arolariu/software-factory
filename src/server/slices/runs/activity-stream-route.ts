import { trace } from '@opentelemetry/api';
import type { ActivityCategory, ActivityLevelName } from '../../../shared/slices/runs/constants.js';
import type {
  RunActivityDto,
  RunActivityEventDto,
  RunActivityQueryDto,
} from '../../../shared/slices/runs/schemas.js';
import { ByIdParams } from '../../../shared/core/schemas.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import type { HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { RouteRegistrar } from '../../core/http/route-builder.js';
import { createSseSessionRegistry, type SseSessionRegistry } from '../../core/http/sse-registry.js';
import type { ActivityStreamMessage } from './activity/bus.js';
import { levelToNumber, numberToLevel } from './activity/types.js';
import {
  LAST_EVENT_ID_PATTERN,
  RUN_ACTIVITY_STREAM_ROUTE_PATH,
  SSE_KEEPALIVE_INTERVAL_MS,
  SSE_TRACER_NAME,
} from './constants.js';

/** Handle returned by `activityStream` for replay-then-live Server-Sent Events streaming. */
export interface RunActivityStreamHandle {
  initial: RunActivityEventDto[];
  replayMore?: () => Iterable<RunActivityEventDto[]>;
  countsSnapshot?: () => { seq: number; levelCounts: RunActivityDto['levelCounts'] };
  live: boolean;
  finalized: boolean;
  terminalState: string | null;
  isAuthorized?: () => boolean;
  subscribe(listener: (msg: ActivityStreamMessage) => void): () => void;
  trackStream(close: () => void): () => void;
  dispose?: () => void;
}

/** Options required to register `GET /api/runs/:id/activity/stream`. */
export interface RunActivityStreamRouteOptions {
  /** Resolves the `activityStream` capability port, or throws when unavailable. */
  resolveActivityStream():
    | ((
        requester: Requester,
        runId: string,
        query: RunActivityQueryDto,
      ) => MaybePromise<RunActivityStreamHandle>)
    | undefined;
  /** Session read guard verifying `factory_session` and returning `{ requester, sessionId }`. */
  readonly guards: Pick<HttpSessionGuards, 'requireRead'>;
  /** Shared SSE session registry closing streams immediately on logout or `preClose`. */
  readonly sseRegistry?: SseSessionRegistry | undefined;
  /** Query-string TypeBox schema for `GET /api/runs/:id/activity/stream`. */
  readonly querySchema: typeof import('../../../shared/slices/runs/schemas.js').RunActivityQuery;
}

/**
 * Registers `GET /api/runs/:id/activity/stream` on `registrar`, tracking every open SSE stream in
 * {@link SseSessionRegistry} so session logout (`closeForSession`) and server shutdown (`closeAll`)
 * terminate live and mid-replay streams immediately.
 */
export function registerRunActivityStreamRoute(
  registrar: RouteRegistrar,
  options: RunActivityStreamRouteOptions,
): void {
  const { guards, sseRegistry = createSseSessionRegistry() } = options;

  registrar.route(
    'GET',
    RUN_ACTIVITY_STREAM_ROUTE_PATH,
    { params: ByIdParams, querystring: options.querySchema },
    async (request, reply) => {
      const { requester: principal, sessionId: streamSessionId } = await guards.requireRead(request);
      const openActivityStream = options.resolveActivityStream();
      if (!openActivityStream) throw new ApiFailure('CAPABILITY_UNAVAILABLE');

      const rawLastEventId = request.headers['last-event-id'];
      const lastEventHeader = Array.isArray(rawLastEventId) ? rawLastEventId[0] : rawLastEventId;
      const resumedAfterSeq =
        typeof lastEventHeader === 'string' && LAST_EVENT_ID_PATTERN.test(lastEventHeader.trim())
          ? lastEventHeader.trim()
          : undefined;
      const query: RunActivityQueryDto = {
        ...request.query,
        ...(resumedAfterSeq !== undefined ? { afterSeq: resumedAfterSeq } : {}),
      };
      const minLevelNum = levelToNumber((query.minLevel ?? 'info') as ActivityLevelName);
      const categorySet =
        query.categories !== undefined
          ? new Set(query.categories.split(',') as ActivityCategory[])
          : null;
      const stream = await openActivityStream(principal, request.params.id, query);

      reply.hijack();
      const raw = reply.raw;
      const sseSpan = trace.getTracer(SSE_TRACER_NAME).startSpan('sse.activity.stream', {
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
      let untrackSession = () => {};
      let keepalive: ReturnType<typeof setInterval> | undefined;
      const drainWaiters = new Set<() => void>();

      const closeStream = (): void => {
        if (closed) return;
        closed = true;
        untrackSession();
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
        sseSpan.addEvent('sse.closed', {
          'run.id': request.params.id,
          'sse.replayed_count': replayedCount,
        });
        sseSpan.end();
      };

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
          const { requester: current } = await guards.requireRead(request);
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

      const writeEvent = async (event: RunActivityEventDto, countReplay = false): Promise<boolean> => {
        if (closed || event.seq <= lastSentSeq) return !closed;
        if (query.sessionId !== undefined && event.sessionRowId !== query.sessionId) return !closed;
        if (query.pieceId !== undefined && event.pieceId !== query.pieceId) return !closed;
        if (levelToNumber(event.level) > minLevelNum) return !closed;
        if (categorySet !== null && !categorySet.has(event.category)) return !closed;
        lastSentSeq = event.seq;
        if (event.seq > lastCountedSeq) lastCountedSeq = event.seq;
        const wrote = await writeChunk(
          `id: ${event.seq}\nevent: activity\ndata: ${JSON.stringify(event)}\n\n`,
        );
        if (wrote && countReplay) replayedCount += 1;
        return wrote;
      };

      const writeCountUpdate = async (seq: number, level: ActivityLevelName): Promise<boolean> => {
        if (closed || seq <= lastCountedSeq) return !closed;
        lastCountedSeq = seq;
        return await writeChunk(`event: count\ndata: ${JSON.stringify({ seq, level })}\n\n`);
      };

      const writeDone = async (state: string): Promise<void> => {
        if (closed) return;
        await writeChunk(
          `event: done\ndata: ${JSON.stringify({ runId: request.params.id, state, finalized: true })}\n\n`,
        );
        closeStream();
      };

      untrackSession = sseRegistry.track(streamSessionId, closeStream);
      request.raw.on('close', closeStream);
      raw.on('close', closeStream);
      raw.on('error', closeStream);
      untrack = stream.trackStream(closeStream);
      sseSpan.setAttribute('sse.state', 'connected');
      sseSpan.addEvent('sse.connected', { 'run.id': request.params.id });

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
      }, SSE_KEEPALIVE_INTERVAL_MS);
      keepalive.unref();
    },
  );
}
