import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import type { AuthorizationIntent } from '../../../shared/slices/identity/schemas.js';
import type { FlowStatus, TeamRunsMode } from '../../../shared/slices/settings/schemas.js';
import type { HttpSessionGuards } from '../../core/http/guards.js';
import type { BackendTelemetry } from '../../core/telemetry/sdk.js';
import type {
  Intent,
  Registration,
  VerifiedAuthorization,
} from '../identity/module.js';

/** Raised when the configured GitHub App Client ID does not match the bound Factory owner registration. */
export class OwnerAppError extends Error {}

/** Raised when the native desktop credential vault key cannot be loaded or fails to unlock `credentials.sqlite`. */
export class ManagementVaultError extends Error {}

/** Verified GitHub portal account tuple recorded in `management_owner` upon initial claim. */
export interface VerifiedPortalAccount {
  provider: 'github';
  host: string;
  subject: string;
  registrationId: string;
}

/** Persistent singleton identity record stored in `factory_instance`. */
export interface FactoryInstanceIdentity {
  instanceId: string;
  deviceLabel: string;
  createdAt: number;
  updatedAt: number;
}

/** Optional clock, UUID, and hostname overrides for `createFactoryInstanceStore`. */
export interface FactoryInstanceStoreOptions {
  /** Supplies the initial raw OS hostname when minting the singleton row. */
  defaultHostname?: () => string;
  /** Generates the immutable `instanceId` on first initialization. */
  newId?: () => string;
  /** Millisecond epoch clock used for `createdAt` and `updatedAt` timestamps. */
  now?: () => number;
}

/** Effective team-run execution policy projected from `management_settings`. */
export interface TeamRunSettings {
  mode: TeamRunsMode;
  visualEvidenceEnabled?: boolean;
  factoryManagedMaxConcurrent?: number;
}

/** Optional cross-slice hooks invoked synchronously inside `management_settings` update transactions. */
export interface ManagementSettingsOptions {
  /** Synchronous callback rescheduling held `VISUAL_EVIDENCE_INVALID` runs when visual evidence is turned off. */
  readonly onVisualEvidenceDisabled?: ((at: number) => void) | undefined;
}

/** Narrow `identity` slice port consumed by `createAuthorizationService` for device-flow completion and denial tracking. */
export interface AuthorizationIdentityPort {
  resolveRequester(sessionId: string): Requester | null;
  selectAuthorization(
    provider: 'github',
    intent: AuthorizationIntent,
    sessionId: string,
    requester: Requester | null,
  ): { registration: Registration; pending: Intent };
  persistAuthorization(
    sessionId: string,
    intent: Intent,
    registration: Registration,
    proof: VerifiedAuthorization,
    authorize?: () => void,
  ): { redirectTo?: string; sessionId?: string; connectionId?: string };
  isRequesterSession(sessionHash: string, requester: Requester): boolean;
  recordRepositoryDenial(requester: Requester, intent: Intent, subject: string): void;
}

/** Narrow session/CSRF verification port consumed by `registerSettingsRoutes` when `guards` is not pre-built. */
interface SettingsIdentityAuthPort {
  resolveRequester(sessionId: string): MaybePromise<Requester | null>;
  verifyCsrf(sessionId: string, token: string): MaybePromise<boolean>;
}

/** Startup configuration for the Tauri desktop sidecar process (`runDesktopSidecar`). */
export interface DesktopSidecarOptions {
  dataDir: string;
  artifactDir: string;
  /** The supervisor needs permission to create a first key for an existing application DB. */
  vaultKeyPreflight?: boolean;
  githubClientId?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  signal?: AbortSignal | undefined;
  telemetry?: BackendTelemetry | undefined;
  attachTelemetryFile?: boolean | undefined;
}

/** Forwarded contract for `SetupStore` defined in `./setup.ts`. */
interface SetupStorePort {
  status(): { state: 'unclaimed' | 'claimed' };
  hasClaim(sessionId: string): boolean;
  grantNativeClaim(sessionId: string): void;
  preSession(sessionId?: string): { csrfToken: string; sessionId?: string };
  validateAnonymous(sessionId: string, csrfToken: string): boolean;
  pair(sessionId: string, code: string): void;
}

/** Options configuring HTTP route registration for the `settings` vertical slice (`registerSettingsRoutes`). */
export interface SettingsRoutesOptions {
  /** Canonical origin enforced on state-changing requests (`Origin` header + `Secure` cookie flag). */
  readonly origin: string;
  /** Seconds a browser keeps the session cookie. Without it, the cookie goes when the app closes. */
  readonly cookieMaxAge?: number | undefined;
  /** First-run pairing and claim store backing `/api/setup/status` and `/api/setup/pair`. */
  readonly setup: SetupStorePort;
  /** Optional GitHub device-flow service; when omitted, only `/api/setup/*` routes are mounted. */
  readonly authorization?:
    | {
        start(sessionId: string, intent: AuthorizationIntent): MaybePromise<{
          flowId: string;
          expiresAt: number;
          browserInstructions: { url: 'https://github.com/login/device'; userCode: string };
        }>;
        active(sessionId: string): {
          flowId: string;
          expiresAt: number;
          browserInstructions: { url: 'https://github.com/login/device'; userCode: string };
        } | null;
        status(sessionId: string, id: string): FlowStatus;
        cancel(sessionId: string, id: string): void;
        complete(
          sessionId: string,
          id: string,
        ): { redirectTo?: string; sessionId?: string; connectionId?: string };
      }
    | undefined;
  /** Optional instance settings store backing `GET/PUT /api/settings/instance`. */
  readonly settings?:
    | {
        read(requester: Requester): import('../../../shared/slices/settings/schemas.js').InstanceSettings;
        update(
          requester: Requester,
          input: import('../../../shared/slices/settings/schemas.js').UpdateInstanceSettings,
        ): import('../../../shared/slices/settings/schemas.js').InstanceSettings;
      }
    | undefined;
  /** Identity session resolver & CSRF verifier required to mount authenticated management routes. */
  readonly identity?: SettingsIdentityAuthPort | undefined;
  /** Optional pre-constructed `HttpSessionGuards` bound to `origin` and `identity`. */
  readonly guards?: HttpSessionGuards | undefined;
  /** Repository disconnect callback invoked by `DELETE /api/connections/:id/authorization`. */
  readonly disconnectRepository?: ((id: string, requester: Requester) => void) | undefined;
  /** Optional post-connect read-only sync trigger fired when a device flow connects a repository. */
  readonly syncConnection?: ((requester: Requester, connectionId: string) => void) | undefined;
  /** Optional post-connect artifact-branch initializer fired when a device flow connects a repository. */
  readonly initializeArtifactBranch?: ((requester: Requester, connectionId: string) => void) | undefined;
  /** Enables automatic first-run browser claim admission over the authenticated desktop channel. */
  readonly nativeSetup?: true | undefined;
}
