import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type { ToolListing } from '../../../shared/slices/mcp-servers/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { CustomizationAuditSink } from '../../core/security/customization-audit.js';
import {
  createGuardedTransport,
  ListingFailure,
  type HttpTransport,
  type ListingReason,
} from '../../core/security/network-guard.js';
import { listRemoteTools } from './listing.js';
import { createMcpServerStore, type McpServerStore, type McpVaultPort } from './store.js';

export { builtInServer, requiredTools } from './builtins.js';
export {
  headerValuePattern,
  isStorableText,
  parseImport,
  secretNamePattern,
  secretReferences,
  ServerInvalid,
  serverNamePattern,
  serverTarget,
  timeoutBounds,
  toolNamePattern,
  validateServerDefinition,
  type DeclaredTool,
  type ImportedServer,
  type LocalSettings,
  type RemoteSettings,
  type Role,
  type ServerDefinition,
  type Transport,
} from './format.js';
export {
  ListingFailure,
  listRemoteTools,
  supportedProtocolVersions,
  type HttpReply,
  type HttpTransport,
  type ListingReason,
  type ListRemoteToolsOptions,
} from './listing.js';
export {
  createMcpServerStore,
  type GatewayListingResult,
  type GatewayServerVersion,
  type McpServerStore,
  type McpServerStoreDeps,
  type McpVaultPort,
  type ServerSnapshot,
} from './store.js';
export {
  canonicalJson,
  diffTools,
  toToolDefinition,
  type ListedToolInput,
  type ToolDefinition,
} from './tool-definitions.js';

/** Maps a remote MCP {@link ListingReason} onto its safe RFC 9457 {@link ApiFailure} problem (`503` retryable vs `502` provider error). */
export function listingProblem(reason: ListingReason): ApiFailure {
  const code =
    reason === 'TIMEOUT' || reason === 'NETWORK_ERROR' ? 'TEMPORARILY_UNAVAILABLE' : 'PROVIDER_ERROR';
  return new ApiFailure(code, undefined, [{ field: 'listing', code: reason }]);
}

/** Configuration dependencies for {@link createMcpServersModule}. */
export interface McpServersModuleOptions {
  /** Open SQLite database backing `mcp_servers`, `mcp_server_versions`, `mcp_server_secrets`, and `mcp_tool_listings`. */
  readonly db: SQLite.Database;
  /** Encrypted credential vault storing write-only MCP secret values. */
  readonly vault: McpVaultPort;
  /** Owner authorization check invoked before reads and writes. */
  readonly assertOwner: (requester: Requester) => void;
  /** Optional release tag used to seed the built-in `software-factory` MCP server on construction. */
  readonly release?: string | undefined;
  /** Optional SSRF-guarded HTTP transport override for remote tool listings. */
  readonly transport?: HttpTransport | undefined;
  /** Optional clock override (ms). */
  readonly clock?: (() => number) | undefined;
  /** Optional UUID generator override. */
  readonly newId?: (() => string) | undefined;
  /** Optional audit sink recording metadata-only rows into `management_audit`. */
  readonly audit?: CustomizationAuditSink | undefined;
}

/** Public cross-slice domain module surface produced by {@link createMcpServersModule}. */
export interface McpServersModule {
  /** Versioned MCP server, secret, and tool-listing persistence store. */
  readonly servers: McpServerStore;
  /** Discovers remote MCP tools over the SSRF-guarded transport and records the listing unless the target moved. */
  listTools(requester: Requester, serverId: string): Promise<ToolListing>;
}

/** Constructs the `mcp-servers` domain module, owning `McpServerStore`, guarded `listTools`, and `listingProblem` mapping. */
export function createMcpServersModule(options: McpServersModuleOptions): McpServersModule {
  const transport = options.transport ?? createGuardedTransport();
  const servers = createMcpServerStore(options.db, options.vault, {
    assertOwner: options.assertOwner,
    clock: options.clock,
    newId: options.newId,
    audit: options.audit,
  });
  if (options.release !== undefined) {
    servers.seedBuiltIn(options.release);
  }
  return {
    servers,
    async listTools(requester, serverId) {
      const endpoint = servers.listingEndpoint(requester, serverId);
      const tools = await listRemoteTools(endpoint, transport, { serverId }).catch((error: unknown) => {
        throw error instanceof ListingFailure ? listingProblem(error.reason) : error;
      });
      return servers.recordListing(requester, serverId, tools, 'listed', endpoint.version);
    },
  };
}
