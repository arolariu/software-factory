import { existsSync } from 'node:fs';
import { recordSafeFailure } from '../telemetry/errors.js';
import { createHmac } from 'node:crypto';
import { join, resolve } from 'node:path';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../shared/core/types.js';
import type { ToolListing } from '../../shared/slices/mcp-servers/schemas.js';
import {
  createRunnersModule,
  parseAdvertiseAddresses,
  type GatewaySpawnFn,
  type RunnersModule,
} from '../slices/runners/module.js';
import { createAgentsModule, createAgentGenerator, type AgentStore } from '../slices/agents/module.js';
import { openCredentialVault } from '../slices/identity/credentials.js';
import { createLoadoutsModule, type LoadoutStore, type RunLoadoutStore } from '../slices/loadouts/module.js';
import { createMcpGateway, type McpGateway } from '../slices/mcp-gateway/module.js';
import { createMcpServersModule, type McpServerStore } from '../slices/mcp-servers/module.js';
import { createPluginsModule, type PluginStore } from '../slices/plugins/module.js';
import { createSkillsModule, createSkillGenerator, type SkillStore } from '../slices/skills/module.js';
import { createRegistry } from '../slices/identity/github-hosts.js';
import { createConfiguredPortal } from '../identity/portal.js';
import { createRunnerCopilotGrantStore } from '../slices/identity/runner-grants.js';
import { ApiFailure } from '../http/problems.js';
import { createGitHubDeviceFlow } from '../slices/identity/device-flow.js';
import { rescheduleVisualEvidenceHeldRuns } from '../persistence/run-store.js';
import {
  assertInstanceOwner,
  assertManagementData,
  createAuthorizationService,
  createManagementSettings,
  loadOrInitializeVaultKey,
  managementOrigin,
  ManagementVaultError,
  OwnerAppError,
} from '../slices/settings/module.js';
import type { CatalogInspection } from '../slices/identity/copilot-catalog.js';
import type { TrialTarget } from '../tasks/github-cloud-admission.js';
import {
  defaultRepositoryAutoSyncPolicy, type RepositoryAutoSyncPolicy,
} from '../slices/repositories/sync.js';

export { assertManagementData, managementOrigin, ManagementVaultError, OwnerAppError };

/** Composed customization slice stores and guarded tool-listing handler exposed by {@link openManagementRuntime}. */
export interface ManagementCapabilityStores {
  readonly assertOwner: (requester: Requester) => void;
  readonly skills: SkillStore;
  readonly agents: AgentStore;
  readonly servers: McpServerStore;
  readonly plugins: PluginStore;
  readonly loadouts: LoadoutStore;
  readonly runLoadouts: RunLoadoutStore;
  readonly listTools: (requester: Requester, serverId: string) => Promise<ToolListing>;
}

export interface ManagementOptions {
  publicOrigin: string;
  githubClientId?: string;
  // The release the built-in skills and MCP server are seeded from.
  release?: string;
  repositoryAutoSync?: RepositoryAutoSyncPolicy;
  // The runtime clears the returned buffer after opening the vault.
  loadVaultKey?: (vaultExists: boolean) => Buffer;
  inspectCopilot?: CatalogInspection;
  artifactDir?: string;
  container?: boolean;
  gatewayBin?: string;
  gatewayPort?: number | null;
  gatewayAdvertiseAddr?: string;
  gatewaySpawn?: GatewaySpawnFn;
}

