import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { createAgentGenerator, createAgentsModule } from '../../slices/agents/module.js';
import {
  createGitHubDeviceFlow,
  createRegistry,
  createRunnerCopilotGrantStore,
  openCredentialVault,
} from '../../slices/identity/module.js';
import { createLoadoutsModule } from '../../slices/loadouts/module.js';
import { createMcpGateway, type McpGateway } from '../../slices/mcp-gateway/module.js';
import { createMcpServersModule } from '../../slices/mcp-servers/module.js';
import { createPluginsModule } from '../../slices/plugins/module.js';
import { defaultRepositoryAutoSyncPolicy } from '../../slices/repositories/module.js';
import { createGitHubAuthorizationProfileSource, createLocalSelections } from '../../slices/repo-connectors/module.js';
import {
  createRunnersModule,
  parseAdvertiseAddresses,
  type RunnersModule,
} from '../../slices/runners/module.js';
import { rescheduleVisualEvidenceHeldRuns } from '../../slices/runs/module.js';
import {
  assertInstanceOwner,
  assertManagementData,
  createAuthorizationService,
  createCustomizationAuditSink,
  createManagementSettings,
  loadOrInitializeVaultKey,
  managementOrigin,
  ManagementVaultError,
  OwnerAppError,
} from '../../slices/settings/module.js';
import { createSkillGenerator, createSkillsModule } from '../../slices/skills/module.js';
import type { TrialTarget } from '../../slices/tasks/module.js';
import { ApiFailure } from '../http/problems.js';
import { recordSafeFailure } from '../telemetry/errors.js';
import {
  AGENTS_GIT_DIRNAME,
  AUTHORIZATION_WORKER_INTERVAL_MS,
  CREDENTIAL_VAULT_FILENAME,
  DEFAULT_MANAGEMENT_RELEASE,
  MANAGEMENT_VAULT_KEY_FILENAME,
  NATIVE_VAULT_KEY_ERROR_MESSAGE,
  NATIVE_VAULT_OPEN_ERROR_MESSAGE,
  OWNER_APP_MISMATCH_MESSAGE,
  REPOSITORY_CURSORS_HMAC_DOMAIN,
  WORKSPACES_DIRNAME,
} from './constants.js';
import { createConfiguredPortal } from './portal.js';
import type { ManagementCapabilityStores, ManagementOptions } from './types.js';

export {
  assertManagementData,
  managementOrigin,
  ManagementVaultError,
  OwnerAppError,
  type ManagementCapabilityStores,
  type ManagementOptions,
};

/**
 * Opens the managed Factory runtime: validates the canonical public origin and owner GitHub App,
 * opens the credential vault, composes customization stores (`skills`, `agents`, `mcp-servers`,
 * `plugins`, `loadouts`), `mcp-gateway`, `runners`, `settings`, and `createConfiguredPortal`, and
 * supervises the device-authorization poller and graceful shutdown.
 */
