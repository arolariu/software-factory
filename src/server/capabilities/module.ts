import type SQLite from 'better-sqlite3';
import type { ToolListing } from '../../shared/api/capability-schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { CredentialVault } from '../slices/identity/credentials.js';
import {
  builtInAgents,
  createAgentGitMirror,
  createAgentStore,
  type AgentGitMirror,
  type AgentStore,
} from '../slices/agents/module.js';
import { createPluginStore, type PluginStore } from '../slices/plugins/module.js';
import { assertInstanceOwner } from '../slices/settings/module.js';
import {
  builtInSkills,
  createSkillStore,
  type SkillStore,
} from '../slices/skills/module.js';
import { createLoadoutStore, type LoadoutStore } from './loadouts.js';
import { listRemoteTools, ListingFailure, type HttpTransport, type ListingReason } from './mcp-listing.js';
import { createMcpServerStore, type McpServerStore } from './mcp-store.js';
import { createGuardedTransport } from './network-guard.js';
import { createRunLoadoutStore, type RunLoadoutStore } from './run-loadouts.js';

export interface CapabilityStores {
  assertOwner(requester: Requester): void;
  skills: SkillStore;
  agents: AgentStore;
  servers: McpServerStore;
  plugins: PluginStore;
  loadouts: LoadoutStore;
  runLoadouts: RunLoadoutStore;
  // Lists a remote server's tools now and records the listing, unless the server moved to another target meanwhile.
  listTools(requester: Requester, serverId: string): Promise<ToolListing>;
}

// Only a listing that timed out or couldn't connect may succeed when retried. Every other reason, the network guard's refusals
// included, is a provider error. The reason is all a problem says about the failure.
function listingProblem(reason: ListingReason): ApiFailure {
  const code = reason === 'TIMEOUT' || reason === 'NETWORK_ERROR' ? 'TEMPORARILY_UNAVAILABLE' : 'PROVIDER_ERROR';
  return new ApiFailure(code, undefined, [{ field: 'listing', code: reason }]);
}

// Creates the stores on one database and clock, and seeds the release's built-in skills, agents, and server.
export function createCapabilityStores(options: {
  db: SQLite.Database;
  vault: CredentialVault;
  release: string;
  clock?: () => number;
  transport?: HttpTransport;
  agentsGitDir?: string;
  agentsGit?: AgentGitMirror;
}): CapabilityStores {
  const { db, vault, release, clock = Date.now, transport = createGuardedTransport(), agentsGitDir, agentsGit } = options;
  const assertOwner = (requester: Requester) => assertInstanceOwner(db, requester);
  const skills = createSkillStore(db, { assertOwner, clock });
  const git = agentsGit ?? (agentsGitDir ? createAgentGitMirror(agentsGitDir) : undefined);
  const agents = createAgentStore(db, { assertOwner, clock, ...(git ? { git } : {}) });
  const servers = createMcpServerStore(db, vault, { clock });
  const plugins = createPluginStore(db, vault, servers, { assertOwner, clock });
  const loadouts = createLoadoutStore(db, skills, servers, plugins, { clock });
  const runLoadouts = createRunLoadoutStore(db, { skills, plugins, servers, loadouts, now: clock });
  skills.seedBuiltIns(builtInSkills, release);
  agents.seedBuiltIns(builtInAgents, release);
  servers.seedBuiltIn(release);
  return {
    assertOwner,
    skills,
    agents,
    servers,
    plugins,
    loadouts,
    runLoadouts,
    async listTools(requester, serverId) {
      const endpoint = servers.listingEndpoint(requester, serverId);
      // Only a listing failure is the server's or the network's doing. Any other error is a fault in the factory: it propagates
      // unchanged and reports as an internal error.
      const tools = await listRemoteTools(endpoint, transport, { serverId }).catch((error: unknown) => {
        throw error instanceof ListingFailure ? listingProblem(error.reason) : error;
      });
      return servers.recordListing(requester, serverId, tools, 'listed', endpoint.version);
    },
  };
}
