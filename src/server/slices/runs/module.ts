import { createHmac } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type { CopilotAccountsDto, CopilotCatalogDto } from '../../../shared/slices/identity/schemas.js';
import type { IssueRowDto } from '../../../shared/slices/issues/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import type { RunDefaultsDto } from '../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { recordRunStarted, recordRunTerminal } from '../../core/telemetry/domain.js';
import type {
  ArtifactGitHubService,
  MetadataStore,
  MetadataSyncService,
} from '../artifacts/module.js';
import { createFactoryInstanceStore, type FactoryInstanceStore, type TeamRunSettings } from '../settings/module.js';
import { createRunAccess, type AccessIdentity, type RunAccessService } from './access.js';
import { createActivityEventBus, type ActivityEventBus } from './activity/bus.js';
import { createActivityIngest } from './activity/ingest.js';
import { createSdkEventNormalizer, type RawSdkEvent, type SdkEventNormalizer } from './activity/normalize.js';
import { createRunsByocBridge, type RunsByocBridge, type RunsByocDeps } from './byoc-bridge.js';
import { createRunCapabilities, type CatalogModel } from './capabilities.js';
import {
  createArtifactTakeoverPort,
  createRunCommands,
  type RunTakeoverPort,
} from './commands/commands.js';
import { RUN_REQUEST_KEY_DOMAIN } from './constants.js';
import { createRunEngine } from './engine/engine.js';
import { isCopilotLogin } from './evidence.js';
import { createAgentTasks } from './github/agent-tasks.js';
import { createGitHubPort } from './github/github-port.js';
import { hydrateCosts } from './hydrate-costs.js';
import { createLocalCheckpointSync } from './local-checkpoint.js';
import { createLocalRecovery } from './local-recovery.js';
import { isSafeRepoRelativePath } from './instructions/primitives.js';
import {
  appendVisualEvidenceBonus,
  classifyFrontendWorkItem,
} from './instructions/visual-evidence-policy.js';
import { createRunPullReads } from './pull-reads.js';
import type { LocalGitConnector } from '../repo-connectors/module.js';
export { documentPaths } from './runtimes/github-managed/documents.js';
export { runBranchName } from './runtimes/factory-managed/workspace/git-ops.js';
export { fileIdFor, maxLiveFiles, previewBytes, reviewedFile } from './pull-file.js';
export { MAX_PULL_FILE_PREVIEW_BYTES } from './constants.js';
import { createRunReads } from './reads.js';
import type { RunRoutesPort } from './routes.js';
import type { GitProbeResult } from './runtimes/factory-managed/git-exec.js';
import {
  createLocalSessionSupervisor,
  defaultMaxConcurrentLocalSessions,
  type LocalClientFactory,
  type LocalSessionSupervisor,
} from './runtimes/factory-managed/sessions/supervisor.js';
import type { VisualEvidenceUploader } from './runtimes/factory-managed/visual-evidence.js';
import {
  createGitWorkspacePort,
  type GitWorkspacePort,
} from './runtimes/factory-managed/workspace/workspace.js';
import { createRunBranchSync } from './snapshot-hydrator.js';
import { isTerminal } from './states.js';
import { createRunEffects } from './store/run-effects.js';
import { createRunStore, rescheduleVisualEvidenceHeldRuns } from './store/store.js';
import type { InsightsSourcePort, RunRecord, RunSyncMode } from './types.js';
import { durableUsage } from './usage.js';

export {
  appendVisualEvidenceBonus,
  classifyFrontendWorkItem,
  createAgentTasks,
  createGitHubPort,
  createSdkEventNormalizer,
  durableUsage,
  isCopilotLogin,
  isSafeRepoRelativePath,
  rescheduleVisualEvidenceHeldRuns,
  type RawSdkEvent,
  type RunsByocBridge,
  type RunsByocDeps,
  type SdkEventNormalizer,
};

/** Runtime configuration options passed to {@link createRuns}. */
export interface RunsOptions {
  settings(): TeamRunSettings;
  workspacesRoot?: string;
  byoc?: RunsByocDeps;
}

/** Artifact-branch metadata sync hooks consumed by {@link createRuns}. */
export type RunMetadataSync = Pick<
  MetadataSyncService,
  'enqueueRunSnapshot' | 'recordCreatedWorkItem' | 'notifyWorkItemRunChanged'
