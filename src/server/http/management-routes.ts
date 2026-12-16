import type { FastifyInstance } from 'fastify';
import type { ByocModule } from '../byoc/module.js';
import type { AgentGenerator } from '../capabilities/agent-generation.js';
import type { CapabilityStores } from '../capabilities/module.js';
import type { SkillGenerator } from '../capabilities/skill-generation.js';
import { createSessionGuards } from '../core/http/guards.js';
import type { AuthorizationService } from '../slices/settings/authorization.js';
import { registerSettingsRoutes } from '../slices/settings/routes.js';
import type { ManagementSettings } from '../slices/settings/settings.js';
import type { SetupStore } from '../slices/settings/setup.js';
import { registerByocRoutes } from './byoc-routes.js';
import { registerCapabilityRoutes } from './capability-routes.js';
import type { PortalModules, Requester } from './portal-modules.js';

export interface ManagementRoutes {
  origin: string;
  setup: SetupStore;
  authorization?: AuthorizationService | undefined;
  settings?: ManagementSettings | undefined;
  stores?: CapabilityStores | undefined;
  generateSkill?: SkillGenerator | undefined;
  generateAgent?: AgentGenerator | undefined;
  disconnectRepository?: ((id: string, requester: Requester) => void) | undefined;
  syncConnection?: ((requester: Requester, connectionId: string) => void) | undefined;
  nativeSetup?: true | undefined;
  initializeArtifactBranch?: ((requester: Requester, connectionId: string) => void) | undefined;
  byoc?: ByocModule | undefined;
}

export function registerManagementRoutes(
  app: FastifyInstance,
  management: ManagementRoutes,
  identity?: PortalModules['identity'],
): void {
  const guards = identity
    ? createSessionGuards({
        origin: management.origin,
        resolveRequester: (sid) => identity.resolveRequester(sid),
        verifyCsrf: (sid, token) => identity.verifyCsrf(sid, token),
      })
    : undefined;

  registerSettingsRoutes(app, {
    origin: management.origin,
    setup: management.setup,
    authorization: management.authorization,
    settings: management.settings,
    identity,
    guards,
    disconnectRepository: management.disconnectRepository,
    syncConnection: management.syncConnection,
    nativeSetup: management.nativeSetup,
    initializeArtifactBranch: management.initializeArtifactBranch,
  });

  if (
    !management.authorization ||
    !identity ||
    !guards ||
    !management.settings ||
    !management.disconnectRepository
  ) {
    return;
  }

  if (management.stores) {
    registerCapabilityRoutes(
      app,
      management.stores,
      {
        read: async (request) => (await guards.requireRead(request)).requester,
        write: async (request) => (await guards.requireWrite(request)).requester,
      },
      management.generateSkill,
      management.generateAgent,
    );
  }
  if (management.byoc) {
    registerByocRoutes(app, { origin: management.origin, byoc: management.byoc, identity });
  }
}
