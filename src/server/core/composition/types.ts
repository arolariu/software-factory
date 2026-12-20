import type SQLite from 'better-sqlite3';
import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import type { ToolListing } from '../../../shared/slices/mcp-servers/schemas.js';
import type { OperationDto } from '../../../shared/slices/repositories/schemas.js';
import type { StartTask } from '../../../shared/slices/tasks/schemas.js';
import type { AgentGenerator, AgentStore } from '../../slices/agents/module.js';
import type {
  ArtifactBranchStore,
  ArtifactGitHubService,
  MetadataStore,
  MetadataSyncService,
} from '../../slices/artifacts/module.js';
import type { ArtifactRoutesPort } from '../../slices/artifacts/routes.js';
import type { CatalogInspection } from '../../slices/identity/copilot-catalog.js';
import type { IdentityPort } from '../../slices/identity/types.js';
import type { InsightsRoutesPort } from '../../slices/insights/routes.js';
import type { IssueRoutesPort } from '../../slices/issues/routes.js';
import type { BrainstormWorkerFactory, IssuesModule } from '../../slices/issues/module.js';
import type { createJobsModule } from '../../slices/jobs/module.js';
import type { JobRoutesPort } from '../../slices/jobs/routes.js';
import type { LocalGitConnector } from '../../slices/repo-connectors/module.js';
import type { LoadoutStore, RunLoadoutStore } from '../../slices/loadouts/module.js';
import type { McpServerStore } from '../../slices/mcp-servers/module.js';
import type { PluginStore } from '../../slices/plugins/module.js';
import type { PullRequestRoutesPort } from '../../slices/pull-requests/routes.js';
import type {
  createRepositoriesModule,
  RepositoryAutoSyncPolicy,
} from '../../slices/repositories/module.js';
import type { RepositoryRoutesPort } from '../../slices/repositories/routes.js';
import type { GatewaySpawnFn, RunnersModule } from '../../slices/runners/module.js';
import type { createRuns } from '../../slices/runs/module.js';
import type { RunRoutesPort } from '../../slices/runs/routes.js';
import type { RunRecord } from '../../slices/runs/types.js';
import type {
  AuthorizationService,
  FactoryInstanceStore,
  ManagementSettings,
  SetupStore,
} from '../../slices/settings/module.js';
import type { SkillGenerator, SkillStore } from '../../slices/skills/module.js';
import type {
  createTasksModule,
  LaunchRuntime,
  probeCloudTaskWithSdk,
  TrialTarget,
} from '../../slices/tasks/module.js';
import type { TaskRoutesPort } from '../../slices/tasks/routes.js';

/** File paths required to open legacy file-configured identity mode in integration tests. */
export interface IdentityFiles {
  readonly configFile: string;
  readonly keyFile: string;
}

/** Optional legacy task launch runtime or cloud-trial target passed to portal composition. */
export type PortalLaunchOptions =
  | LaunchRuntime
  | {
      readonly approvedTarget: TrialTarget;
      readonly probe?: typeof probeCloudTaskWithSdk | undefined;
    };

/** Discriminated union of legacy gated external effects checked before reserving work. */
export type GatedEffect =
  | { readonly kind: 'start'; readonly connectionId: string; readonly input: StartTask }
  | { readonly kind: 'input'; readonly taskId: string }
  | { readonly kind: 'archive'; readonly taskId: string }
  | { readonly kind: 'remove'; readonly connectionId: string }
  | { readonly kind: 'close'; readonly connectionId: string; readonly workItemKey: string };

/** Direct per-slice HTTP route ports wired by `createConfiguredPortal` and `registerPortalRoutes`. */
export interface PortalSlicePorts {
  readonly identity: IdentityPort;
  readonly artifacts?: ArtifactRoutesPort | undefined;
  readonly repositories: RepositoryRoutesPort;
  readonly readRunOperation?:
    | ((requester: Requester, operationId: string) => MaybePromise<OperationDto | undefined>)
    | undefined;
  readonly onRepositoryConnected?:
    | ((requester: Requester, connectionId: string) => MaybePromise<void>)
    | undefined;
  readonly pullRequests: PullRequestRoutesPort;
  readonly issues: IssueRoutesPort;
  readonly tasks: TaskRoutesPort;
  readonly runs?: RunRoutesPort | undefined;
  readonly insights?: InsightsRoutesPort | undefined;
  readonly jobs?: JobRoutesPort | undefined;
}

/** Portal HTTP composition envelope passed to `buildApp` and `registerPortalRoutes`. */
export interface PortalOptions {
  readonly publicOrigin: string;
  readonly slices: PortalSlicePorts;
}

/** Composed customization slice stores and guarded tool-listing handler exposed by `openManagementRuntime`. */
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
  readonly artifactDir?: string | undefined;
  readonly container?: boolean | undefined;
  readonly gatewayBin?: string | undefined;
  readonly gatewayPort?: number | null | undefined;
  readonly gatewayAdvertiseAddr?: string | undefined;
  readonly gatewaySpawn?: GatewaySpawnFn | undefined;
}

/** Management HTTP route dependencies wired into `buildApp` and `registerManagementRoutes`. */
export interface ManagementRoutes {
  readonly localGit?: LocalGitConnector | undefined;
  readonly origin: string;
  readonly setup: SetupStore;
  readonly authorization?: AuthorizationService | undefined;
  readonly settings?: ManagementSettings | undefined;
  readonly stores?: ManagementCapabilityStores | undefined;
  readonly generateSkill?: SkillGenerator | undefined;
  readonly generateAgent?: AgentGenerator | undefined;
  readonly disconnectRepository?: ((id: string, requester: Requester) => void) | undefined;
  readonly syncConnection?: ((requester: Requester, connectionId: string) => void) | undefined;
  readonly nativeSetup?: true | undefined;
  readonly initializeArtifactBranch?:
    | ((requester: Requester, connectionId: string) => void)
    | undefined;
  readonly byoc?: RunnersModule | undefined;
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
  readonly getTasks: () => ReturnType<typeof createTasksModule>;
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