> &
  Partial<Pick<MetadataSyncService, 'refreshConnection' | 'hydrateConnection'>>;

/** Artifact-branch GitHub port subset consumed by {@link createRuns}. */
export type RunArtifactsPort = Pick<
  ArtifactGitHubService,
  | 'getBranchStatus'
  | 'inspectBranchWithDelta'
  | 'listMetadataTree'
  | 'readBlobBySha'
  | 'inspectFileCommitProvenance'
  | 'putMetadataBatch'
>;

const NO_DEFAULTS: RunDefaultsDto = {
  workMode: null,
  plannerModel: null,
  implementerModel: null,
  reviewerModel: null,
  mergerModel: null,
};

/** Dependencies required to compose the `runs` vertical slice module via {@link createRuns}. */
export interface CreateRunsDeps {
  db: SQLite.Database;
  localGit?: LocalGitConnector | undefined;
  options: RunsOptions;
  fetcher: typeof fetch;
  cursorKey: Uint8Array;
  identity: AccessIdentity & {
    copilotAccounts(requester: Requester): CopilotAccountsDto;
    connections?(requester: Requester): ConnectionsDto;
  };
  catalog?: (requester: Requester, accountId: string) => Promise<Pick<CopilotCatalogDto, 'models'>>;
  access?: RunAccessService;
  workspacesRoot?: string;
  visualUploader?: VisualEvidenceUploader | null;
  probeGit?: () => Promise<GitProbeResult>;
  localSessionOptions?: {
    createClient?: LocalClientFactory;
    maxConcurrent?: number;
    turnTimeoutMs?: number;
  };
  workspace?: GitWorkspacePort;
  supervisor?: LocalSessionSupervisor;
  instance?: FactoryInstanceStore;
  artifacts?: RunArtifactsPort;
  metadata?: Pick<MetadataStore, 'recordSyncedBlobs' | 'cancelOutbox'>;
  metadataSync?: RunMetadataSync;
  verifyOwnershipBeforeWrite?: (
    run: RunRecord,
    signal?: AbortSignal,
    requireFresh?: boolean,
  ) => Promise<'owned' | 'stepped_down' | 'unverified'>;
  activityBus?: ActivityEventBus;
  now?: () => number;
}

/**
 * Composes the `runs` vertical slice: HTTP domain port, worker engine loop, BYOC bridge,
 * artifact-branch snapshot serialization/hydration, and clean `insightsSource` projection port.
 */
