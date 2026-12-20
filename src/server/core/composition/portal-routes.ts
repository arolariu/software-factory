import type { FastifyInstance } from 'fastify';
import { registerArtifactRoutes } from '../../slices/artifacts/routes.js';
import { registerIdentityRoutes } from '../../slices/identity/routes.js';
import type { IdentityPort } from '../../slices/identity/types.js';
import { registerInsightsRoutes } from '../../slices/insights/routes.js';
import { logDraftFailure, registerIssueRoutes } from '../../slices/issues/routes.js';
import { registerJobRoutes } from '../../slices/jobs/routes.js';
import { registerPullRequestRoutes } from '../../slices/pull-requests/routes.js';
import { registerRepositoryRoutes } from '../../slices/repositories/routes.js';
import { registerRunRoutes } from '../../slices/runs/routes.js';
import { registerTaskRoutes } from '../../slices/tasks/routes.js';
import { createSessionGuards } from '../http/guards.js';
import { ApiFailure } from '../http/problems.js';
import { createSseSessionRegistry, type SseSessionRegistry } from '../http/sse-registry.js';
import { UNCONFIGURED_PORTAL_ORIGIN } from './constants.js';
import type { PortalOptions, PortalSlicePorts } from './types.js';

export { logDraftFailure };

/**
 * Registers all portal slice HTTP routes (`identity`, `artifacts`, `repositories`, `pull-requests`,
 * `issues`, `tasks`, `runs`, `insights`, `jobs`) directly onto `app` with shared session/CSRF guards
 * and `preClose` SSE stream draining.
 */
export function registerPortalRoutes(
  app: FastifyInstance,
  options?: PortalOptions,
  preSession?: IdentityPort['csrf'],
  sseRegistry: SseSessionRegistry = createSseSessionRegistry(),
): void {
  app.addHook('preClose', async () => {
    sseRegistry.closeAll();
  });

  const guards = createSessionGuards({
    origin: options?.publicOrigin ?? UNCONFIGURED_PORTAL_ORIGIN,
    resolveRequester: options
      ? (sid) => options.slices.identity.resolveRequester(sid)
      : () => null,
    verifyCsrf: options
      ? (sid, token) => options.slices.identity.verifyCsrf(sid, token)
      : () => false,
  });

  function requireSlices(): PortalSlicePorts {
    if (!options) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
    return options.slices;
  }

  registerIdentityRoutes(app, {
    identity: options?.slices.identity,
    guards,
    sseRegistry,
    preSession,
    onRepositoryConnected: options?.slices.onRepositoryConnected,
  });
  registerArtifactRoutes(app, {
    artifacts: options ? (options.slices.artifacts ?? {}) : undefined,
    guards,
  });
  registerRepositoryRoutes(app, {
    repositories: options?.slices.repositories,
    readRunOperation: options?.slices.readRunOperation,
    guards,
  });
  registerPullRequestRoutes(app, {
    pullRequests: options?.slices.pullRequests,
    guards,
  });
  registerIssueRoutes(app, {
    issues: options?.slices.issues,
    guards, sseRegistry,
    publicOrigin: options?.publicOrigin,
  });
  registerTaskRoutes(app, {
    tasks: options?.slices.tasks,
    guards,
  });
  registerRunRoutes(app, {
    runs: () => requireSlices().runs,
    guards,
    sseRegistry,
  });
  registerInsightsRoutes(app, {
    insights: () => requireSlices().insights,
    guards,
  });
  registerJobRoutes(app, {
    jobs: () => requireSlices().jobs,
    guards,
  });
}
