import type { FastifyInstance, FastifyReply } from 'fastify';
import { DESKTOP_ACTION_HEADER, desktopMessage } from '../../../shared/core/desktop.js';
import type { Requester } from '../../../shared/core/types.js';
import { DesktopRevealRequest, DesktopUpdateStart, UpdateDesktopSettings } from '../../../shared/slices/settings/schemas.js';
import { NO_STORE_CACHE_CONTROL } from '../../core/http/constants.js';
import type { HttpSessionGuards } from '../../core/http/guards.js';
import { ApiFailure, type ProblemCode } from '../../core/http/problems.js';
import { createRouteRegistrar } from '../../core/http/route-builder.js';

interface DesktopRoutesOptions {
  readonly guards: HttpSessionGuards;
  assertOwner(requester: Requester): void;
  /** Where a run's agents work on this computer, or why there's no folder to show. Null: the requester has no such run. */
  workspace(requester: Requester, runId: string): { path: string } | { reasonCode: ProblemCode } | null;
  /** The version that the factory offers to install, or null when it offers none. */
  offeredUpdate(): string | null;
}

/**
 * Registers what the page can ask the desktop app to do. The server only decides: it answers with an action, marked by a
 * header, and the app performs that and gives the page the result. A hosted factory has no app, so it has none of these.
 */
export function registerDesktopRoutes(app: FastifyInstance, { guards, assertOwner, workspace, offeredUpdate }: DesktopRoutesOptions): void {
  const { route } = createRouteRegistrar(app, guards);
  const approve = (reply: FastifyReply, action: object) =>
    reply.header('Cache-Control', NO_STORE_CACHE_CONTROL).header(DESKTOP_ACTION_HEADER, '1').send(action);

  route('GET', '/api/desktop/settings', { access: 'owner' }, (_request, reply, { requester }) => {
    assertOwner(requester);
    return approve(reply, desktopMessage('action', 'settings.read', {}));
  });
  route('PUT', '/api/desktop/settings', { access: 'owner', body: UpdateDesktopSettings }, (request, reply, { requester }) => {
    assertOwner(requester);
    return approve(reply, desktopMessage('action', 'settings.write', request.body));
  });
  route('POST', '/api/desktop/reveal', { access: 'owner', body: DesktopRevealRequest }, ({ body }, reply, { requester }) => {
    assertOwner(requester);
    if (body.target !== 'workspace') return approve(reply, desktopMessage('action', 'reveal', body));
    // The page names a run, never a folder.
    const found = workspace(requester, body.runId);
    if (!found) throw new ApiFailure('NOT_FOUND');
    if ('reasonCode' in found) throw new ApiFailure(found.reasonCode);
    return approve(reply, desktopMessage('action', 'reveal', { target: 'workspace', path: found.path }));
  });
  route('GET', '/api/desktop/update', { access: 'owner' }, (_request, reply, { requester }) => {
    assertOwner(requester);
    return approve(reply, desktopMessage('action', 'update.read', {}));
  });
  route('POST', '/api/desktop/update', { access: 'owner', body: DesktopUpdateStart }, ({ body }, reply, { requester }) => {
    assertOwner(requester);
    // The page names a version, but only the one that the factory itself offers gets installed.
    if (body.version !== offeredUpdate()) throw new ApiFailure('ACTION_UNAVAILABLE');
    return approve(reply, desktopMessage('action', 'update.start', { version: body.version }));
  });
}