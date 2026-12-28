import type { FastifyInstance } from 'fastify';
import { registerArtifactRoutes } from '../../slices/artifacts/routes.js';
import { registerInformationRoutes } from '../../slices/repository-information/routes.js';
import { registerGitHubCacheRoutes } from '../../slices/repo-connectors/routes.js';
import { registerIdentityRoutes } from '../../slices/identity/routes.js';
import type { IdentityPort } from '../../slices/identity/types.js';
import { registerInsightsRoutes } from '../../slices/insights/routes.js';
import { registerIssueRoutes } from '../../slices/issues/routes.js';
import { registerJobRoutes } from '../../slices/jobs/routes.js';
import { registerPullRequestRoutes } from '../../slices/pull-requests/routes.js';
import { registerRepositoryRoutes } from '../../slices/repositories/routes.js';
import { registerRunRoutes } from '../../slices/runs/routes.js';
import { createSessionGuards, type HttpSessionGuards } from '../http/guards.js';
import { ApiFailure } from '../http/problems.js';
import { createSseSessionRegistry, type SseSessionRegistry } from '../http/sse-registry.js';
import { UNCONFIGURED_PORTAL_ORIGIN } from './constants.js';
import type { PortalOptions, PortalSlicePorts } from './types.js';

/** The portal's guards. They refuse everyone until sign-in is configured. */
export function createPortalGuards(options?: PortalOptions): HttpSessionGuards {
  return createSessionGuards({
    origin: options?.publicOrigin ?? UNCONFIGURED_PORTAL_ORIGIN,
    cookieMaxAge: options?.cookieMaxAge,
    resolveRequester: (sid) => options?.slices.identity.resolveRequester(sid) ?? null,
    verifyCsrf: (sid, token) => options?.slices.identity.verifyCsrf(sid, token) ?? false,
  });
}

/**
 * Registers all portal slice HTTP routes (`identity`, `artifacts`, `repositories`, `pull-requests`,
 * `issues`, `runs`, `insights`, `jobs`) directly onto `app` with shared session/CSRF guards
 * and `preClose` SSE stream draining.
 */
export function registerPortalRoutes(
  app: FastifyInstance,
  options?: PortalOptions,
  preSession?: IdentityPort['csrf'],
  sseRegistry: SseSessionRegistry = createSseSessionRegistry(),
  guards: HttpSessionGuards = createPortalGuards(options),
): void {
  app.addHook('preClose', async () => {
    sseRegistry.closeAll();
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
  registerInformationRoutes(app, guards, options?.slices.repositoryInformation);
  if (options?.slices.githubCache) registerGitHubCacheRoutes(app, guards, options.slices.githubCache);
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
