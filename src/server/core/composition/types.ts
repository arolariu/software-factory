import type SQLite from 'better-sqlite3';
import type { DesktopEnded, DesktopStatus } from '../../../shared/core/desktop.js';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import type { ToolListing } from '../../../shared/slices/mcp-servers/schemas.js';
import type { OperationDto } from '../../../shared/slices/repositories/schemas.js';
import type { UpdateKind } from '../../../shared/slices/updates/constants.js';
import type { AgentStore } from '../../slices/agents/module.js';
import type {
  ArtifactBranchStore,
  ArtifactGitHubService,
  MetadataStore,
  MetadataSyncService,
} from '../../slices/artifacts/module.js';
import type { ArtifactRoutesPort } from '../../slices/artifacts/routes.js';
import type { createRepositoryInformationModule } from '../../slices/repository-information/module.js';
import type { CatalogInspection } from '../../slices/identity/module.js';
import type { IdentityPort } from '../../slices/identity/types.js';
import type { InsightsRoutesPort } from '../../slices/insights/routes.js';
import type { IssueRoutesPort } from '../../slices/issues/routes.js';
import type { BrainstormWorkerFactory, IssuesModule } from '../../slices/issues/module.js';
import type { createJobsModule } from '../../slices/jobs/module.js';
import type { JobRoutesPort } from '../../slices/jobs/routes.js';
import type { createGitHubCache, LocalGitConnector } from '../../slices/repo-connectors/module.js';
import type { McpServerStore } from '../../slices/mcp-servers/module.js';
import type { PluginStore } from '../../slices/plugins/module.js';
import type { PullRequestRoutesPort } from '../../slices/pull-requests/routes.js';
import type {
  createRepositoriesModule,
  RepositoryAutoSyncPolicy,
} from '../../slices/repositories/module.js';
import type { RepositoryRoutesPort } from '../../slices/repositories/routes.js';
import type { createRuns } from '../../slices/runs/module.js';
import type { RunRoutesPort } from '../../slices/runs/routes.js';
import type { RunDesktopReads, RunRecord } from '../../slices/runs/types.js';
import type {
  AuthorizationService,
  FactoryInstanceStore,
  ManagementSettings,
  SetupStore,
} from '../../slices/settings/module.js';
import type { SkillStore } from '../../slices/skills/module.js';
import type { UpdatesPort } from '../../slices/updates/module.js';
import type { MarkdownGenerator } from '../copilot/generation.js';

/** Direct per-slice HTTP route ports wired by `createConfiguredPortal` and `registerPortalRoutes`. */
export interface PortalSlicePorts {
  readonly githubCache?: ReturnType<typeof createGitHubCache> | undefined;
  readonly identity: IdentityPort;
  readonly artifacts?: ArtifactRoutesPort | undefined;
  readonly repositoryInformation?: ReturnType<typeof createRepositoryInformationModule>;
  readonly repositories: RepositoryRoutesPort;
  readonly readRunOperation?:
    | ((requester: Requester, operationId: string) => MaybePromise<OperationDto | undefined>)
    | undefined;
  readonly onRepositoryConnected?:
    | ((requester: Requester, connectionId: string) => MaybePromise<void>)
    | undefined;
  readonly pullRequests: PullRequestRoutesPort;
  readonly issues: IssueRoutesPort;
  readonly runs?: RunRoutesPort | undefined;
  readonly insights?: InsightsRoutesPort | undefined;
  readonly jobs?: JobRoutesPort | undefined;
}

/** Portal HTTP composition envelope passed to `buildApp` and `registerPortalRoutes`. */
export interface PortalOptions {
  readonly publicOrigin: string;
  /** Seconds the window keeps the session cookie. Only `keepSignedIn` sets it. */
  readonly cookieMaxAge?: number | undefined;
  readonly slices: PortalSlicePorts;
}

/** Composed customization slice stores and guarded tool-listing handler exposed by `openManagementRuntime`. */
export interface ManagementCapabilityStores {
  readonly assertOwner: (requester: Requester) => void;
  readonly skills: SkillStore;
  readonly agents: AgentStore;
  readonly servers: McpServerStore;
  readonly plugins: PluginStore;
  readonly listTools: (requester: Requester, serverId: string) => Promise<ToolListing>;
}

