import type { FastifyInstance } from 'fastify';
import { registerAgentRoutes } from '../../slices/agents/routes.js';
import type { IdentityPort } from '../../slices/identity/types.js';
import { registerMcpServerRoutes } from '../../slices/mcp-servers/routes.js';
import { registerPluginRoutes } from '../../slices/plugins/routes.js';
import { registerLocalGitRoutes } from '../../slices/repo-connectors/routes.js';
import { registerDesktopRoutes } from '../../slices/settings/desktop-routes.js';
import { registerSettingsRoutes } from '../../slices/settings/routes.js';
import { registerSkillRoutes } from '../../slices/skills/routes.js';
import { registerUpdatesRoutes } from '../../slices/updates/routes.js';
import type { HttpSessionGuards } from '../http/guards.js';
import type { ManagementRoutes } from './types.js';

export type { ManagementRoutes };

/**
 * Registers managed setup, device-authorization, instance settings, customization store
 * (`skills`, `agents`, `mcp-servers`, `plugins`) HTTP routes on `app`.
 */
export function registerManagementRoutes(
  app: FastifyInstance,
  management: ManagementRoutes,
  guards: HttpSessionGuards,
  identity?: IdentityPort,
): void {
  registerSettingsRoutes(app, {
    origin: management.origin,
    cookieMaxAge: management.cookieMaxAge,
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
    !management.settings ||
    !management.disconnectRepository
  ) {
    return;
  }

  if (management.updates) registerUpdatesRoutes(app, { updates: management.updates, guards });

  if (management.stores) {
    const { assertOwner, skills, agents, servers, plugins, listTools } =
      management.stores;
    if (management.localGit) {
      registerLocalGitRoutes(app, {
        guards, assertOwner, localGit: management.localGit, native: management.nativeSetup === true,
        syncConnection: management.syncConnection,
      });
    }
    if (management.nativeSetup) {
      registerDesktopRoutes(app, {
        guards, assertOwner, workspace: management.runWorkspace ?? (() => null),
        offeredUpdate: () => management.updates?.offered() ?? null,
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
  }
}
