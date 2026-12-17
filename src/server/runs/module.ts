import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { ApiDto } from '../../shared/api/schemas.js';
import { runSnapshotPath } from '../../shared/slices/artifacts/manifest.js';
import {
  parseRunBranchSnapshot,
  RUN_SNAPSHOT_MAX_ACTIVITY,
  RUN_SNAPSHOT_MAX_BYTES,
  type RunBranchSnapshot,
  type WorkItemBranchMetadata,
} from '../../shared/slices/artifacts/branch-metadata.js';
import {
  TokenBrokerError,
  type ByocLeaseRecord,
  type ByocModule,
  type ByocRunPorts,
  type ReservePushBranchInput,
  type ValidatedLease,
} from '../slices/runners/module.js';
import type { PortalModules, Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../core/http/problems.js';
import type { LoadoutStore, RunLoadoutStore } from '../slices/loadouts/module.js';
import type { McpGateway, ToolAuditEntry, ToolChangeDiff } from '../slices/mcp-gateway/module.js';
import { createFactoryInstanceStore, type FactoryInstanceStore } from '../slices/settings/instance.js';
import type { TeamRunSettings } from '../slices/settings/types.js';
import { createRunEffects } from '../slices/runs/store/run-effects.js';
import { createRunStore } from '../slices/runs/store/store.js';
import type {
  ArtifactGitHubService,
  MetadataStore,
  MetadataSyncService,
  PutMetadataBatchResult,
} from '../slices/artifacts/module.js';
import { createRunAccess, type AccessIdentity, type RunAccessService } from '../slices/runs/access.js';
import { createActivityEventBus, type ActivityEventBus, type ActivityStreamMessage } from '../slices/runs/activity/bus.js';
import { createActivityIngest } from '../slices/runs/activity/ingest.js';
import { createSdkEventNormalizer, type SdkEventNormalizer } from '../slices/runs/activity/normalize.js';
import type { ActivityCategory, ActivityLevel, ActivityStatus } from '../slices/runs/activity/types.js';
import { byocBranchName, type ByocRuntimePort } from '../slices/runs/runtimes/byoc/context.js';
import { createRunCapabilities, type CatalogModel, type RunConnection } from '../slices/runs/capabilities.js';
import { createRunCommands, type RunTakeoverPort } from './commands.js';
import { captureCost, costObservationMarker } from '../slices/runs/costs.js';
import { createRunEngine, type ByocEngineDeps } from '../slices/runs/engine/engine.js';
import type { GitProbeResult } from '../slices/runs/runtimes/factory-managed/git-exec.js';
import {
  createLocalSessionSupervisor,
  defaultMaxConcurrentLocalSessions,
  type LocalClientFactory,
  type LocalSessionSupervisor,
} from '../slices/runs/runtimes/factory-managed/sessions/supervisor.js';
import type { VisualEvidenceUploader } from '../slices/runs/runtimes/factory-managed/visual-evidence.js';
import { createGitWorkspacePort, type GitWorkspacePort } from '../slices/runs/runtimes/factory-managed/workspace/workspace.js';
import { documentPaths } from '../slices/runs/runtimes/github-managed/documents.js';
import { baseSnapshotFor, fileIdFor, maxLiveFiles } from '../slices/runs/pull-file.js';
import { hydrateCosts } from '../slices/runs/hydrate-costs.js';
import { createInsightsReads } from './insights-reads.js';
import {
  createRunReads,
  parseActivityCategories,
  parseActivityMinLevel,
  toActivityEventDto,
  toByocQuestionDto,
} from './reads.js';
import { serializeRunSnapshot } from '../slices/runs/snapshot-codec.js';
import { hydrateRunSnapshot, type HydrateRunBlobResult } from '../slices/runs/snapshot-hydrator.js';
import { isTerminal } from '../slices/runs/states.js';
import {
  RunAccessLost,
  runStates,
  type AccessLostCode,
  type AgentTaskState,
  type LocalSessionEventKind,
  type LocalTurnStatus,
  type RunRecord,
  type RunState,
  type RunSyncMode,
} from '../slices/runs/types.js';
import { recordRunStarted, recordRunTerminal } from '../core/telemetry/domain.js';

export interface RunsByocBridge {
  isRunActive(runId: string): boolean;
  verifyRepositoryAccess(lease: ValidatedLease): void;
  reservePushBranch(input: ReservePushBranchInput): void;
  runPorts: ByocRunPorts;
  onToolChanged(runId: string, serverName: string, diff: ToolChangeDiff): void;
  onToolActivity(entry: ToolAuditEntry): void;
}

export interface RunsByocDeps {
  byoc: () => ByocModule | undefined;
  mcpGateway?: () => Pick<McpGateway, 'closeForRun'> | undefined;
  loadouts?: Pick<LoadoutStore, 'preview'>;
  runLoadouts?: Pick<RunLoadoutStore, 'pinForRun' | 'getDigest'>;
  onBridgeReady?: (bridge: RunsByocBridge) => void;
}

export interface RunsOptions {
  settings(): TeamRunSettings;
  workspacesRoot?: string;
  byoc?: RunsByocDeps;
}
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

  const byocDeps = options.byoc;
  const liveRunStates: readonly RunState[] = runStates.filter((state) => !isTerminal(state) && state !== 'stopping');

  function leaseTurnStatus(state: ByocLeaseRecord['state']): LocalTurnStatus {
    switch (state) {
      case 'queued':
      case 'offered':
        return 'queued';
      case 'active':
      case 'waiting_owner':
      case 'lapsed':
        return 'running';
      case 'completed':
        return 'completed';
      case 'revoked':
        return 'aborted';
      default:
        return 'failed';
    }
  }

  function leaseProviderState(state: ByocLeaseRecord['state']): AgentTaskState {
    switch (state) {
      case 'queued':
      case 'offered':
        return 'queued';
      case 'active':
      case 'lapsed':
        return 'in_progress';
      case 'waiting_owner':
        return 'waiting_for_user';
      case 'completed':
        return 'completed';
      case 'revoked':
        return 'cancelled';
      default:
        return 'failed';
    }
  }

  const MAX_BYOC_NORMALIZERS = 256;
  const byocNormalizers = new Map<string, SdkEventNormalizer>();
  let byocSyntheticCounter = 0;

  function getByocNormalizer(runId: string, sessionRowId: string, pieceId: string | null): SdkEventNormalizer {
    const key = `${runId}:${sessionRowId}:${pieceId ?? ''}`;
    const existing = byocNormalizers.get(key);
    if (existing !== undefined) {
      byocNormalizers.delete(key);
      byocNormalizers.set(key, existing);
      return existing;
    }
    const created = createSdkEventNormalizer({
      runId,
      sessionRowId,
      pieceId,
      runtimeSource: 'byoc',
      now,
    });
    byocNormalizers.set(key, created);
    if (byocNormalizers.size > MAX_BYOC_NORMALIZERS) {
      const oldest = byocNormalizers.keys().next().value as string | undefined;
      if (oldest !== undefined) byocNormalizers.delete(oldest);
    }
    return created;
  }

  function flushByocNormalizer(runId: string, sessionRowId: string): void {
    const prefix = `${runId}:${sessionRowId}:`;
    for (const [key, normalizer] of [...byocNormalizers]) {
      if (!key.startsWith(prefix)) continue;
      byocNormalizers.delete(key);
      for (const item of normalizer.flush()) {
        activityIngest.record(item);
      }
    }
  }

  function mapSyntheticByocKind(
    kind: LocalSessionEventKind,
    payload: Record<string, unknown>,
  ): { sdkType: string; category: ActivityCategory; level: ActivityLevel; status: ActivityStatus } {
    switch (kind) {
      case 'error':
        return { sdkType: 'byoc.error', category: 'error', level: 1, status: 'failed' };
      case 'truncated':
        return { sdkType: 'byoc.truncated', category: 'context', level: 2, status: 'info' };
      case 'retry':
        return { sdkType: 'byoc.retry', category: 'lifecycle', level: 2, status: 'running' };
      case 'permission':
        return { sdkType: 'byoc.permission', category: 'permission', level: 3, status: 'info' };
      case 'prompt':
        return { sdkType: 'byoc.prompt', category: 'message', level: 3, status: 'info' };
      case 'assistant_message':
        return { sdkType: 'byoc.assistant_message', category: 'message', level: 3, status: 'info' };
      case 'tool_start':
        return { sdkType: 'byoc.tool_start', category: 'tool', level: 3, status: 'running' };
      case 'tool_result':
        return {
          sdkType: 'byoc.tool_result',
          category: 'tool',
          level: 3,
          status: payload['outcome'] === 'ok' ? 'succeeded' : 'failed',
        };
      case 'usage':
        return { sdkType: 'byoc.usage', category: 'usage', level: 4, status: 'info' };
      default:
        return {
          sdkType: payload['toolName'] === 'report_finding' ? 'supervisor.status' : 'byoc.status',
          category: 'lifecycle',
          level: 3,
          status: 'info',
        };
    }
  }

  function syntheticByocTitle(sdkType: string, payload: Record<string, unknown>): string {
    for (const field of ['summary', 'message', 'text', 'tool'] as const) {
      const value = payload[field];
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim();
      }
    }
    return sdkType;
  }

  function appendByocSyntheticActivity(
    runId: string,
    sessionRowId: string,
    kind: LocalSessionEventKind,
    payload: Record<string, unknown>,
    occurredAt = now(),
    sourceVersion?: string,
  ): void {
    if (!store.run(runId)) return;
    const session = store.sessions(runId).find((item) => item.id === sessionRowId);
    const pieceId = session?.pieceId ?? null;
    const mapped = mapSyntheticByocKind(kind, payload);
    const eventId = sourceVersion ?? `byoc:${sessionRowId}:${mapped.sdkType}:${occurredAt}:${++byocSyntheticCounter}`;
    activityIngest.record({
      runId,
      pieceId,
      sessionRowId,
      runtimeSource: 'byoc',
      eventId,
      ...(sourceVersion !== undefined ? { sourceVersion } : {}),
      parentEventId: null,
      sdkType: mapped.sdkType,
      category: mapped.category,
      level: mapped.level,
      status: mapped.status,
      title: syntheticByocTitle(mapped.sdkType, payload),
      payload,
      occurredAt,
    });
  }

  const byocBridge: RunsByocBridge = {
    isRunActive(runId: string): boolean {
      const run = store.run(runId);
      return run !== undefined && run.syncMode === 'owned' && !isTerminal(run.state) && run.state !== 'stopping';
    },
    verifyRepositoryAccess(lease: ValidatedLease): void {
      const run = store.run(lease.runId);
      if (!run || run.workMode !== 'byoc' || run.syncMode !== 'owned' || isTerminal(run.state) || run.state === 'stopping') {
        throw new TokenBrokerError('PROVIDER_ERROR', 'BYOC run is no longer active.');
      }
      const requester: Requester = { id: run.requesterId };
      const connection = identity.repositoryContext(run.connectionId, requester);
      if (!connection || identity.readGrant(run.connectionId, requester) === 'denied') {
        throw new TokenBrokerError('PROVIDER_ERROR', 'Repository connection is unavailable.');
      }
    },
    reservePushBranch(input: ReservePushBranchInput): void {
      const run = store.run(input.runId);
      if (!run || run.workMode !== 'byoc') return;
      const subject = `push:${input.branch}:${input.headSha}`;
      const existing = effects.find(run.id, 'push_branch', subject);
      if (existing?.state === 'confirmed') return;
      if (existing?.state === 'uncertain' || existing?.state === 'failed') {
        throw new TokenBrokerError(
          'PROVIDER_ERROR',
          'Push branch effect is unsettled and cannot be retried blindly.',
        );
      }
      const lease = byocDeps?.byoc()?.getLease?.(input.leaseId);
      const session = lease
        ? store.sessions(run.id).find((item) => item.id === lease.sessionRowId)
        : undefined;
      const reserved = effects.reserve({
        runId: run.id,
        pieceId: session?.pieceId ?? null,
        kind: 'push_branch',
        subject,
        generation: run.connectionGeneration,
      });
      if (reserved.state === 'reserved') {
        effects.begin(reserved.id);
      }
    },
    runPorts: {
      isRunActive(runId: string): boolean {
        return byocBridge.isRunActive(runId);
      },
      getRunContext(runId, sessionRowId, role) {
        const run = store.run(runId);
        if (!run) return null;
        const session = store.sessions(runId).find((item) => item.id === sessionRowId);
        const piece = session?.pieceId
          ? store.pieces(runId).find((item) => item.pieceId === session.pieceId)
          : undefined;
        const approved = store.revisions(runId).find((rev) => rev.decision === 'approve');
        return {
          runId: run.id,
          workItemKey: run.workItemKey,
          parentIssueNumber: run.parentIssueNumber,
          title: run.title,
          repository: `${run.repoOwner}/${run.repoName}`,
          defaultBranch: run.defaultBranch,
          branchName: byocBranchName(run.parentIssueNumber, run.id),
          role,
          state: run.state,
          ...(run.pull ? { pull: { number: run.pull.number, url: run.pull.url, headSha: run.pull.headSha } } : {}),
          ...(approved ? { planSummary: approved.plan.summary } : {}),
          ...(piece ? { piece: { id: piece.pieceId, title: piece.title, state: piece.state, scope: piece.scope } } : {}),
        };
      },
      recordProgress(runId, sessionRowId, status) {
        const session = store.sessions(runId).find((item) => item.id === sessionRowId);
        store.addActivity(runId, 'note', status, session?.pieceId ?? null);
        appendByocSyntheticActivity(runId, sessionRowId, 'status', { summary: status });
        publishRunChange(runId, { urgent: false, stateChanged: false });
      },
      recordFinding(runId, sessionRowId, finding) {
        const session = store.sessions(runId).find((item) => item.id === sessionRowId);
        const label = `Finding (${finding.path}): ${finding.summary}`;
        store.addActivity(runId, 'note', label, session?.pieceId ?? null);
        appendByocSyntheticActivity(runId, sessionRowId, 'status', {
          toolName: 'report_finding',
          summary: label,
          path: finding.path,
          ...(finding.severity ? { severity: finding.severity } : {}),
          ...(finding.line !== undefined ? { line: finding.line } : {}),
        });
        publishRunChange(runId, { urgent: false, stateChanged: false });
      },
      runInTransaction(fn) {
        return store.atomic(fn);
      },
      appendSessionEvent(input) {
        if (!store.run(input.runId)) return;
        const sourceVersion = `byoc:${input.sessionRowId}:${input.seq}`;
        const sdkType = input.sdkType?.trim();
        if (sdkType) {
          const session = store.sessions(input.runId).find((item) => item.id === input.sessionRowId);
          const normalizer = getByocNormalizer(input.runId, input.sessionRowId, session?.pieceId ?? null);
          const rawEvent = {
            type: sdkType,
            ...(input.eventId !== undefined ? { id: input.eventId } : {}),
            ...(input.parentEventId !== undefined ? { parentId: input.parentEventId } : {}),
            timestamp: new Date(input.occurredAt).toISOString(),
            data: input.payload,
          };
          const normalized = normalizer.ingest(rawEvent);
          const items = normalized.length > 0 ? normalized : normalizer.flush();
          for (let idx = 0; idx < items.length; idx += 1) {
            const item = items[idx]!;
            const itemVersion = items.length === 1 ? sourceVersion : `${sourceVersion}:${idx}`;
            activityIngest.record({ ...item, sourceVersion: itemVersion });
          }
          return;
        }
        appendByocSyntheticActivity(
          input.runId,
          input.sessionRowId,
          input.kind,
          input.payload,
          input.occurredAt,
          sourceVersion,
        );
      },
      recordUsage(input) {
        const session = store.sessions(input.runId).find((item) => item.id === input.sessionRowId);
        if (!session) return;
        const usage = { aiCredits: input.aiCredits, premiumRequests: input.premiumRequests };
        store.atomic(() => {
          const sourceId = session.sessionId ?? session.id;
          if (session.sessionId !== sourceId) {
            store.updateSession(session.id, { sessionId: sourceId });
          }
          captureCost(
            store,
            { ...session, sessionId: sourceId },
            input.source,
            sourceId,
            usage,
            costObservationMarker(store, input.runId, now()),
          );
          store.updateSession(session.id, {
            usageSource: input.source,
            usage,
            observedAt: now(),
          });
        });
        publishRunChange(input.runId, { urgent: false, stateChanged: false });
      },
      confirmPush(input) {
        const run = store.run(input.runId);
        if (!run || run.workMode !== 'byoc') return;
        const subject = `push:${input.branch}:${input.headSha}`;
        const session = store.sessions(run.id).find((item) => item.id === input.sessionRowId);
        store.atomic(() => {
          const effect = effects.reserve({
            runId: run.id,
            pieceId: session?.pieceId ?? null,
            kind: 'push_branch',
            subject,
            generation: run.connectionGeneration,
          });
          if (effect.state === 'reserved') effects.begin(effect.id);
          if (effect.state !== 'confirmed') {
            effects.confirm(effect.id, input.headSha);
            store.addActivity(run.id, 'effect', 'Pushed the run branch', session?.pieceId ?? null);
          }
          if (store.localTurn(input.sessionRowId)) {
            store.updateLocalTurn(input.sessionRowId, { resultSha: input.headSha, heartbeatAt: now() });
          }
          if (session) {
            store.updateSession(session.id, { observedAt: now() });
          }
          store.schedule(run.id, now());
        });
        publishRunChange(run.id, { urgent: true, stateChanged: false });
      },
      onLeaseChanged(lease) {
        const run = store.run(lease.runId);
        if (!run) return;
        const at = now();
        const turnStatus = leaseTurnStatus(lease.state);
        const providerState = leaseProviderState(lease.state);
        const isEnded = lease.state === 'completed' || lease.state === 'failed' || lease.state === 'revoked';
        store.atomic(() => {
          const turn = store.localTurn(lease.sessionRowId);
          if (turn) {
            store.updateLocalTurn(lease.sessionRowId, {
              status: turnStatus,
              ...(lease.resultSha !== null && { resultSha: lease.resultSha }),
              ...(lease.errorCode !== null && { errorCode: lease.errorCode }),
              ...(lease.errorCategory !== null && { failureCategory: lease.errorCategory }),
              ...(lease.errorNote !== null && { errorNote: lease.errorNote }),
              ...(lease.acceptedAt !== null && turn.startedAt === null && { startedAt: lease.acceptedAt }),
              ...(isEnded && { endedAt: lease.endedAt ?? at }),
              heartbeatAt: at,
            });
          }
          const session = store.sessions(lease.runId).find((item) => item.id === lease.sessionRowId);
          if (session) {
            store.updateSession(session.id, {
              providerState,
              observedAt: at,
              ...(isEnded && { turnEndedAt: lease.endedAt ?? at }),
            });
          }
          if (isEnded || lease.state === 'waiting_owner') {
            store.schedule(lease.runId, at);
          }
        });
        if (isEnded) {
          flushByocNormalizer(lease.runId, lease.sessionRowId);
        }
        publishRunChange(lease.runId, { urgent: isEnded || lease.state === 'waiting_owner', stateChanged: false });
      },
      onRunnerLost(runId) {
        let transitioned = false;
        store.atomic(() => {
          const run = store.run(runId);
          if (!run || run.workMode !== 'byoc') return;
          transitioned = store.transition(runId, liveRunStates, 'needs_recovery', {
            attentionCode: 'RUNNER_LOST',
            attentionNote: 'The paired runner went offline before completing the active lease. Recheck once a runner is online to resume or rebind.',
          });
          if (transitioned) {
            store.addActivity(runId, 'note', 'Paired runner lost while lease was active');
          }
        });
        if (transitioned) publishRunChange(runId, { urgent: true, stateChanged: true, versionBumped: true });
      },
      onQuestionAsked(question) {
        const session = store.sessions(question.runId).find((item) => item.id === question.sessionRowId);
        store.addActivity(question.runId, 'note', 'Agent asked the owner a question', session?.pieceId ?? null);
        appendByocSyntheticActivity(question.runId, question.sessionRowId, 'status', {
          summary: 'Waiting for owner answer',
          questionId: question.id,
        }, question.createdAt);
        publishRunChange(question.runId, { urgent: true, stateChanged: false });
      },
    },
    onToolChanged(runId, serverName) {
      if (!store.run(runId)) return;
      store.addActivity(runId, 'note', `MCP tool definition changed on ${serverName}; tool call refused`);
      publishRunChange(runId, { urgent: true, stateChanged: false });
    },
    onToolActivity(entry) {
      appendByocSyntheticActivity(entry.runId, entry.sessionRowId, 'tool_result', {
        tool: entry.toolName,
        outcome: entry.outcome,
        ...(entry.errorCode !== null ? { errorCode: entry.errorCode } : {}),
        durationMs: entry.durationMs,
      }, entry.occurredAt);
    },
  };
  byocDeps?.onBridgeReady?.(byocBridge);

  const byocRuntimeAdapter: ByocRuntimePort | undefined = byocDeps
    ? {
      enqueueLease(input) {
        const mod = byocDeps.byoc();
        if (!mod) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        return mod.enqueueLease(input);
      },
      getActiveLeaseForSession(sessionRowId) {
        return byocDeps.byoc()?.getActiveLeaseForSession(sessionRowId) ?? null;
      },
      async revokeRunLeases(runId, reason) {
        const mod = byocDeps.byoc();
        if (mod) await mod.revokeRunLeases(runId, reason);
      },
      listOpenQuestions(runId) {
        return byocDeps.byoc()?.listOpenQuestions(runId) ?? [];
      },
    }
    : undefined;

  const byocEngine: ByocEngineDeps | undefined = byocDeps && byocRuntimeAdapter
    ? {
      byoc: byocRuntimeAdapter,
      loadoutDigest(runId, role) {
        const digest = byocDeps.runLoadouts?.getDigest(runId, role);
        if (!digest) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        return digest;
      },
      onTerminal(runId) {
        byocDeps.mcpGateway?.()?.closeForRun(runId);
      },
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
    else if (change.stateChanged && isTerminal(run.state)) {
      recordRunTerminal(run.state, run.workMode);
      byocDeps?.mcpGateway?.()?.closeForRun(runId);
    }
    if (run.workMode === 'byoc') return;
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
    if (!run || run.syncMode !== 'owned' || run.workMode === 'byoc') return null;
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
  }): HydrateRunBlobResult {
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
    ...(byocDeps && {
      byocRunners: (requester) => byocDeps.byoc()?.availableRunnersForRun(requester) ?? [],
      ...(byocDeps.loadouts && { previewLoadouts: (requester) => byocDeps.loadouts!.preview(requester) }),
    }),
    now,
  });
  const engine = createRunEngine({
    store, effects, access, requestKey, now, activityIngest,
    ...(local && { local }),
    ...(byocEngine && { byoc: byocEngine }),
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
    ...(byocDeps?.runLoadouts && {
      pinLoadout: (requester, runId) => { byocDeps.runLoadouts!.pinForRun(requester, runId); },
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
    store, effects, access: identity.readGrant,
    ...(identity.connections && { connections: (requester) => identity.connections!(requester) }),
    ...(byocDeps && { listByocQuestions: (runId) => byocDeps.byoc()?.listOpenQuestions(runId) ?? [] }),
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
    answerQuestion(requester, runId, questionId, input) {
      const run = visibleRun(requester, runId);
      if (run.syncMode === 'mirrored') throw new ApiFailure('RUN_MIRRORED');
      if (run.workMode !== 'byoc') throw new ApiFailure('ACTION_UNAVAILABLE');
      const mod = byocDeps?.byoc();
      if (!mod) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const answered = mod.answerQuestion(requester, runId, questionId, input.answer);
      store.addActivity(runId, 'note', 'Owner answered agent question');
      store.schedule(runId, now());
      publishRunChange(runId, { urgent: true, stateChanged: false });
      return toByocQuestionDto(answered);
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
    byocBridge,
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
