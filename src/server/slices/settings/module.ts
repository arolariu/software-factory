import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type { CustomizationAuditSink } from '../../core/security/customization-audit.js';
import type {
  createGitHubDeviceFlow,
  createOAuthTransport,
  CredentialVault,
  IdentitySessionPort,
  Registry,
} from '../identity/module.js';
import { createAuthorizationService, type AuthorizationService } from './authorization.js';
import { createFactoryInstanceStore, type FactoryInstanceStore } from './instance.js';
import { assertInstanceOwner } from './owner.js';
import { createManagementSettings, type ManagementSettings } from './settings.js';
import { createSetupStore, type SetupStore } from './setup.js';
import type { AuthorizationIdentityPort } from './types.js';

export type { CustomizationAuditSink };
export { createCustomizationAuditSink, recordAudit } from './audit-store.js';
export { createAuthorizationService, type AuthorizationService, type AuthorizationServiceOptions } from './authorization.js';
export {
  createFactoryInstanceStore,
  sanitizeDeviceLabel,
  type FactoryInstanceStore,
} from './instance.js';
export { issueOperatorCode } from './operator.js';
export { assertInstanceOwner } from './owner.js';
export { rebindManagedOwner } from './owner-rebind.js';
export { createManagementSettings, type ManagementSettings } from './settings.js';
export {
  assertManagementData,
  createSetupStore,
  managementOrigin,
  sessionHash,
  type SetupStore,
} from './setup.js';
export {
  ManagementVaultError,
  OwnerAppError,
  type AuthorizationIdentityPort,
  type DesktopSidecarOptions,
  type FactoryInstanceIdentity,
  type FactoryInstanceStoreOptions,
  type ManagementSettingsOptions,
  type SettingsIdentityAuthPort,
  type SettingsRoutesOptions,
  type TeamRunSettings,
  type VerifiedPortalAccount,
} from './types.js';
export { loadOrInitializeVaultKey } from './vault-key.js';

/** Configuration dependencies for {@link createSettingsModule}. */
export interface SettingsModuleOptions {
  /** Open SQLite database backing `management_*` and `factory_instance` tables. */
  readonly db: SQLite.Database;
  /** Optional clock override (ms) shared across setup, instance, and device-flow operations. */
  readonly clock?: (() => number) | undefined;
  /** Optional `identity` slice session port over `portal_sessions`. */
  readonly sessions?: IdentitySessionPort | undefined;
  /** Public GitHub App Client ID enabling instance settings and device authorization flows. */
  readonly githubClientId?: string | undefined;
  /** Whether Copilot catalog inspection is enabled on this instance. */
  readonly copilotEnabled?: boolean | undefined;
  /** Encrypted credential vault required when `githubClientId` is configured. */
  readonly vault?: CredentialVault | undefined;
  /** GitHub host registration catalog required when `githubClientId` is configured. */
  readonly registry?: Registry | undefined;
  /** Identity domain port required when `githubClientId` is configured. */
  readonly identity?: AuthorizationIdentityPort | undefined;
  /** GitHub device-flow HTTP client required when `githubClientId` is configured. */
  readonly device?: ReturnType<typeof createGitHubDeviceFlow> | undefined;
  /** OAuth identity verification transport required when `githubClientId` is configured. */
  readonly transport?: Pick<ReturnType<typeof createOAuthTransport>, 'verifyIdentity'> | undefined;
  /** Optional synchronous callback rescheduling held visual-evidence runs when disabled. */
  readonly onVisualEvidenceDisabled?: ((at: number) => void) | undefined;
}

/** Public cross-slice domain module surface produced by {@link createSettingsModule}. */
export interface SettingsModule {
  readonly setup: SetupStore;
  readonly instance: FactoryInstanceStore;
  readonly settings: ManagementSettings | undefined;
  readonly authorization: AuthorizationService | undefined;
  assertOwner(requester: Requester): void;
}

/**
 * Constructs the `settings` domain module managing first-run setup claims, singleton instance
 * identity, owner authorization checks, instance settings, and GitHub device flows.
 */
export function createSettingsModule(options: SettingsModuleOptions): SettingsModule {
  const clock = options.clock ?? Date.now;
  const setup = createSetupStore(options.db, clock, options.sessions);
  const instance = createFactoryInstanceStore(options.db, { now: clock });
  const copilotEnabled = options.copilotEnabled ?? false;

  const settings = options.githubClientId
    ? createManagementSettings(options.db, options.githubClientId, copilotEnabled, {
        onVisualEvidenceDisabled: options.onVisualEvidenceDisabled,
      })
    : undefined;

  const authorization =
    settings &&
    options.vault &&
    options.registry &&
    options.identity &&
    options.device &&
    options.transport
      ? createAuthorizationService({
          db: options.db,
          vault: options.vault,
          setup,
          registry: options.registry,
          identity: options.identity,
          device: options.device,
          transport: options.transport,
          clock,
          repositoryAllowed: settings.repositoryAllowed,
          copilotEnabled,
        })
      : undefined;

  return {
    setup,
    instance,
    settings,
    authorization,
    assertOwner: (requester) => assertInstanceOwner(options.db, requester),
  };
}