export function openManagementRuntime(db: SQLite.Database, dataDir: string, options: ManagementOptions, fetcher = fetch,
  trialTarget?: TrialTarget) {
  const origin = managementOrigin(options.publicOrigin);
  const advertiseDirectAddresses = parseAdvertiseAddresses(options.gatewayAdvertiseAddr);
  const setup = assertManagementData(db);
  const vaultPath = join(dataDir, 'credentials.sqlite');
  const { githubClientId, inspectCopilot } = options;
  const copilotEnabled = inspectCopilot !== undefined;
  const registry = createRegistry(githubClientId ? [{
    hostname: 'github.com', label: 'GitHub', deviceClientId: githubClientId, copilotEnabled,
  }] : []);
  const owner = setup.owner();
  if (owner && !registry.bound(owner.host, 'portal', owner.registrationId)) {
    throw new OwnerAppError('Configured GitHub App does not match the Factory owner. Restore the current Client ID or rebind the owner.');
  }
  const vaultExists = existsSync(vaultPath);
  const key = (() => {
    try { return options.loadVaultKey ? options.loadVaultKey(vaultExists)
      : loadOrInitializeVaultKey(join(dataDir, 'management-vault.key'), vaultExists); }
    catch (error) {
      if (!options.loadVaultKey) throw error;
      throw new ManagementVaultError('Could not load the native credential vault key.');
    }
  })();
  try {
    const vault = (() => {
      try { return openCredentialVault(vaultPath, key); }
      catch (error) {
        if (!options.loadVaultKey) throw error;
        throw new ManagementVaultError('Could not open the native credential vault.');
      }
    })();
    const cursorKey = createHmac('sha256', key).update('software-factory/repository-cursors/v1').digest();
    const lifecycle = new AbortController();
    const fetchWhileOpen: typeof fetch = (input, options) => fetcher(input, {
      ...options, signal: AbortSignal.any([lifecycle.signal, ...(options?.signal ? [options.signal] : [])]),
    });
    const settings = githubClientId
      ? createManagementSettings(db, githubClientId, copilotEnabled, {
          onVisualEvidenceDisabled: (at) => rescheduleVisualEvidenceHeldRuns(db, at),
        })
      : undefined;
    const stores: ManagementCapabilityStores | undefined = githubClientId
      ? (() => {
          const release = options.release ?? 'development';
          const assertOwner = (requester: Requester) => assertInstanceOwner(db, requester);
          const { skills } = createSkillsModule({ db, assertOwner, release });
          const { agents } = createAgentsModule({
            db,
            assertOwner,
            release,
            agentsGitDir: join(dataDir, 'agents-git'),
          });
          const { servers, listTools } = createMcpServersModule({
            db,
            vault,
            assertOwner,
            release,
          });
          const { plugins } = createPluginsModule({ db, vault, servers, assertOwner });
          const { loadouts, runLoadouts } = createLoadoutsModule({
            db,
            skills,
            plugins,
            servers,
          });
          return { assertOwner, skills, agents, servers, plugins, loadouts, runLoadouts, listTools };
        })()
      : undefined;
    let byocRef: RunnersModule | undefined;
    let mcpGatewayRef: McpGateway | undefined;
    // Team runs follow the owner's setting; the cloud trial never serves them.
    const teamRuns = settings && !trialTarget
      ? {
        settings: settings.teamRuns,
        workspacesRoot: join(dataDir, 'workspaces'),
        ...(stores && {
          byoc: {
            byoc: () => byocRef,
            mcpGateway: () => mcpGatewayRef,
            loadouts: stores.loadouts,
            runLoadouts: stores.runLoadouts,
          },
        }),
      }
      : undefined;
    const configured = githubClientId ? createConfiguredPortal(db, { origin, registry }, vault, cursorKey, fetchWhileOpen, inspectCopilot,
      trialTarget && { approvedTarget: trialTarget }, teamRuns,
      options.repositoryAutoSync ?? defaultRepositoryAutoSyncPolicy) : undefined;
    const device = createGitHubDeviceFlow(fetchWhileOpen);
    const authorization = configured && settings ? createAuthorizationService({
      db, vault, setup, registry, identity: configured.identity, transport: configured.transport, device,
      repositoryAllowed: settings.repositoryAllowed, copilotEnabled,
    }) : undefined;
    const byocBridge = configured?.byocBridge;
    const mcpGateway: McpGateway | undefined = configured && stores && settings && !trialTarget
      ? createMcpGateway({
        runLoadouts: stores.runLoadouts,
        servers: stores.servers,
        isRunActive: (runId) => byocBridge?.isRunActive(runId) ?? false,
        auditSink: { record: (entry) => byocRef?.toolAuditSink.record(entry) },
        onToolChanged: (runId, serverName, diff) => byocBridge?.onToolChanged(runId, serverName, diff),
        onToolActivity: (entry) => byocBridge?.onToolActivity(entry),
      })
      : undefined;
    mcpGatewayRef = mcpGateway;
    const byoc: RunnersModule | undefined = configured && settings && githubClientId && !trialTarget ? (() => {
      const portalRegistration = registry.registration('github.com', 'portal');
      const resolveIdentity = db.prepare<[string, string, string, string, string], { id: string }>(
        `SELECT id FROM identities
         WHERE user_id = ? AND provider = 'github' AND issuer IN (?, ?) AND subject = ?
         ORDER BY CASE WHEN issuer = ? THEN 0 ELSE 1 END
         LIMIT 1`,
      );
      const runnerGrants = createRunnerCopilotGrantStore(db, vault);
      return createRunnersModule({
        db,
        vault,
        runnerGrants,
        setup,
        artifactDir: options.artifactDir ?? dataDir,
        ...(!options.container && options.artifactDir ? { repoRoot: resolve(options.artifactDir, '..') } : {}),
        ...(options.gatewayBin !== undefined ? { envBin: options.gatewayBin } : {}),
        ...(options.container !== undefined ? { container: options.container } : {}),
        ...(options.gatewayPort !== undefined ? { pinnedPort: options.gatewayPort } : {}),
        ...(advertiseDirectAddresses.length > 0 ? { advertiseDirectAddresses } : {}),
        githubClientId,
        registrationBinding: portalRegistration.binding,
        device,
        verifyIdentity: (tokens) => configured.transport.verifyIdentity(portalRegistration, tokens, null),
        resolveIdentityId: (userId, host, subject) =>
          resolveIdentity.get(userId, host, `portal:${host}`, subject, host)?.id ?? null,
        branches: configured.artifactBranches,
        artifacts: configured.artifactGitHub,
        ...(stores ? { runLoadouts: stores.runLoadouts } : {}),
        ...(mcpGateway ? { mcpGateway } : {}),
        ...(byocBridge ? {
          verifyRepositoryAccess: byocBridge.verifyRepositoryAccess,
          reservePushBranch: byocBridge.reservePushBranch,
          runPorts: byocBridge.runPorts,
        } : {}),
        ...(options.gatewaySpawn !== undefined ? { spawn: options.gatewaySpawn } : {}),
        fetcher: fetchWhileOpen,
      });
    })() : undefined;
    byocRef = byoc;
    const generateSkill = configured ? createSkillGenerator({
      async token(requester) {
        const account = configured.identity.copilotLaunchAccount(requester);
        if (!account) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        return configured.identity.readCopilotToken(account.id, requester);
      },
    }) : undefined;
    const generateAgent = configured ? createAgentGenerator({
      async token(requester) {
        const account = configured.identity.copilotLaunchAccount(requester);
        if (!account) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        return configured.identity.readCopilotToken(account.id, requester);
      },
    }) : undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let pending: Promise<void> | undefined;
    const stop = () => { clearInterval(timer); lifecycle.abort(); byoc?.stop(); configured?.stop(); };
    const syncConnection = configured
      ? (requester: { id: string }, connectionId: string) => {
          void Promise.resolve().then(() => configured.syncConnectionReadOnly(requester, connectionId)).catch(() => {});
        }
      : undefined;
    return {
      origin, setup, authorization, portal: configured?.portal, settings, stores, generateSkill, generateAgent, byoc,
      disconnectRepository: configured?.identity.disconnectRepository,
      syncConnection,
      initializeArtifactBranch: configured?.initializeArtifactBranch,
      start() {
        configured?.start();
        byoc?.start();
        if (authorization) timer = setInterval(() => {
          if (pending) return;
          pending = authorization.pollNext().catch(() => { recordSafeFailure('AUTHORIZATION_WORKER_FAILED'); })
            .finally(() => { pending = undefined; });
        }, 1_000).unref();
      },
      stop,
      async close() {
        stop();
        await pending;
        await byoc?.close();
        mcpGateway?.closeAll();
        if (configured) await configured.close();
        else { cursorKey.fill(0); vault.close(); }
      },
    };
  } finally { key.fill(0); }
}