export function openManagementRuntime(
  db: SQLite.Database,
  dataDir: string,
  options: ManagementOptions,
  fetcher: typeof fetch = fetch,
  trialTarget?: TrialTarget,
) {
  const origin = managementOrigin(options.publicOrigin);
  const advertiseDirectAddresses = parseAdvertiseAddresses(options.gatewayAdvertiseAddr);
  const setup = assertManagementData(db);
  const vaultPath = join(dataDir, CREDENTIAL_VAULT_FILENAME);
  const { githubClientId, inspectCopilot } = options;
  const copilotEnabled = inspectCopilot !== undefined;
  const registry = createRegistry(
    githubClientId
      ? [
          {
            hostname: 'github.com',
            label: 'GitHub',
            deviceClientId: githubClientId,
            copilotEnabled,
          },
        ]
      : [],
    undefined,
    createGitHubAuthorizationProfileSource(db),
  );
  const owner = setup.owner();
  if (owner && !registry.bound(owner.host, 'portal', owner.registrationId)) {
    throw new OwnerAppError(OWNER_APP_MISMATCH_MESSAGE);
  }
  const vaultExists = existsSync(vaultPath);
  const key = (() => {
    try {
      return options.loadVaultKey
        ? options.loadVaultKey(vaultExists)
        : loadOrInitializeVaultKey(join(dataDir, MANAGEMENT_VAULT_KEY_FILENAME), vaultExists);
    } catch (error) {
      if (!options.loadVaultKey) throw error;
      throw new ManagementVaultError(NATIVE_VAULT_KEY_ERROR_MESSAGE);
    }
  })();
  try {
    const vault = (() => {
      try {
        return openCredentialVault(vaultPath, key);
      } catch (error) {
        if (!options.loadVaultKey) throw error;
        throw new ManagementVaultError(NATIVE_VAULT_OPEN_ERROR_MESSAGE);
      }
    })();
    const cursorKey = createHmac('sha256', key).update(REPOSITORY_CURSORS_HMAC_DOMAIN).digest();
    const lifecycle = new AbortController();
    const fetchWhileOpen: typeof fetch = (input, reqInit) =>
      fetcher(input, {
        ...reqInit,
        signal: AbortSignal.any([
          lifecycle.signal,
          ...(reqInit?.signal ? [reqInit.signal] : []),
        ]),
      });
    const settings = githubClientId
      ? createManagementSettings(db, githubClientId, copilotEnabled, {
          onVisualEvidenceDisabled: (at) => rescheduleVisualEvidenceHeldRuns(db, at),
        })
      : undefined;
    const stores: ManagementCapabilityStores | undefined = githubClientId
      ? (() => {
          const release = options.release ?? DEFAULT_MANAGEMENT_RELEASE;
          const assertOwner = (requester: Requester) => assertInstanceOwner(db, requester);
          const audit = createCustomizationAuditSink(db);
          const { skills } = createSkillsModule({ db, assertOwner, release, audit });
          const { agents } = createAgentsModule({
            db,
            assertOwner,
            release,
            agentsGitDir: join(dataDir, AGENTS_GIT_DIRNAME),
            audit,
          });
          const { servers, listTools } = createMcpServersModule({
            db,
            vault,
            assertOwner,
            release,
            audit,
          });
          const { plugins } = createPluginsModule({ db, vault, servers, assertOwner, audit });
          const { loadouts, runLoadouts } = createLoadoutsModule({
            db,
            skills,
            plugins,
            servers,
            audit,
          });
          return { assertOwner, skills, agents, servers, plugins, loadouts, runLoadouts, listTools };
        })()
      : undefined;
    let byocRef: RunnersModule | undefined;
    let mcpGatewayRef: McpGateway | undefined;
    const teamRuns =
      settings && !trialTarget
        ? {
            settings: settings.teamRuns,
            workspacesRoot: join(dataDir, WORKSPACES_DIRNAME),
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
    const configured = githubClientId
      ? createConfiguredPortal(
          db,
          { origin, registry, localSelections: createLocalSelections(db, dataDir) },
          vault,
          cursorKey,
          fetchWhileOpen,
          inspectCopilot,
          trialTarget && { approvedTarget: trialTarget },
          teamRuns,
          options.repositoryAutoSync ?? defaultRepositoryAutoSyncPolicy,
          undefined, undefined, options.brainstormWorkerFactory,
        )
      : undefined;
    const device = createGitHubDeviceFlow(fetchWhileOpen);
    const authorization =
      configured && settings
        ? createAuthorizationService({
            db,
            vault,
            setup,
            registry,
            identity: configured.identity,
            transport: configured.transport,
            device,
            repositoryAllowed: settings.repositoryAllowed,
            copilotEnabled,
          })
        : undefined;
    const byocBridge = configured?.byocBridge;
    const mcpGateway: McpGateway | undefined =
      configured && stores && settings && !trialTarget
        ? createMcpGateway({
            runLoadouts: stores.runLoadouts,
            servers: stores.servers,
            isRunActive: (runId) => byocBridge?.isRunActive(runId) ?? false,
            auditSink: { record: (entry) => byocRef?.toolAuditSink.record(entry) },
            onToolChanged: (runId, serverName, diff) =>
              byocBridge?.onToolChanged(runId, serverName, diff),
            onToolActivity: (entry) => byocBridge?.onToolActivity(entry),
          })
        : undefined;
    mcpGatewayRef = mcpGateway;
    const byoc: RunnersModule | undefined =
      configured && settings && githubClientId && !trialTarget
        ? (() => {
            const portalRegistration = registry.registration('github.com', 'portal');
            const resolveIdentity = db.prepare<
              [string, string, string, string, string],
              { id: string }
            >(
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
              ...(!options.container && options.artifactDir
                ? { repoRoot: resolve(options.artifactDir, '..') }
                : {}),
              ...(options.gatewayBin !== undefined ? { envBin: options.gatewayBin } : {}),
              ...(options.container !== undefined ? { container: options.container } : {}),
              ...(options.gatewayPort !== undefined ? { pinnedPort: options.gatewayPort } : {}),
              ...(advertiseDirectAddresses.length > 0 ? { advertiseDirectAddresses } : {}),
              githubClientId,
              registrationBinding: portalRegistration.binding,
              device,
              verifyIdentity: (tokens) =>
                configured.transport.verifyIdentity(portalRegistration, tokens, null),
              resolveIdentityId: (userId, host, subject) =>
                resolveIdentity.get(userId, host, `portal:${host}`, subject, host)?.id ?? null,
              branches: configured.artifactBranches,
              artifacts: configured.artifactGitHub,
              ...(stores ? { runLoadouts: stores.runLoadouts } : {}),
              ...(mcpGateway ? { mcpGateway } : {}),
              ...(byocBridge
                ? {
                    verifyRepositoryAccess: byocBridge.verifyRepositoryAccess,
                    reservePushBranch: byocBridge.reservePushBranch,
                    runPorts: byocBridge.runPorts,
                  }
                : {}),
              ...(options.gatewaySpawn !== undefined ? { spawn: options.gatewaySpawn } : {}),
              fetcher: fetchWhileOpen,
            });
          })()
        : undefined;
    byocRef = byoc;
    const generateSkill = configured
      ? createSkillGenerator({
          async token(requester) {
            const account = configured.identity.copilotLaunchAccount(requester);
            if (!account) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
            return configured.identity.readCopilotToken(account.id, requester);
          },
        })
      : undefined;
    const generateAgent = configured
      ? createAgentGenerator({
          async token(requester) {
            const account = configured.identity.copilotLaunchAccount(requester);
            if (!account) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
            return configured.identity.readCopilotToken(account.id, requester);
          },
        })
      : undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let pending: Promise<void> | undefined;
    const stop = () => {
      clearInterval(timer);
      lifecycle.abort();
      byoc?.stop();
      configured?.stop();
    };
    const syncConnection = configured
      ? (requester: Requester, connectionId: string) => {
          void Promise.resolve()
            .then(() => configured.syncConnectionReadOnly(requester, connectionId))
            .catch(() => {});
        }
      : undefined;
    return {
      origin,
      setup,
      authorization,
      portal: configured?.portal,
      localGit: configured?.localGit,
      settings,
      stores,
      generateSkill,
      generateAgent,
      byoc,
      disconnectRepository: configured?.disconnectRepository,
      syncConnection,
      initializeArtifactBranch: configured?.initializeArtifactBranch,
      start() {
        configured?.start();
        byoc?.start();
        if (authorization) {
          timer = setInterval(() => {
            if (pending) return;
            pending = authorization
              .pollNext()
              .catch(() => {
                recordSafeFailure('AUTHORIZATION_WORKER_FAILED');
              })
              .finally(() => {
                pending = undefined;
              });
          }, AUTHORIZATION_WORKER_INTERVAL_MS).unref();
        }
      },
      stop,
      async close() {
        stop();
        await pending;
        await byoc?.close();
        mcpGateway?.closeAll();
        if (configured) await configured.close();
        else {
          cursorKey.fill(0);
          vault.close();
        }
      },
    };
  } finally {
    key.fill(0);
  }
}
