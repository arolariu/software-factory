import type { FastifyInstance } from 'fastify';
import { createSessionGuards } from '../core/http/guards.js';
import type { ManagementCapabilityStores } from '../management/runtime.js';
import type { AgentGenerator } from '../slices/agents/module.js';
import { registerAgentRoutes } from '../slices/agents/routes.js';
import { registerLoadoutRoutes } from '../slices/loadouts/routes.js';
import { registerMcpServerRoutes } from '../slices/mcp-servers/routes.js';
import { registerPluginRoutes } from '../slices/plugins/routes.js';
import type { RunnersModule } from '../slices/runners/module.js';
import { registerRunnersRoutes } from '../slices/runners/routes.js';
import type { AuthorizationService } from '../slices/settings/authorization.js';
import { registerSettingsRoutes } from '../slices/settings/routes.js';
import type { ManagementSettings } from '../slices/settings/settings.js';
import type { SetupStore } from '../slices/settings/setup.js';
import type { SkillGenerator } from '../slices/skills/module.js';
import { registerSkillRoutes } from '../slices/skills/routes.js';
import type { PortalModules, Requester } from './portal-modules.js';

export interface ManagementRoutes {
  origin: string;
  setup: SetupStore;
  authorization?: AuthorizationService | undefined;
  settings?: ManagementSettings | undefined;
  stores?: ManagementCapabilityStores | undefined;
  generateSkill?: SkillGenerator | undefined;
  generateAgent?: AgentGenerator | undefined;
  disconnectRepository?: ((id: string, requester: Requester) => void) | undefined;
  syncConnection?: ((requester: Requester, connectionId: string) => void) | undefined;
  nativeSetup?: true | undefined;
  initializeArtifactBranch?: ((requester: Requester, connectionId: string) => void) | undefined;
  byoc?: RunnersModule | undefined;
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
    const { assertOwner, skills, agents, servers, plugins, loadouts, listTools } = management.stores;
    registerSkillRoutes(app, {
      skills,
      guards,
      assertOwner,
      generate: management.generateSkill,
    });
    registerAgentRoutes(app, {
      agents,
      guards,
      assertOwner,
      generateAgent: management.generateAgent,
    });
    registerMcpServerRoutes(app, {
      servers,
      listTools,
      guards,
    });
    registerPluginRoutes(app, {
      plugins,
      guards,
    });
    registerLoadoutRoutes(app, {
      loadouts,
      guards,
    });
  }
  if (management.byoc) {
    registerRunnersRoutes(app, { runners: management.byoc, guards });
  }
}
