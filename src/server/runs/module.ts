import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { ApiDto } from '../../shared/api/schemas.js';
import { runSnapshotPath } from '../../shared/artifacts.js';
import {
  parseRunBranchSnapshot,
  RUN_SNAPSHOT_MAX_ACTIVITY,
  RUN_SNAPSHOT_MAX_BYTES,
  type RunBranchSnapshot,
  type WorkItemBranchMetadata,
} from '../../shared/branch-metadata.js';
import type { PortalModules, Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import { createFactoryInstanceStore, type FactoryInstanceStore } from '../management/instance.js';
import type { TeamRunSettings } from '../management/settings.js';
import { createRunEffects } from '../persistence/run-effects.js';
import { createRunStore, type HydrateRunResult } from '../persistence/run-store.js';
import type { ArtifactGitHubService, PutMetadataBatchResult } from '../repositories/artifact-github.js';
import type { MetadataStore } from '../repositories/metadata-store.js';
import type { MetadataSyncService } from '../repositories/metadata-sync.js';
import { createRunAccess, type AccessIdentity, type RunAccessService } from './access.js';
import { createActivityEventBus, type ActivityEventBus, type ActivityStreamMessage } from './activity/bus.js';
import { createActivityIngest } from './activity/ingest.js';
import { createRunCapabilities, type CatalogModel, type RunConnection } from './capabilities.js';
import { createRunCommands, type RunTakeoverPort } from './commands.js';
import { createRunEngine } from './engine.js';
import type { GitProbeResult } from './factory-managed/git-exec.js';
import {
  createLocalSessionSupervisor,
  defaultMaxConcurrentLocalSessions,
  type LocalClientFactory,
  type LocalSessionSupervisor,
} from './factory-managed/local-sessions.js';
import type { VisualEvidenceUploader } from './factory-managed/visual-evidence.js';
import { createGitWorkspacePort, type GitWorkspacePort } from './factory-managed/workspace.js';
import { documentPaths } from './github-managed/documents.js';
import { baseSnapshotFor, fileIdFor, maxLiveFiles } from './pull-file.js';
import { hydrateCosts } from './hydrate-costs.js';
import { createInsightsReads } from './insights-reads.js';
import {
  createRunReads,
  parseActivityCategories,
  parseActivityMinLevel,
  toActivityEventDto,
} from './reads.js';
import { serializeRunSnapshot } from './snapshot-codec.js';
import { hydrateRunSnapshot } from './snapshot-hydrator.js';
import { isTerminal } from './states.js';
import { RunAccessLost, type AccessLostCode, type RunRecord, type RunState, type RunSyncMode } from './types.js';
import { recordRunStarted, recordRunTerminal } from '../telemetry/domain.js';

export interface RunsOptions { settings(): TeamRunSettings; workspacesRoot?: string }
export type RunMetadataSync = Pick<
  MetadataSyncService,
  'enqueueRunSnapshot' | 'recordCreatedWorkItem' | 'notifyWorkItemRunChanged'
> & Partial<Pick<MetadataSyncService, 'refreshConnection' | 'hydrateConnection'>>;
export type RunArtifactsPort = Pick<
  ArtifactGitHubService,
  | 'getBranchStatus'
  | 'inspectBranchWithDelta'
  | 'listMetadataTree'
  | 'readBlobBySha'
  | 'inspectFileCommitProvenance'
  | 'putMetadataBatch'
>;
type IssueRow = ApiDto<'issue'>['issue'];

const noDefaults: ApiDto<'runDefaults'> = {
  workMode: null, plannerModel: null, implementerModel: null, reviewerModel: null, mergerModel: null,
};

// Team runs for the portal: their routes, the engine the worker loop advances, and what other views read from runs.
export function createRuns(deps: {
  db: SQLite.Database; options: RunsOptions; fetcher: typeof fetch; cursorKey: Uint8Array;
  identity: AccessIdentity & {
    copilotAccounts(requester: Requester): ApiDto<'copilotAccounts'>;
    connections?(requester: Requester): ApiDto<'connections'>;
  };
  // Copilot's catalog, whose models are null while it can't list them.
  catalog?: (requester: Requester, accountId: string) => Promise<Pick<ApiDto<'copilotCatalog'>, 'models'>>;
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
  verifyOwnershipBeforeWrite?: (run: RunRecord, signal?: AbortSignal) => Promise<'owned' | 'stepped_down' | 'unverified'>;
  activityBus?: ActivityEventBus;
  now?: () => number;
}) {
  const { db, options, cursorKey, identity, catalog, artifacts, metadata, metadataSync, now = Date.now } = deps;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const factoryInstance = deps.instance ?? createFactoryInstanceStore(db, { now });
  const access = deps.access ?? createRunAccess({ identity, fetcher: deps.fetcher });
  const requestKey = createHmac('sha256', cursorKey).update('software-factory/run-requests/v1').digest();
  const activityBus = deps.activityBus ?? createActivityEventBus();
  const activityIngest = createActivityIngest({ store, bus: activityBus, now });
  const workspacesRoot = deps.workspacesRoot ?? options.workspacesRoot;
  const workspace = deps.workspace ?? (workspacesRoot ? createGitWorkspacePort({ workspacesRoot }) : undefined);
  const supervisor = deps.supervisor
    ?? (workspace
      ? createLocalSessionSupervisor({
        store,
        activityIngest,
        maxConcurrent: () => options.settings().factoryManagedMaxConcurrent ?? defaultMaxConcurrentLocalSessions,
        now,
        ...deps.localSessionOptions,
      })
      : undefined);
  const local = workspace && supervisor
    ? {
      workspace,
      supervisor,
      workspacesRoot: workspacesRoot ?? '',
      visualUploader: deps.visualUploader ?? null,
    }
    : undefined;

  let cancelInFlightRun = (_runId: string): void => {};

  function publishRunChange(
    runId: string,
    change: { urgent: boolean; initial?: boolean; stateChanged?: boolean; versionBumped?: boolean },
  ): void {
    const run = store.run(runId);
    if (!run || run.syncMode !== 'owned') return;
    if (change.initial) recordRunStarted(run.workMode);
    else if (change.stateChanged && isTerminal(run.state)) recordRunTerminal(run.state, run.workMode);
    const needsBump = !change.initial
      && (change.versionBumped === false || run.snapshotVersion <= run.syncedSnapshotVersion);
    const version = needsBump ? store.bumpSnapshotVersion(runId) : run.snapshotVersion;
    if (version <= 0) return;
    metadataSync?.enqueueRunSnapshot(run.connectionId, run.requesterId, run.id, version, {
      urgent: change.urgent,
    });
    if (change.initial || change.stateChanged) {
      metadataSync?.notifyWorkItemRunChanged(run.connectionId, run.requesterId, run.workItemKey);
    }
  }

  function serializeRunForBranch(runId: string): {
    repositoryPath: string;
    snapshot: RunBranchSnapshot;
    bytes: Buffer;
    snapshotVersion: number;
  } | null {
    const run = store.run(runId);
    if (!run || run.syncMode !== 'owned') return null;
    const pieces = store.pieces(runId);
    const rounds = pieces.flatMap((piece) => store.rounds(runId, piece.pieceId));
    const { snapshot, bytes } = serializeRunSnapshot({
      run,
      revisions: store.revisions(runId),
      pieces,
      closedPrs: store.closedPrs(runId),
      sessions: store.sessions(runId),
      rounds,
      costCheckpoints: store.costCheckpoints(runId),
      conflictStage: store.conflictStage(runId) ?? null,
      conflictAttempts: store.conflictAttempts(runId),
      effects: effects.all(runId),
      activity: store.activity(runId, RUN_SNAPSHOT_MAX_ACTIVITY),
      instance: factoryInstance.get(),
      now: now(),
    });
    return {
      repositoryPath: runSnapshotPath(run.id),
      snapshot,
      bytes,
      snapshotVersion: snapshot.snapshotVersion,
    };
  }

  function enqueueStartupBackfill(): number {
    if (!metadataSync) return 0;
    const pending = store.listRunsPendingBackfill();
    for (const row of pending) {
      metadataSync.enqueueRunSnapshot(row.connectionId, row.requesterId, row.id, row.snapshotVersion, {
        urgent: false,
      });
    }
    return pending.length;
  }

  function pendingTakeoverConnections(): Array<{ requesterId: string; connectionId: string }> {
    const seen = new Set<string>();
    const targets: Array<{ requesterId: string; connectionId: string }> = [];
    for (const intent of store.listTakeoverIntents()) {
      const run = store.run(intent.runId);
      if (!run) continue;
      const key = `${intent.requesterId}\0${run.connectionId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ requesterId: intent.requesterId, connectionId: run.connectionId });
    }
    return targets;
  }

  const parentWorkItemRunsStmt = db.prepare<[string, string], { id: string; state: RunState; created_at: number }>(
    'SELECT id, state, created_at FROM runs WHERE connection_id = ? AND work_item_key = ? ORDER BY created_at DESC, id ASC LIMIT 200',
  );
  const pieceWorkItemRunsStmt = db.prepare<[string, number, string], { id: string; state: RunState; created_at: number }>(`
    SELECT DISTINCT r.id, r.state, r.created_at
    FROM run_pieces p
    JOIN runs r ON r.id = p.run_id
    WHERE r.connection_id = ? AND p.issue_number = ? AND r.work_item_key <> ?
    ORDER BY r.created_at DESC, r.id ASC
    LIMIT 200
  `);

  function listWorkItemRuns(connectionId: string, workItemKey: string): WorkItemBranchMetadata['runs'] {
    const byId = new Map<string, { runId: string; relation: 'parent' | 'piece'; state: RunState; createdAt: number }>();
    for (const row of parentWorkItemRunsStmt.all(connectionId, workItemKey)) {
      byId.set(row.id, { runId: row.id, relation: 'parent', state: row.state, createdAt: row.created_at });
    }
    if (/^[1-9][0-9]*$/.test(workItemKey)) {
      const issueNumber = Number(workItemKey);
      if (Number.isSafeInteger(issueNumber)) {
        for (const row of pieceWorkItemRunsStmt.all(connectionId, issueNumber, workItemKey)) {
          if (!byId.has(row.id)) {
            byId.set(row.id, { runId: row.id, relation: 'piece', state: row.state, createdAt: row.created_at });
          }
        }
      }
    }
    return [...byId.values()]
      .sort((a, b) => b.createdAt - a.createdAt || a.runId.localeCompare(b.runId))
      .slice(0, 200)
      .map(({ runId, relation, state, createdAt }) => ({
        runId,
        relation,
        state,
        startedAt: new Date(createdAt).toISOString(),
      }));
  }

  function wouldStepDownOwnedRun(input: {
    snapshot: RunBranchSnapshot;
    connection: RunConnection;
    requesterId: string;
  }): boolean {
    const local = store.run(input.snapshot.runId);
    if (!local || local.syncMode !== 'owned') return false;
    if (
      local.repoId !== input.connection.repoId
      || local.requesterId !== input.requesterId
      || local.providerRepoId !== input.connection.repositoryId
    ) {
      return false;
    }
    const localInstanceId = factoryInstance.get().instanceId;
    return input.snapshot.ownership.epoch > local.ownershipEpoch
      && input.snapshot.ownership.deviceId !== localInstanceId;
  }

  function hydrateRemoteRunSnapshot(input: {
    snapshot: RunBranchSnapshot;
    blobSha: string;
    connection: RunConnection;
    requesterId: string;
    onSteppedDown?: (runId: string) => void;
  }): HydrateRunResult {
    return hydrateRunSnapshot({
      snapshot: input.snapshot,
      blobSha: input.blobSha,
      connection: input.connection,
      requesterId: input.requesterId,
      localInstanceId: factoryInstance.get().instanceId,
      store,
      activityIngest,
      onSteppedDown: (runId) => {
        cancelInFlightRun(runId);
        input.onSteppedDown?.(runId);
      },
      now,
    });
  }

  async function models(requester: Requester, accountId: string): Promise<CatalogModel[]> {
    const listed = catalog && (await catalog(requester, accountId)).models;
    if (!listed) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return listed.map(({ id, name, reasoning, policy }) => ({ id, name, supportedEfforts: reasoning, enabled: policy === 'enabled' }));
  }

  const capabilities = createRunCapabilities({
    settings: options.settings, access: identity.readGrant, copilotAccounts: identity.copilotAccounts, models,
    connection: (requester, connectionId) => identity.repositoryContext(connectionId, requester),
    portsFor: access.forRequester, defaults: (requester) => store.runDefaults(requester.id),
    activePieces: (repoId) => store.activePiecesIn(repoId),
    ...(deps.probeGit && { probeGit: deps.probeGit }),
    now,
  });
  const engine = createRunEngine({
    store, effects, access, requestKey, now, activityIngest,
    ...(local && { local }),
    offered: (run) => capabilities.offered({ id: run.requesterId }, run.connectionId, run.workMode),
    visualEvidenceEnabled: () => options.settings().visualEvidenceEnabled === true,
    onRunChanged: publishRunChange,
    ...(deps.verifyOwnershipBeforeWrite && { verifyOwnershipBeforeWrite: deps.verifyOwnershipBeforeWrite }),
    onPieceIssueFiled(run, issue) {
      if (run.syncMode !== 'owned' || !metadataSync) return;
      const requester: Requester = { id: run.requesterId };
      const connection = identity.repositoryContext(run.connectionId, requester);
      if (!connection) return;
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
  const takeoverPort: RunTakeoverPort | undefined = artifacts && {
    async readRemoteSnapshot(requester, run) {
      const current = artifacts.getBranchStatus(requester, run.connectionId);
      if (!current || current.state !== 'ready') return null;
      const delta = await artifacts.inspectBranchWithDelta(requester, run.connectionId);
      if (delta.status.state !== 'ready' || !delta.headSha) return null;
      if (delta.headChanged) {
        await metadataSync?.hydrateConnection?.(requester, run.connectionId, delta.headSha).catch(() => {});
        const refreshed = artifacts.getBranchStatus(requester, run.connectionId);
        if (!refreshed || refreshed.state !== 'ready') return null;
      }
      const path = runSnapshotPath(run.id);
      const entries = await artifacts.listMetadataTree(requester, run.connectionId, delta.headSha);
      const entry = entries.find((item) => item.repositoryPath === path);
      if (!entry) return null;
      const bytes = await artifacts.readBlobBySha(requester, run.connectionId, entry.blobSha, RUN_SNAPSHOT_MAX_BYTES);
      if (!bytes) return null;
      const snapshot = parseRunBranchSnapshot(bytes.toString('utf8'), {
        provider: 'github',
        repositoryId: run.providerRepoId,
        runId: run.id,
      });
      if (!snapshot) return null;
      return { snapshot, blobSha: entry.blobSha, headSha: delta.headSha };
    },
    async inspectProvenance(requester, run, commitSha) {
      const connection = identity.repositoryContext(run.connectionId, requester);
      if (!connection?.subject) {
        return { verified: false, reason: 'provider_error' };
      }
      const result = await artifacts.inspectFileCommitProvenance(
        requester,
        run.connectionId,
        runSnapshotPath(run.id),
        connection.subject,
        commitSha,
      );
      return { verified: result.verified, reason: result.reason };
    },
    async commitSnapshot(requester, run, { bytes, commitMessage, expectedHeadSha }) {
      const path = runSnapshotPath(run.id);
      let fastForwardedHeadSha: string | null = null;
      let result: PutMetadataBatchResult;
      try {
        result = await artifacts.putMetadataBatch(requester, run.connectionId, {
          files: [{ repositoryPath: path, bytes }],
          commitMessage,
          expectedHeadSha,
          upgradeManifestIfV1: true,
          onFastForward: async (delta) => {
            fastForwardedHeadSha = delta.newHeadSha;
            if (delta.changedPaths.includes(path)) {
              throw new ApiFailure('RUN_STATE_CHANGED');
            }
            return [{ repositoryPath: path, bytes }];
          },
        });
      } catch (error) {
        if (fastForwardedHeadSha === null && error instanceof ApiFailure && error.code === 'RUN_STATE_CHANGED') {
          fastForwardedHeadSha = artifacts.getBranchStatus(requester, run.connectionId)?.lastFactoryCommitSha ?? null;
        }
        throw error;
      } finally {
        if (fastForwardedHeadSha !== null) {
          // Hydrate the pre-commit fast-forwarded head so intervening remote changes step down
          // without self-hydrating our just-committed snapshot before store.claimTakeover() runs.
          await metadataSync?.hydrateConnection?.(requester, run.connectionId, fastForwardedHeadSha)
            .catch(() => {});
        }
      }
      const blobSha = result.blobs.find((item) => item.repositoryPath === path)?.blobSha
        ?? createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      return { commitSha: result.commitSha, blobSha };
    },
    validateAccount(requester, run, copilotAccountId) {
      const connection = identity.repositoryContext(run.connectionId, requester);
      if (!connection) throw new ApiFailure('NOT_FOUND');
      const grant = identity.readGrant(run.connectionId, requester);
      if (grant === 'denied') throw new ApiFailure('ACCESS_DENIED');
      if (grant === 'unverified') throw new ApiFailure('ACCESS_UNVERIFIED');
      const account = identity.copilotLaunchAccount(requester, copilotAccountId);
      if (!account) {
        const listed = identity.copilotAccounts(requester).items.find(({ id }) => id === copilotAccountId);
        throw new ApiFailure(listed?.state === 'needs_auth' ? 'COPILOT_REAUTH_REQUIRED' : 'TAKEOVER_UNAVAILABLE');
      }
      if (account.identityId !== connection.identityId) {
        throw new ApiFailure('COPILOT_REPO_IDENTITY_MISMATCH');
      }
      return { connectionGeneration: connection.generation };
    },
    hydrateRemote(requester, run, remote) {
      if (store.run(run.id)?.syncMode !== 'mirrored') return;
      const connection = identity.repositoryContext(run.connectionId, requester);
      if (!connection) return;
      hydrateRemoteRunSnapshot({
        snapshot: remote.snapshot,
        blobSha: remote.blobSha,
        connection,
        requesterId: requester.id,
      });
      metadata?.recordSyncedBlobs(run.connectionId, remote.headSha, [
        { repositoryPath: runSnapshotPath(run.id), blobSha: remote.blobSha },
      ]);
    },
    recordCommitted(run, { commitSha, blobSha, stateChanged }) {
      metadata?.recordSyncedBlobs(run.connectionId, commitSha, [
        { repositoryPath: runSnapshotPath(run.id), blobSha },
      ]);
      metadata?.cancelOutbox(run.connectionId, 'run', run.id);
      if (stateChanged) {
        metadataSync?.notifyWorkItemRunChanged(run.connectionId, run.requesterId, run.workItemKey);
      }
    },
  };

  const commands = createRunCommands({
    store, effects, capabilities, access: identity.readGrant, requestKey, instance: factoryInstance, activityIngest,
    ...(takeoverPort && { takeover: takeoverPort }),
    onRunChanged: publishRunChange,
    onRejected: (runId) => { void engine.cleanupWorkspace(runId); },
    now,
  });
  const reads = createRunReads({
    store, effects, access: identity.readGrant,
    ...(identity.connections && { connections: (requester) => identity.connections!(requester) }),
    cursorKey, now,
  });
  const insights = createInsightsReads({ store, cursorKey, access: identity.readGrant,
    connections: (requester) => identity.connections?.(requester) ?? { items: [] }, now });

  const maxLiveDocChars = 65_536;
  const maxCacheEntries = 64;
  const livePullTtlMs = 15_000;
  const clipDoc = (text: string | null) => text === null ? null : text.slice(0, maxLiveDocChars);

  type CachedFiles = { files: { path: string; previousPath: string | null }[]; complete: boolean };
  type CachedDocs = { plan: string | null; adr: string | null; planTruncated: boolean; adrTruncated: boolean };
  const filesBySha = new Map<string, CachedFiles>();
  const docsBySha = new Map<string, CachedDocs>();
  const livePullCache = new Map<string, { at: number; value: ApiDto<'runPull'> }>();

  // Distinguish a stale listed row from an arbitrary ID even after cache eviction. This never replaces live membership checks.
  const fileProofFor = (runId: string, number: number, baseSnapshot: string, fileId: string) =>
    createHmac('sha256', cursorKey).update('run-pull-file.').update(JSON.stringify([runId, number, baseSnapshot, fileId])).digest();

  function cacheSet<V>(map: Map<string, V>, key: string, value: V) {
    if (map.size >= maxCacheEntries) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  function invalidateLivePull(runId: string) {
    for (const key of livePullCache.keys()) if (key.includes(`:${runId}:`)) livePullCache.delete(key);
  }

  function clearRunCaches(runId: string) {
    invalidateLivePull(runId);
    for (const key of filesBySha.keys()) if (key.startsWith(`${runId}:`)) filesBySha.delete(key);
  }

  const pullAccessProblem: Record<AccessLostCode, ApiFailure['code']> = {
    REAUTH_REQUIRED: 'GRANT_REAUTH_REQUIRED',
    ACCESS_LOST: 'ACCESS_DENIED',
    ACCOUNT_CHANGED: 'ACCESS_UNVERIFIED',
    TARGET_GONE: 'NOT_FOUND',
    CONNECTION_REMOVED: 'NOT_FOUND',
    GENERATION_ADVANCED: 'ACCESS_UNVERIFIED',
  };

  async function openRepoPort(run: NonNullable<ReturnType<typeof store.run>>) {
    return access.openRepository ? await access.openRepository(run) : (await access.open(run)).github;
  }

  async function openForLivePull(run: NonNullable<ReturnType<typeof store.run>>) {
    try {
      try {
        return await openRepoPort(run);
      } catch (error) {
        if (error instanceof RunAccessLost && error.code === 'GENERATION_ADVANCED' && error.generation !== null) {
          return await openRepoPort({ ...run, connectionGeneration: error.generation });
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof RunAccessLost) throw new ApiFailure(pullAccessProblem[error.code]);
      throw error;
    }
  }

  function visibleRun(requester: Requester, runId: string) {
    const run = store.run(runId);
    if (!run || run.requesterId !== requester.id || identity.readGrant(run.connectionId, requester) === 'denied') {
      throw new ApiFailure('NOT_FOUND');
    }
    return run;
  }

  function checkedPullRun(requester: Requester, runId: string) {
    const run = visibleRun(requester, runId);
    const connection = identity.repositoryContext(run.connectionId, requester);
    if (!run.pull || !connection || connection.id !== run.connectionId || connection.repoId !== run.repoId ||
        connection.identityId !== run.identityId || connection.repositoryId !== run.providerRepoId ||
        connection.provider !== 'github') throw new ApiFailure('NOT_FOUND');
    if (identity.readGrant(run.connectionId, requester) !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
    return { run, number: run.pull.number, generation: connection.generation };
  }

  const port: NonNullable<PortalModules['runs']> = {
    options: capabilities.options,
    start: commands.start,
    // Where runs aren't offered, a connection still lists its requester's active runs, so they can be followed and stopped.
    list(requester, connectionId, query) {
      if (!capabilities.offered(requester, connectionId) &&
        store.runs(requester.id, { connectionId, active: true }, null, 1).length === 0) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      return reads.list(requester, connectionId, query);
    },
    overview: reads.overview,
    insights: insights.insights,
    insightsRuns: insights.insightsRuns,
    detail: reads.detail,
    activity: reads.activity,
    activityStream(requester, runId, query) {
      visibleRun(requester, runId);
      const minLevel = parseActivityMinLevel(query.minLevel);
      const categories = parseActivityCategories(query.categories);
      let cursor = Number(query.afterSeq ?? 0);
      const buffered: ActivityStreamMessage[] = [];
      let liveListener: ((msg: ActivityStreamMessage) => void) | null = null;
      let busUnsubscribed = false;

      const matchesLiveScope = (msg: ActivityStreamMessage): boolean => {
        if (msg.type === 'done') return true;
        const { event } = msg;
        if (query.sessionId !== undefined && event.sessionRowId !== query.sessionId) return false;
        if (query.pieceId !== undefined && event.pieceId !== query.pieceId) return false;
        return true;
      };

      // Subscribe BEFORE querying SQLite so zero live events or `done` signals can slip past the replay boundary.
      const unsubBus = activityBus.subscribe(runId, (msg) => {
        if (busUnsubscribed) return;
        if (!matchesLiveScope(msg)) return;
        if (liveListener) {
          liveListener(msg);
        } else {
          buffered.push(msg);
        }
      });

      const releaseBus = (): void => {
        if (busUnsubscribed) return;
        busUnsubscribed = true;
        liveListener = null;
        buffered.length = 0;
        unsubBus();
      };

      const readPage = (): ApiDto<'runActivityEvent'>[] => {
        const page = store.activityEvents(runId, {
          minLevel,
          ...(categories !== undefined ? { categories } : {}),
          ...(query.sessionId !== undefined ? { sessionRowId: query.sessionId } : {}),
          ...(query.pieceId !== undefined ? { pieceId: query.pieceId } : {}),
          afterSeq: cursor,
          limit: 500,
        });
        const dtos = page.map(toActivityEventDto);
        const last = page.at(-1);
        if (last) cursor = last.seq;
        return dtos;
      };

      const firstPage = readPage();
      let hasMorePages = firstPage.length === 500;

      function* replayMore(): Iterable<ApiDto<'runActivityEvent'>[]> {
        while (hasMorePages) {
          const nextPage = readPage();
          if (nextPage.length === 0) {
            hasMorePages = false;
            break;
          }
          yield nextPage;
          if (nextPage.length < 500) {
            hasMorePages = false;
            break;
          }
        }
      }

      const latestRun = store.run(runId);
      const finalized = latestRun !== undefined && latestRun.activityFinalizedAt !== null;
      const terminalAndFinalized = latestRun !== undefined && isTerminal(latestRun.state) && finalized;
      const canStream = latestRun !== undefined && !terminalAndFinalized;
      const terminalState = terminalAndFinalized ? latestRun.state : null;
      if (!canStream) {
        releaseBus();
      }

      return {
        initial: firstPage,
        replayMore,
        countsSnapshot: () => store.activityLevelCountsSnapshot(runId, {
          ...(query.sessionId !== undefined ? { sessionRowId: query.sessionId } : {}),
          ...(query.pieceId !== undefined ? { pieceId: query.pieceId } : {}),
        }),
        live: canStream,
        finalized,
        terminalState,
        isAuthorized() {
          const current = store.run(runId);
          return (
            current !== undefined &&
            current.requesterId === requester.id &&
            identity.readGrant(current.connectionId, requester) !== 'denied'
          );
        },
        subscribe(listener) {
          if (busUnsubscribed) return () => {};
          liveListener = listener;
          const pending = buffered.splice(0, buffered.length);
          for (const msg of pending) {
            if (busUnsubscribed) break;
            listener(msg);
          }
          return releaseBus;
        },
        trackStream: (close) => activityBus.trackStream(() => {
          releaseBus();
          close();
        }),
        dispose: releaseBus,
      };
    },
    async pull(requester, runId) {
      const run = visibleRun(requester, runId);
      if (run.pull === null) return { pull: null };
      const storedPlanSha = store.revisions(runId).at(-1)?.headSha ?? '';
      const cacheKey = `${requester.id}:${runId}:${run.connectionGeneration}:${storedPlanSha}`;
      const cached = livePullCache.get(cacheKey);
      if (cached && now() - cached.at < livePullTtlMs) return cached.value;
      const github = await openForLivePull(run);
      const live = await github.pull(run.pull.number);
      if (live === null) return { pull: null };
      const paths = documentPaths(run.parentIssueNumber);
      // Read plan preview documents at the stored revision's SHA so the preview matches what Approve launches.
      const planSha = storedPlanSha || live.headSha;
      const filesKey = `${runId}:${live.number}:${live.baseRef}:${live.baseSha}:${live.headSha}`;
      const docsKey = `${runId}:${planSha}`;
      const cachedFiles = filesBySha.get(filesKey);
      const cachedDocs = docsBySha.get(docsKey);
      const [fileListing, checkRuns, statuses, docs] = await Promise.all([
        cachedFiles ? Promise.resolve(cachedFiles) : github.pullFiles(live.number).then((listing) => {
          cacheSet(filesBySha, filesKey, listing);
          return listing;
        }),
        github.checkRuns(live.headSha),
        github.statuses(live.headSha),
        cachedDocs ? Promise.resolve(cachedDocs) : Promise.all([
          github.fileAt(paths.plan, planSha),
          github.fileAt(paths.adr, planSha),
        ]).then(([planDoc, adrDoc]) => {
          const pair: CachedDocs = {
            plan: clipDoc(planDoc),
            adr: clipDoc(adrDoc),
            planTruncated: planDoc !== null && planDoc.length > maxLiveDocChars,
            adrTruncated: adrDoc !== null && adrDoc.length > maxLiveDocChars,
          };
          cacheSet(docsBySha, docsKey, pair);
          return pair;
        }),
      ]);
      const items = [
        ...checkRuns.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion, url: c.url })),
        ...statuses.map((s) => ({
          name: s.context,
          status: s.state === 'pending' ? 'in_progress' : 'completed',
          conclusion: s.state === 'pending' ? null : s.state === 'success' ? 'success' : 'failure',
          url: s.url,
        })),
      ];
      let passed = 0;
      let failed = 0;
      let pending = 0;
      for (const item of items) {
        if (item.status !== 'completed') pending += 1;
        else if (item.conclusion === 'success') passed += 1;
        else if (item.conclusion !== 'neutral' && item.conclusion !== 'skipped') failed += 1;
      }
      const baseSnapshot = live.baseSha && baseSnapshotFor(live);
      const value: ApiDto<'runPull'> = {
        pull: {
          number: live.number,
          url: live.url,
          title: live.title ?? `Pull request #${live.number}`,
          state: live.state,
          draft: live.draft,
          merged: live.merged,
          mergeable: live.mergeable ?? null,
          mergeableState: live.mergeableState ?? null,
          headRef: live.headRef,
          baseRef: live.baseRef,
          ...(baseSnapshot && { baseSnapshot }),
          headSha: live.headSha,
          additions: live.additions ?? null,
          deletions: live.deletions ?? null,
          changedFiles: live.changedFiles ?? fileListing.files.length,
          files: fileListing.files.slice(0, maxLiveFiles).map(({ path, previousPath }) => {
            const row = { path, previousPath };
            if (!baseSnapshot || live.headRepoId !== run.providerRepoId || live.number !== run.pull?.number) return row;
            const fileId = fileIdFor(live, row);
            return { ...row, fileId, fileProof: fileProofFor(runId, live.number, baseSnapshot, fileId).toString('hex') };
          }),
          filesComplete: fileListing.complete && fileListing.files.length <= maxLiveFiles,
          checks: { passed, failed, pending, total: items.length, items },
          documents: docs,
        },
      };
      cacheSet(livePullCache, cacheKey, { at: now(), value });
      return value;
    },
    async pullFile(requester, runId, { headSha, baseSnapshot, fileId, fileProof }) {
      const { run, number, generation } = checkedPullRun(requester, runId);
      const expected = fileProofFor(runId, number, baseSnapshot, fileId);
      const given = Buffer.from(fileProof, 'hex');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new ApiFailure('NOT_FOUND');
      const github = await openForLivePull(run);
      const changed = () => {
        invalidateLivePull(runId);
        return new ApiFailure('SNAPSHOT_CHANGED');
      };
      const readRevision = async () => {
        const live = await github.pull(number);
        const current = checkedPullRun(requester, runId);
        if (!live || live.number !== number || live.headRepoId !== run.providerRepoId ||
            current.run.connectionId !== run.connectionId || current.run.identityId !== run.identityId ||
            current.run.repoId !== run.repoId) throw new ApiFailure('NOT_FOUND');
        if (current.number !== number || current.generation !== generation ||
            !live.baseSha || live.headSha !== headSha || baseSnapshotFor(live) !== baseSnapshot) throw changed();
        return live;
      };
      const before = await readRevision();
      let evidence: ApiDto<'runPullFile'>;
      try {
        evidence = await github.previewPullFile(before, fileId);
      } catch (error) {
        // The provider lists files by PR number, so a new revision can remove the selected path.
        if (error instanceof ApiFailure && error.code === 'NOT_FOUND') await readRevision();
        throw error;
      }
      await readRevision();
      if (evidence.headSha !== headSha || evidence.fileId !== fileId) throw changed();
      return evidence;
    },
    async refresh(requester, runId) {
      const run = visibleRun(requester, runId);
      clearRunCaches(runId);
      if (run.syncMode === 'mirrored') {
        await metadataSync?.refreshConnection?.(requester, run.connectionId);
        return reads.detail(requester, runId);
      }
      if (!isTerminal(run.state)) await engine.refreshRun(runId);
      return reads.detail(requester, runId);
    },
    takeoverPreview: (requester, runId) => commands.takeoverPreview(requester, runId),
    async takeover(requester, runId, input) {
      await commands.takeover(requester, runId, input);
      clearRunCaches(runId);
      return reads.detail(requester, runId);
    },
    async merge(requester, runId, input) {
      const run = visibleRun(requester, runId);
      if (run.syncMode === 'mirrored') throw new ApiFailure('RUN_MIRRORED');
      clearRunCaches(runId);
      const outcome = await engine.mergeRun(requester.id, runId, input);
      return { statusCode: outcome.status === 'merged' ? 200 : 202, detail: reads.detail(requester, runId) };
    },
    decide: commands.decide,
    act: commands.act,
    stop: commands.stop,
    defaults: (requester) => store.runDefaults(requester.id) ?? noDefaults,
    saveDefaults(requester, defaults) {
      store.saveRunDefaults(requester.id, defaults);
      return store.runDefaults(requester.id) ?? noDefaults;
    },
  };

  return {
    port,
    runNext: engine.runNext,
    advanceFinalizations: engine.advanceFinalizations,
    cancelRun: engine.cancelRun,
    recoverInterrupted: engine.recoverInterrupted,
    hydrateCosts: (signal: AbortSignal, signalScope: <T>(signal: AbortSignal, work: () => Promise<T>) => Promise<T>) =>
      hydrateCosts({
        store,
        access,
        signal,
        now,
        signalScope,
        onCostCaptured: (runId) => publishRunChange(runId, { urgent: false, stateChanged: false }),
      }),
    serializeRunForBranch,
    enqueueStartupBackfill,
    pendingTakeoverConnections,
    markSnapshotSynced: (runId: string, blobSha: string, syncedVersion?: number) =>
      store.markSnapshotSynced(runId, blobSha, syncedVersion),
    hydrateRunSnapshot: hydrateRemoteRunSnapshot,
    wouldStepDownOwnedRun,
    runSyncMode: (runId: string): RunSyncMode | null => store.run(runId)?.syncMode ?? null,
    listWorkItemRuns,
    // Names each issue's nonterminal run and keeps Start run from an issue that has one or is a piece of one. An issue says
    // `run: null` only where runs are offered on the connection, so the portal offers Start run only there.
    issueRows(requester: Requester, connectionId: string): (row: IssueRow) => IssueRow {
      const connection = identity.repositoryContext(connectionId, requester);
      if (!connection) return (row) => row;
      const offered = capabilities.offered(requester, connectionId);
      const relate = reads.issueRuns(requester, connectionId, connection.repoId);
      return (row) => {
        const found = relate(row.key);
        const run = found?.run ?? (offered ? null : undefined);
        return { ...row, ...(run !== undefined && { run }), ...(found && { launch: { available: false, reasonCode: found.reasonCode } }) };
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
