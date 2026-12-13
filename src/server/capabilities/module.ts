import type SQLite from 'better-sqlite3';
import type { ToolListing } from '../../shared/api/capability-schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { CredentialVault } from '../identity/credentials.js';
import { assertInstanceOwner } from '../management/owner.js';
import { builtInSkills } from './builtins.js';
import { createLoadoutStore, type LoadoutStore } from './loadouts.js';
import { listRemoteTools, ListingFailure, type HttpTransport, type ListingReason } from './mcp-listing.js';
import { createMcpServerStore, type McpServerStore } from './mcp-store.js';
import { createGuardedTransport } from './network-guard.js';
import { createPluginStore, type PluginStore } from './plugin-store.js';
import { createSkillStore, type SkillStore } from './skill-store.js';

export interface CapabilityStores {
  assertOwner(requester: Requester): void;
  skills: SkillStore;
  servers: McpServerStore;
  plugins: PluginStore;
  loadouts: LoadoutStore;
  // Lists a remote server's tools now and records the listing, unless the server moved to another target meanwhile.
  listTools(requester: Requester, serverId: string): Promise<ToolListing>;
}

// Only a listing that timed out or couldn't connect may succeed when retried. Every other reason, the network guard's refusals
// included, is a provider error. The reason is all a problem says about the failure.
function listingProblem(reason: ListingReason): ApiFailure {
  const code = reason === 'TIMEOUT' || reason === 'NETWORK_ERROR' ? 'TEMPORARILY_UNAVAILABLE' : 'PROVIDER_ERROR';
  return new ApiFailure(code, undefined, [{ field: 'listing', code: reason }]);
}

// Creates the stores on one database and clock, and seeds the release's built-in skills and server.
export function createCapabilityStores(options: {
  db: SQLite.Database;
  vault: CredentialVault;
  release: string;
  clock?: () => number;
  transport?: HttpTransport;
}): CapabilityStores {
  const { db, vault, release, clock = Date.now, transport = createGuardedTransport() } = options;
  const skills = createSkillStore(db, { clock });
  const servers = createMcpServerStore(db, vault, { clock });
  const plugins = createPluginStore(db, vault, servers, { clock });
  const loadouts = createLoadoutStore(db, skills, servers, { clock });
  skills.seedBuiltIns(builtInSkills, release);
  servers.seedBuiltIn(release);
  return {
    assertOwner: (requester) => assertInstanceOwner(db, requester),
    skills,
    servers,
    plugins,
    loadouts,
    async listTools(requester, serverId) {
      const endpoint = servers.listingEndpoint(requester, serverId);
      // Only a listing failure is the server's or the network's doing. Any other error is a fault in the factory: it propagates
      // unchanged and reports as an internal error.
      const tools = await listRemoteTools(endpoint, transport).catch((error: unknown) => {
        throw error instanceof ListingFailure ? listingProblem(error.reason) : error;
      });
      return servers.recordListing(requester, serverId, tools, 'listed', endpoint.version);
    },
  };
}
