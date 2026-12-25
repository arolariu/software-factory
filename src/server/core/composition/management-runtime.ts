import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { createAgentGenerator, createAgentsModule } from '../../slices/agents/module.js';
import {
  assertCanStartWithoutVault,
  createGitHubDeviceFlow,
  createRegistry,
  CredentialCleanupError,
  CredentialRestoreError,
  openApplicationVault,
} from '../../slices/identity/module.js';
import { createMcpServersModule } from '../../slices/mcp-servers/module.js';
import { createPluginsModule } from '../../slices/plugins/module.js';
import { defaultRepositoryAutoSyncPolicy } from '../../slices/repositories/module.js';
import { createGitHubAuthorizationProfileSource, createLocalSelections } from '../../slices/repo-connectors/module.js';
import { createHeldRunsRescheduler } from '../../slices/runs/module.js';
import {
  createOwnerAssertion,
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
import { createUpdatesModule } from '../../slices/updates/module.js';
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
 * `plugins`), `settings`, and `createConfiguredPortal`, and
 * supervises the device-authorization poller and graceful shutdown.
 */
export function openManagementRuntime(
  db: SQLite.Database,
  dataDir: string,
  options: ManagementOptions,
  fetcher: typeof fetch = fetch,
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
  if (!vaultExists) assertCanStartWithoutVault(db);
  const key = (() => {
    try {
      return options.loadVaultKey
        ? options.loadVaultKey(vaultExists)
        : loadOrInitializeVaultKey(join(dataDir, MANAGEMENT_VAULT_KEY_FILENAME), vaultExists);
    } catch (error) {
      assertCanStartWithoutVault(db);
      if (!options.loadVaultKey) throw error;
      throw new ManagementVaultError(NATIVE_VAULT_KEY_ERROR_MESSAGE);
    }
  })();
  let opened: ReturnType<typeof openApplicationVault> | undefined;
  try {
    const vault = opened = (() => {
      try {
        return openApplicationVault(db, vaultPath, key);
      } catch (error) {
        if (!options.loadVaultKey || error instanceof CredentialCleanupError || error instanceof CredentialRestoreError) throw error;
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
          onVisualEvidenceDisabled: createHeldRunsRescheduler(db),
        })
      : undefined;
    const stores: ManagementCapabilityStores | undefined = githubClientId
      ? (() => {
          const release = options.release ?? DEFAULT_MANAGEMENT_RELEASE;
          const assertOwner = createOwnerAssertion(db);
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
    const teamRuns = settings && {
      settings: settings.teamRuns,
      workspacesRoot: join(dataDir, WORKSPACES_DIRNAME),
    };
    const configured = githubClientId
      ? createConfiguredPortal(
          db,
          { origin, registry, localSelections: createLocalSelections(db, dataDir), keepSignedIn: options.keepSignedIn },
          vault,
          cursorKey,
          fetchWhileOpen,
          inspectCopilot,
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
    const updates = options.update ? createUpdatesModule({ ...options.update, fetch: fetchWhileOpen }) : undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let pending: Promise<void> | undefined;
    const stop = () => {
      clearInterval(timer);
      lifecycle.abort();
      updates?.stop();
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
      cookieMaxAge: configured?.portal.cookieMaxAge,
      setup,
      authorization,
      portal: configured?.portal,
      desktop: configured?.desktop,
      runWorkspace: configured?.runWorkspace,
      localGit: configured?.localGit,
      settings,
      stores,
      generateSkill,
      generateAgent,
      disconnectRepository: configured?.disconnectRepository,
      syncConnection,
      initializeArtifactBranch: configured?.initializeArtifactBranch,
      updates,
      start() {
        configured?.start();
        updates?.start();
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
  } catch (error) {
    opened?.close();
    throw error;
  } finally {
    key.fill(0);
  }
}