/** Startup configuration options accepted by `openManagementRuntime`. */
export interface ManagementOptions {
  readonly brainstormWorkerFactory?: BrainstormWorkerFactory;
  readonly publicOrigin: string;
  readonly githubClientId?: string | undefined;
  /** Release identifier recorded when seeding built-in skills, agents, and MCP servers. */
  readonly release?: string | undefined;
  readonly repositoryAutoSync?: RepositoryAutoSyncPolicy | undefined;
  /** Native vault-key loader; the runtime zeroes the returned buffer immediately after opening the vault. */
  readonly loadVaultKey?: ((vaultExists: boolean) => Buffer) | undefined;
  readonly inspectCopilot?: CatalogInspection | undefined;
  /** Desktop only: a session lasts until sign-out, and the window saves its cookie. */
  readonly keepSignedIn?: true | undefined;
  /** What this installation runs and how it is updated. Without it, the server doesn't look for updates. */
  readonly update?: { readonly kind: UpdateKind; readonly version: string } | undefined;
}

/** Management HTTP route dependencies wired into `buildApp` and `registerManagementRoutes`. */
export interface ManagementRoutes {
  readonly localGit?: LocalGitConnector | undefined;
  readonly origin: string;
  readonly cookieMaxAge?: PortalOptions['cookieMaxAge'];
  readonly setup: SetupStore;
  readonly authorization?: AuthorizationService | undefined;
  readonly settings?: ManagementSettings | undefined;
  readonly stores?: ManagementCapabilityStores | undefined;
  readonly generateSkill?: MarkdownGenerator | undefined;
  readonly generateAgent?: MarkdownGenerator | undefined;
  readonly disconnectRepository?: ((id: string, requester: Requester) => void) | undefined;
  readonly syncConnection?: ((requester: Requester, connectionId: string) => void) | undefined;
  readonly nativeSetup?: true | undefined;
  readonly runWorkspace?: RunDesktopReads['workspace'] | undefined;
  readonly updates?: UpdatesPort | undefined;
  readonly initializeArtifactBranch?:
    | ((requester: Requester, connectionId: string) => void)
    | undefined;
}

/** What the server tells the desktop app. It gathers this every five seconds, so all of it comes from the database alone. */
export interface DesktopFeed {
  status(): DesktopStatus;
  /** Whether the owner is signed in. This can still tell if gathering a status fails. */
  isSignedIn(): boolean;
  /**
   * Runs and jobs that ended since the last call, oldest first. There are none while nobody is signed in, and the first
   * call after a start or sign-in only takes stock.
   */
  ended(): DesktopEnded[];
}

/** Scoped `AbortSignal` and `fetch` wrapper shared across portal background workers. */
export interface PortalWorkerContext {
  readonly request: typeof fetch;
  runWithSignal<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T>;
  readonly signal: AbortSignal;
  abort(): void;
}

/** Dependencies required to supervise portal startup recovery, timers, and graceful shutdown. */
export interface CreatePortalWorkersDeps {
  readonly db: SQLite.Database;
  readonly context: PortalWorkerContext;
  readonly factoryInstance: FactoryInstanceStore;
  readonly artifactBranches: ArtifactBranchStore;
  readonly artifactGitHub: ArtifactGitHubService;
  readonly metadataStore: MetadataStore;
  readonly metadataSync: MetadataSyncService;
  readonly repositories: ReturnType<typeof createRepositoriesModule>['service'];
  readonly checkAccess: ReturnType<typeof createRepositoriesModule>['checkAccess'];
  readonly getRuns: () => ReturnType<typeof createRuns> | undefined;
  readonly getJobs: () => ReturnType<typeof createJobsModule>;
  readonly getIssues: () => IssuesModule;
  readonly closeResources: () => void;
}

/** Background worker coordinator and artifact-branch ownership/hydration helpers for the portal. */
export interface PortalWorkers {
  initializeArtifactBranch(requester: Requester, connectionId: string): void;
  scheduleMetadataHydration(requester: Requester, connectionId: string, headSha: string): void;
  scheduleConnectionRefresh(requester: Requester, connectionId: string): void;
  verifyOwnershipBeforeWrite(
    run: RunRecord,
    signal?: AbortSignal,
  ): Promise<'owned' | 'stepped_down' | 'unverified'>;
  start(): void;
  stop(): void;
  close(): Promise<void>;
}
