import Type from 'typebox';
import { ByIdParams, ByKeyParams, cursorSchema, id, strictObject } from '../../../../shared/core/schemas.js';
import {
  BrainstormAccepted, BrainstormCommand, BrainstormDetail, BrainstormHistory, BrainstormLibrary, BrainstormList,
  BrainstormNotice, BrainstormOptions, BrainstormRecovery, BrainstormWorkspace, StartBrainstorm,
  type BrainstormNoticeDto,
} from '../../../../shared/slices/issues/brainstorm.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { RouteRegistrar } from '../../../core/http/route-builder.js';
import { createSseSessionRegistry } from '../../../core/http/sse-registry.js';
import { ISSUES_ROUTE_PATH } from '../constants.js';
import type { IssueRoutesOptions } from '../routes.js';

const collection = `${ISSUES_ROUTE_PATH}/brainstorms`;
const room = `${collection}/:key`;
const cursorQuery = strictObject({ afterSeq: Type.Optional(Type.String({ pattern: '^[0-9]{1,15}$' })) });
const location = (connection: string, key: string) =>
  `/api/connections/${encodeURIComponent(connection)}/issues/brainstorms/${encodeURIComponent(key)}`;

export function registerBrainstormRoutes(registrar: RouteRegistrar, options: IssueRoutesOptions): void {
  const { guards, sseRegistry = createSseSessionRegistry() } = options;
  function boards() {
    if (!options.issues?.brainstorms) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return options.issues.brainstorms;
  }
  registrar.route('GET', '/api/brainstorms', {
    querystring: strictObject({ repo: Type.Optional(id), state: Type.Optional(BrainstormNotice.properties.state), cursor: Type.Optional(cursorSchema) }),
  }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, BrainstormLibrary, boards().library(requester, request.query));
  });
  registrar.route('GET', '/api/brainstorms/:id', { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, BrainstormWorkspace, boards().workspace(requester, request.params.id));
  });
  registrar.route('GET', `${room}/rounds`, {
    params: ByKeyParams, querystring: strictObject({ before: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,14}$' })) }),
  }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    const { id, key } = request.params;
    return registrar.sendJson(reply, 200, BrainstormHistory,
      boards().history(requester, id, key, request.query.before ? Number(request.query.before) : undefined));
  });
  registrar.route('POST', `${room}/recovery`, { params: ByKeyParams }, async (request, reply) => {
    const { requester } = await guards.requireWrite(request);
    const { id, key } = request.params;
    return registrar.sendJson(reply, 200, BrainstormRecovery, await boards().preview(requester, id, key));
  });
  registrar.route('POST', `${collection}/options`, { params: ByIdParams }, async (request, reply) => {
    const { requester } = await guards.requireWrite(request);
    return registrar.sendJson(reply, 200, BrainstormOptions, await boards().options(requester, request.params.id));
  });
  registrar.route('GET', collection, {
    params: ByIdParams, querystring: strictObject({ cursor: Type.Optional(id) }),
  }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    return registrar.sendJson(reply, 200, BrainstormList,
      boards().list(requester, request.params.id, request.query.cursor));
  });
  registrar.route('POST', collection, { params: ByIdParams, body: StartBrainstorm }, async (request, reply) => {
    const { requester } = await guards.requireWrite(request);
    const receipt = await boards().start(requester, request.params.id, request.body);
    return registrar.sendAccepted(reply, location(request.params.id, receipt.id), BrainstormAccepted, receipt);
  });
  registrar.route('GET', room, { params: ByKeyParams, querystring: cursorQuery }, async (request, reply) => {
    const { requester } = await guards.requireRead(request);
    const { id, key } = request.params;
    return registrar.sendJson(reply, 200, BrainstormDetail,
      boards().read(requester, id, key, Number(request.query.afterSeq ?? 0)));
  });
  registrar.route('POST', `${room}/commands`, { params: ByKeyParams, body: BrainstormCommand }, async (request, reply) => {
    const { requester } = await guards.requireWrite(request);
    const { id, key } = request.params;
    const receipt = await boards().command(requester, id, key, request.body);
    return registrar.sendAccepted(reply, location(id, key), BrainstormAccepted, receipt);
  });
  registrar.route('GET', `${room}/stream`, { params: ByKeyParams, querystring: cursorQuery }, async (request, reply) => {
    const { requester, sessionId } = await guards.requireRead(request);
    const { id, key } = request.params;
    const service = boards();
    const initial = service.read(requester, id, key);
    const header = request.headers['last-event-id'];
    let cursor = Number(typeof header === 'string' && /^[0-9]{1,15}$/.test(header) ? header : request.query.afterSeq ?? 0);
    const response = reply.raw;
    let closed = false;
    let waiting = false;
    let timer: ReturnType<typeof setInterval>;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      response.off('drain', onDrain);
      unsubscribe();
      untrack();
      if (!response.writableEnded && !response.destroyed) response.end();
    };
    function write(chunk: string) {
      if (!response.write(chunk)) {
        waiting = true;
        response.once('drain', onDrain);
      }
    }
    const send = ({ id, sequence, state }: BrainstormNoticeDto) => {
      if (closed || waiting || sequence <= cursor) return;
      cursor = sequence;
      write(`id: ${sequence}\ndata: ${JSON.stringify({ id, sequence, state })}\n\n`);
    };
    function catchUp(keepalive: boolean) {
      void guards.requireRead(request).then(({ requester: current }) => {
        if (closed) return;
        send(service.read(current, id, key, cursor));
        if (keepalive && !waiting) write(': keepalive\n\n');
      }).catch(close);
    }
    // Notices are cursors, not posts. One authorized read after drain covers the entire burst.
    function onDrain() {
      waiting = false;
      catchUp(false);
    }
    const unsubscribe = service.subscribe(requester, id, key, send, close);
    const untrack = sseRegistry.track(sessionId, close);
    reply.hijack();
    response.on('close', close);
    response.on('error', close);
    response.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff',
    });
    response.flushHeaders();
    timer = setInterval(() => catchUp(true), 15_000).unref();
    send(initial);
  });
}
