import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { createAgentGenerator, createAgentsModule } from '../../slices/agents/module.js';
import {
  createGitHubDeviceFlow,
  createRegistry,
  CredentialCleanupError,
  hasPendingCredentialCleanup,
  openApplicationVault,
} from '../../slices/identity/module.js';
import { createMcpServersModule } from '../../slices/mcp-servers/module.js';
import { createPluginsModule } from '../../slices/plugins/module.js';
import { defaultRepositoryAutoSyncPolicy } from '../../slices/repositories/module.js';
import { createGitHubAuthorizationProfileSource, createLocalSelections } from '../../slices/repo-connectors/module.js';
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

/** Called under the instance lock after migration, before the supervisor publishes a missing key. */
export function assertDesktopVaultKeyInitialization(db: SQLite.Database): void {
  if (hasPendingCredentialCleanup(db)) throw new CredentialCleanupError();
  // Surviving references also distinguish a partial restore from a clean, preinitialized database.
  if (db.prepare(`
    SELECT 1 FROM delegated_grants
    UNION ALL SELECT 1 FROM management_flows WHERE credential_ref IS NOT NULL
    UNION ALL SELECT 1 FROM identity_linked_flows WHERE credential_ref IS NOT NULL OR cleanup_ref IS NOT NULL
    UNION ALL SELECT 1 FROM mcp_server_secrets
    LIMIT 1
  `).get()) throw new ManagementVaultError('Existing credentials require the original vault and key.');
}

/**
 * Opens the managed Factory runtime: validates the canonical public origin and owner GitHub App,
 * opens the credential vault, composes customization stores (`skills`, `agents`, `mcp-servers`,
 * `plugins`), `settings`, and `createConfiguredPortal`, and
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
  if (!vaultExists && hasPendingCredentialCleanup(db)) throw new CredentialCleanupError();
  const key = (() => {
    try {
      return options.loadVaultKey
        ? options.loadVaultKey(vaultExists)
        : loadOrInitializeVaultKey(join(dataDir, MANAGEMENT_VAULT_KEY_FILENAME), vaultExists);
    } catch (error) {
      if (hasPendingCredentialCleanup(db)) throw new CredentialCleanupError(error);
      if (!options.loadVaultKey) throw error;
      throw new ManagementVaultError(NATIVE_VAULT_KEY_ERROR_MESSAGE);
    }
  })();
  try {
    const vault = (() => {
      try {
        return openApplicationVault(db, vaultPath, key);
      } catch (error) {
        if (!options.loadVaultKey || error instanceof CredentialCleanupError) throw error;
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
            audit,
          });
          const { plugins } = createPluginsModule({ db, vault, servers, assertOwner, audit });
          return { assertOwner, skills, agents, servers, plugins, listTools };
        })()
      : undefined;
    const teamRuns =
      settings && !trialTarget
        ? {
            settings: settings.teamRuns,
            workspacesRoot: join(dataDir, WORKSPACES_DIRNAME),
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
      disconnectRepository: configured?.disconnectRepository,
      syncConnection,
      initializeArtifactBranch: configured?.initializeArtifactBranch,
      start() {
        configured?.start();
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
