import type { FastifyInstance } from 'fastify';
import { registerAgentRoutes } from '../../slices/agents/routes.js';
import type { IdentityPort } from '../../slices/identity/types.js';
import { registerLoadoutRoutes } from '../../slices/loadouts/routes.js';
import { registerMcpServerRoutes } from '../../slices/mcp-servers/routes.js';
import { registerPluginRoutes } from '../../slices/plugins/routes.js';
import { registerRunnersRoutes } from '../../slices/runners/routes.js';
import { registerLocalGitRoutes } from '../../slices/repo-connectors/routes.js';
import { registerSettingsRoutes } from '../../slices/settings/routes.js';
import { registerSkillRoutes } from '../../slices/skills/routes.js';
import { createSessionGuards } from '../http/guards.js';
import type { ManagementRoutes } from './types.js';

export type { ManagementRoutes };

/**
 * Registers managed setup, device-authorization, instance settings, customization store
 * (`skills`, `agents`, `mcp-servers`, `plugins`, `loadouts`), and `runners` HTTP routes on `app`.
 */
export function registerManagementRoutes(
  app: FastifyInstance,
  management: ManagementRoutes,
  identity?: IdentityPort,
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
    const { assertOwner, skills, agents, servers, plugins, loadouts, listTools } =
      management.stores;
    if (management.localGit) {
      registerLocalGitRoutes(app, {
        guards, assertOwner, localGit: management.localGit, native: management.nativeSetup === true,
        syncConnection: management.syncConnection,
      });
    }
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