export function createRuns(deps: CreateRunsDeps) {
  const { db, options, cursorKey, identity, catalog, artifacts, metadata, metadataSync, now = Date.now } = deps;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const factoryInstance = deps.instance ?? createFactoryInstanceStore(db, { now });
  const access = deps.access ?? createRunAccess({ identity, fetcher: deps.fetcher, localGit: deps.localGit });
  const requestKey = createHmac('sha256', cursorKey).update(RUN_REQUEST_KEY_DOMAIN).digest();
  const activityBus = deps.activityBus ?? createActivityEventBus();
  const activityIngest = createActivityIngest({ store, bus: activityBus, now });
  const workspacesRoot = deps.workspacesRoot ?? options.workspacesRoot;
  const workspace = deps.workspace ?? (workspacesRoot ? createGitWorkspacePort({ workspacesRoot }) : undefined);
  const supervisor =
    deps.supervisor ??
    (workspace
      ? createLocalSessionSupervisor({
          store,
          activityIngest,
          maxConcurrent: () => options.settings().factoryManagedMaxConcurrent ?? defaultMaxConcurrentLocalSessions,
          now,
          ...deps.localSessionOptions,
        })
      : undefined);
  const local =
    workspace && supervisor
      ? {
          workspace,
          supervisor,
          workspacesRoot: workspacesRoot ?? '',
          visualUploader: deps.visualUploader ?? null,
        }
      : undefined;

  const byocDeps = options.byoc;
  let cancelInFlightRun = (_runId: string): void => {};

  function visibleRun(requester: Requester, runId: string): RunRecord {
    const run = store.run(runId);
    if (!run || run.requesterId !== requester.id || identity.readGrant(run.connectionId, requester) === 'denied') {
      throw new ApiFailure('NOT_FOUND');
    }
    return run;
  }

  function publishRunChange(
    runId: string,
    change: { urgent: boolean; initial?: boolean; stateChanged?: boolean; versionBumped?: boolean },
  ): void {
    const run = store.run(runId);
    if (!run || run.syncMode !== 'owned') return;
    if (change.initial) recordRunStarted(run.workMode);
    else if (change.stateChanged && isTerminal(run.state)) {
      recordRunTerminal(run.state, run.workMode);
      byocDeps?.mcpGateway?.()?.closeForRun(runId);
    }
    if (run.workMode === 'byoc') return;
    const needsBump =
      !change.initial && (change.versionBumped === false || run.snapshotVersion <= run.syncedSnapshotVersion);
    const version = needsBump ? store.bumpSnapshotVersion(runId) : run.snapshotVersion;
    if (version <= 0) return;
    metadataSync?.enqueueRunSnapshot(run.connectionId, run.requesterId, run.id, version, {
      urgent: change.urgent,
    });
    if ((change.initial || change.stateChanged) && !deps.localGit?.resolve(run.connectionId, { id: run.requesterId })) {
      metadataSync?.notifyWorkItemRunChanged(run.connectionId, run.requesterId, run.workItemKey);
    }
  }

  const { byocBridge, byocEngine, answerQuestion } = createRunsByocBridge({
    store,
    effects,
    identity,
    activityIngest,
    byocDeps,
    publishRunChange,
    visibleRun,
    now,
  });

  const branchSync = createRunBranchSync({
    db,
    store,
    effects,
    factoryInstance,
    activityIngest,
    metadataSync,
    cancelInFlightRun: (runId) => cancelInFlightRun(runId),
    now,
  });

  const { localCheckpointWriter, flushCheckpoint, afterCommand, verifyOwnershipBeforeWrite } =
    createLocalCheckpointSync(deps.localGit, store, branchSync.snapshotInput, deps.verifyOwnershipBeforeWrite);

  async function models(requester: Requester, accountId: string): Promise<CatalogModel[]> {
    const listed = catalog && (await catalog(requester, accountId)).models;
    if (!listed) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return listed.map(({ id, name, reasoning, policy }) => ({
      id,
      name,
      supportedEfforts: reasoning,
      enabled: policy === 'enabled',
    }));
  }

  const capabilities = createRunCapabilities({
    settings: options.settings,
    access: identity.readGrant,
    copilotAccounts: identity.copilotAccounts,
    models,
    connection: (requester, connectionId) => identity.repositoryContext(connectionId, requester),
    portsFor: access.forRequester,
    defaults: (requester) => store.runDefaults(requester.id),
    activePieces: (repoId) => store.activePiecesIn(repoId),
    ...(deps.probeGit && { probeGit: deps.probeGit }),
    ...(byocDeps && {
      byocRunners: (requester) => byocDeps.byoc()?.availableRunnersForRun(requester) ?? [],
      ...(byocDeps.loadouts && { previewLoadouts: (requester) => byocDeps.loadouts!.preview(requester) }),
    }),
    now,
  });

  const currentBinding = (run: RunRecord) => {
    const connection = identity.repositoryContext(run.connectionId, { id: run.requesterId });
    return connection?.id === run.connectionId && connection.repoId === run.repoId &&
      connection.identityId === run.identityId && connection.repositoryId === run.providerRepoId &&
      connection.generation === run.connectionGeneration;
  };
  const engine = createRunEngine({
    store,
    effects,
    access,
    requestKey,
    now,
    activityIngest,
    ...(local && { local }),
    ...(byocEngine && { byoc: byocEngine }),
    offered: (run) => capabilities.offered({ id: run.requesterId }, run.connectionId, run.workMode),
    currentBinding: (run) => currentBinding(run) && identity.readGrant(run.connectionId, { id: run.requesterId }) === 'valid',
    visualEvidenceEnabled: () => options.settings().visualEvidenceEnabled === true,
    onRunChanged: publishRunChange,
    verifyOwnershipBeforeWrite,
    onPieceIssueFiled(run, issue) {
      if (run.syncMode !== 'owned' || !metadataSync) return;
      const requester: Requester = { id: run.requesterId };
      const connection = identity.repositoryContext(run.connectionId, requester);
      if (!connection || connection.grantId === null) return;
      metadataSync.recordCreatedWorkItem(requester, connection, {
        workItemKey: issue.workItemKey,
        issueUrl: issue.issueUrl,
        title: issue.title,
        origin: 'run_piece',
        createdAt: issue.createdAt,
      });
    },
  });
  cancelInFlightRun = engine.cancelRun;

  const takeoverPort: RunTakeoverPort | undefined = artifacts && createArtifactTakeoverPort({
    store, artifacts, identity, metadata, metadataSync, hydrateRemoteRunSnapshot: branchSync.hydrateRemoteRunSnapshot,
    openRepository: access.openRepository,
  });
  const recovery = deps.localGit && createLocalRecovery(deps.localGit, store, factoryInstance, identity, engine, flushCheckpoint);

  const commands = createRunCommands({
    store,
    effects,
    capabilities,
    access: identity.readGrant,
    withCurrentRun: engine.withCurrentRun,
    currentBinding,
    requestKey,
    instance: factoryInstance,
    activityIngest,
    ...(takeoverPort && { takeover: takeoverPort }),
    ...(recovery && { localTakeover: recovery.takeover }),
    onRunChanged: publishRunChange,
    ...(byocDeps?.runLoadouts && {
      pinLoadout: (requester, runId) => {
        byocDeps.runLoadouts!.pinForRun(requester, runId);
      },
    }),
    ...(byocDeps && {
      onStopByoc: (runId) => {
        const mod = byocDeps.byoc();
        if (mod) void mod.revokeRunLeases(runId, 'RUN_STOPPED').catch(() => {});
      },
      selectOnlineRunner: (requester, preferredRunnerId) => {
        const runners = byocDeps.byoc()?.availableRunnersForRun(requester) ?? [];
        const eligible = runners.filter(
          (r) => r.state === 'paired' && r.copilotGrantState === 'active' && r.online && r.engineAvailable,
        );
        if (preferredRunnerId && eligible.some((r) => r.id === preferredRunnerId)) return preferredRunnerId;
        return (eligible.find((r) => r.isDefault) ?? eligible[0])?.id ?? null;
      },
    }),
    onRejected: (runId) => {
      void engine.cleanupWorkspace(runId);
      const mod = byocDeps?.byoc();
      if (mod && store.run(runId)?.workMode === 'byoc') {
        void mod.revokeRunLeases(runId, 'PLAN_REJECTED').catch(() => {});
      }
      byocDeps?.mcpGateway?.()?.closeForRun(runId);
    },
    now,
  });

  const reads = createRunReads({
    store,
    effects,
    localTarget: (id, owner) => deps.localGit?.resolve(id, owner)?.targetBranch,
    access: identity.readGrant,
    openRepository: async (run) => access.openRepository ? access.openRepository(run) : (await access.open(run)).github,
    currentBinding,
    offered: (run) => capabilities.offered({ id: run.requesterId }, run.connectionId, run.workMode),
    ...(identity.connections && { connections: (requester) => identity.connections!(requester) }),
    ...(byocDeps && { listByocQuestions: (runId) => byocDeps.byoc()?.listOpenQuestions(runId) ?? [] }),
    activityBus,
    cursorKey,
    now,
  });

  const insightsSource: InsightsSourcePort = {
    insightsMaterials: (scope) => store.insightsMaterials(scope),
    insightsRevision: () => store.insightsRevision(),
  };

  const pullReads = createRunPullReads({ store, access, identity, cursorKey, visibleRun, now });

  const port: RunRoutesPort = {
    options: capabilities.options,
    async start(requester, connectionId, input) {
      const result = await commands.start(requester, connectionId, input);
      await flushCheckpoint(result.runId);
      return result;
    },
    list(requester, connectionId, query) {
      if (
        !capabilities.offered(requester, connectionId) &&
        store.runs(requester.id, { connectionId, active: true }, null, 1).length === 0
      ) {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
      return reads.list(requester, connectionId, query);
    },
    overview: reads.overview,
    detail: reads.detail,
    pieceDecision: reads.pieceDecision,
    activity: reads.activity,
    activityStream: reads.activityStream,
    pull: pullReads.pull,
    pullFile: pullReads.pullFile,
    async refresh(requester, runId) {
      const run = visibleRun(requester, runId);
      pullReads.clearRunCaches(runId);
      if (run.syncMode === 'mirrored') {
        if (recovery?.takeover(requester, run)) await recovery.sync(requester, run.connectionId);
        else await metadataSync?.refreshConnection?.(requester, run.connectionId);
        return reads.detail(requester, runId);
      }
      if (!isTerminal(run.state)) await engine.refreshRun(runId);
      await flushCheckpoint(runId);
      return reads.detail(requester, runId);
    },
    takeoverPreview: (requester, runId) => commands.takeoverPreview(requester, runId),
    async takeover(requester, runId, input) {
      await commands.takeover(requester, runId, input);
      if (input.local && input.intent === 'stop') {
        await engine.refreshRun(runId);
        await flushCheckpoint(runId);
      }
      pullReads.clearRunCaches(runId);
      return reads.detail(requester, runId);
    },
    async merge(requester, runId, input) {
      const run = visibleRun(requester, runId);
      if (run.syncMode === 'mirrored') throw new ApiFailure('RUN_MIRRORED');
      pullReads.clearRunCaches(runId);
      const outcome = await engine.mergeRun(requester.id, runId, input);
      await flushCheckpoint(runId);
      return { statusCode: outcome.status === 'merged' ? 200 : 202, detail: reads.detail(requester, runId) };
    },
    answerQuestion,
    decide: (owner, id, input, confirmOwner) => afterCommand(id, commands.decide(owner, id, input, confirmOwner)),
    act: (owner, id, input, confirmOwner) => afterCommand(id, commands.act(owner, id, input, confirmOwner)),
    stop: (owner, id) => afterCommand(id, commands.stop(owner, id)),
    defaults: (requester) => store.runDefaults(requester.id) ?? NO_DEFAULTS,
    saveDefaults(requester, defaults) {
      store.saveRunDefaults(requester.id, defaults);
      return store.runDefaults(requester.id) ?? NO_DEFAULTS;
    },
  };

  return {
    port,
    insightsSource,
    localCheckpointWriter,
    syncLocal: recovery?.sync,
    byocBridge,
    runNext: engine.runNext,
    advanceFinalizations: engine.advanceFinalizations,
    cancelRun: engine.cancelRun,
    recoverInterrupted: engine.recoverInterrupted,
    hydrateCosts: (
      signal: AbortSignal,
      signalScope: <T>(signal: AbortSignal, work: () => Promise<T>) => Promise<T>,
    ) =>
      hydrateCosts({
        store,
        access,
        signal,
        now,
        signalScope,
        onCostCaptured: (runId) => publishRunChange(runId, { urgent: false, stateChanged: false }),
      }),
    serializeRunForBranch: branchSync.serializeRunForBranch,
    enqueueStartupBackfill: branchSync.enqueueStartupBackfill,
    pendingTakeoverConnections: branchSync.pendingTakeoverConnections,
    markSnapshotSynced: (runId: string, blobSha: string, syncedVersion?: number) =>
      store.markSnapshotSynced(runId, blobSha, syncedVersion),
    hydrateRunSnapshot: branchSync.hydrateRemoteRunSnapshot,
    wouldStepDownOwnedRun: branchSync.wouldStepDownOwnedRun,
    runSyncMode: (runId: string): RunSyncMode | null => store.run(runId)?.syncMode ?? null,
    listWorkItemRuns: branchSync.listWorkItemRuns,
    issueRows(requester: Requester, connectionId: string): (row: IssueRowDto) => IssueRowDto {
      const connection = identity.repositoryContext(connectionId, requester);
      if (!connection) return (row) => row;
      const offered = capabilities.offered(requester, connectionId);
      const relate = reads.issueRuns(requester, connectionId, connection.repoId);
      return (row) => {
        const found = relate(row.key);
        const run = found?.run ?? (offered ? null : undefined);
        return {
          ...row,
          ...(run !== undefined && { run }),
          ...(found && { launch: { available: false, reasonCode: found.reasonCode } }),
        };
      };
    },
    operation: reads.operation,
    activeSessions: reads.activeSessions,
    statistics: reads.statistics,
    closeStreams(): void {
      activityBus.closeAllStreams();
    },
    async close(): Promise<void> {
      activityBus.closeAllStreams();
      await supervisor?.abortAll();
    },
  };
}

