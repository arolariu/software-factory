import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type {
  ByocSettingsDto, FlowStatus, PairingCreatedDto, PairingStatusDto,
  RunnersResponseDto, RunnerSummaryDto, RunnerUnpairedDto, UpdateByocSettingsBody,
} from '../../../shared/slices/runners/schemas.js';
import { observeByocRunners } from '../../core/telemetry/domain.js';
import { logEvent } from '../../core/telemetry/logger.js';
import type { ArtifactBranchStore } from '../../repositories/artifact-branch-store.js';
import type { ArtifactGitHubService } from '../../repositories/artifact-github.js';
import type { CredentialVault, Tokens } from '../identity/credentials.js';
import type { createGitHubDeviceFlow } from '../identity/device-flow.js';
import type { RunLoadoutStore } from '../loadouts/module.js';
import type { McpGateway } from '../mcp-gateway/module.js';
import type { SetupStore } from '../settings/setup.js';
import {
  DEFAULT_ARTIFACT_RETRY_INTERVAL_MS, DEFAULT_CLOSE_DELAY_MS, DEFAULT_COPILOT_POLL_INTERVAL_MS,
  DEFAULT_INSTANCE_NAME, DEFAULT_PAIRING_SWEEP_INTERVAL_MS, DEFAULT_SCHEDULER_INTERVAL_MS,
} from './constants.js';
import { createRunnerCopilotFlows, type RunnerFlowStart } from './copilot-flows.js';
import { createGatewayBridge, type GatewayBridge } from './gateway-bridge.js';
import { parseAdvertiseAddresses, type ChildProcessLike, type GatewaySpawnFn } from './gateway-supervisor.js';
import { createLeaseCoordinator } from './lease-coordinator.js';
import { createDefaultOwnerUserIdResolver, createPairingOps } from './pairing-ops.js';
import { decodePairingTicket, jsonRpcNotification } from './protocol/protocol.js';
import { createRunnersPersistence } from './store/store.js';
import {
  createByocTokenBroker, TokenBrokerError,
  type ByocTokenBroker, type ReservePushBranchInput, type ValidatedLease,
} from './token-broker.js';
import { createByocBuiltinTools } from './tools.js';
import type {
  ByocFindingInput, ByocGitPushedInput, ByocLeaseRecord, ByocLeaseRole, ByocQuestionRecord,
  ByocRunOptionRunner, ByocRunPorts, ByocSessionEventInput, ByocUsageReportInput, NewByocLeaseInput,
  RunnerGrantsPort, ToolAuditEntry, ToolAuditOutcome, ToolAuditSink, ToolCallOutcome, ToolCallResult,
} from './types.js';
import { createWorkerArtifactPublisher, type WorkerArtifactPublisher } from './worker-artifacts.js';

export {
  decodePairingTicket, parseAdvertiseAddresses, TokenBrokerError,
  type ByocFindingInput, type ByocGitPushedInput, type ByocLeaseRecord, type ByocLeaseRole,
  type ByocQuestionRecord, type ByocRunOptionRunner, type ByocRunPorts, type ByocSessionEventInput,
  type ByocTokenBroker, type ByocUsageReportInput, type ChildProcessLike, type GatewaySpawnFn,
  type NewByocLeaseInput, type ReservePushBranchInput, type RunnerFlowStart, type RunnerGrantsPort,
  type ToolAuditEntry, type ToolAuditOutcome, type ToolAuditSink, type ToolCallOutcome,
  type ToolCallResult, type ValidatedLease, type WorkerArtifactPublisher,
};

/** Configuration dependencies for {@link createRunnersModule}. */
export interface RunnersModuleOptions {
  db: SQLite.Database;
  vault: CredentialVault;
  runnerGrants?: RunnerGrantsPort;
  setup: Pick<SetupStore, 'owner'>;
  artifactDir: string;
  repoRoot?: string;
  envBin?: string;
  container?: boolean;
  pinnedPort?: number | null;
  advertiseDirectAddresses?: readonly string[];
  instanceName?: string;
  githubClientId: string;
  githubClientSecret?: string;
  githubTokenEndpoint?: string;
  registrationBinding: string;
  hostId?: string;
  device: ReturnType<typeof createGitHubDeviceFlow>;
  verifyIdentity: (tokens: Tokens) => Promise<{ subject: string }>;
  resolveIdentityId: (userId: string, host: string, subject: string) => string | null;
  resolveOwnerUserId?: () => string | null;
  branches?: Pick<ArtifactBranchStore, 'listForUser'>;
  artifacts?: Pick<ArtifactGitHubService, 'putArtifact'>;
  workerArtifacts?: WorkerArtifactPublisher;
  runLoadouts?: Pick<RunLoadoutStore, 'getManifest' | 'readBlobChunk'>;
  mcpGateway?: Pick<McpGateway, 'callTool' | 'readResultBlobChunk' | 'closeForRun'>;
  tokenBroker?: ByocTokenBroker;
  verifyRepositoryAccess?: (lease: ValidatedLease) => void | Promise<void>;
  readRepositoryToken?: (lease: ValidatedLease) => Promise<Pick<Tokens, 'accessToken' | 'expiresAt'>>;
  reservePushBranch?: (input: ReservePushBranchInput) => void | Promise<void>;
  runPorts?: ByocRunPorts;
  spawn?: GatewaySpawnFn;
  fetcher?: typeof fetch;
  now?: () => number;
  closeDelayMs?: number;
  pairingSweepIntervalMs?: number;
  copilotPollIntervalMs?: number;
  artifactRetryIntervalMs?: number;
  schedulerIntervalMs?: number;
  offerTimeoutMs?: number;
  lapseWindowMs?: number;
  shutdownTimeoutMs?: number;
  backoffBaseMs?: number;
  onLog?: (level: 'warn' | 'error', message: string) => void;
}

/** Public cross-slice domain module surface produced by {@link createRunnersModule}. */
export interface RunnersModule {
  start(): void;
  stop(): void;
  close(): Promise<void>;
  list(requester: Requester, sessionId?: string): RunnersResponseDto;
  createPairing(requester: Requester): PairingCreatedDto;
  getPairing(requester: Requester, pairingId: string): PairingStatusDto;
  cancelPairing(requester: Requester, pairingId: string): void;
  updateRunner(
    requester: Requester,
    runnerId: string,
    patch: { name?: string; isDefault?: boolean },
    sessionId?: string,
  ): RunnerSummaryDto;
  unpairRunner(requester: Requester, runnerId: string): RunnerUnpairedDto;
  updateSettings(requester: Requester, input: UpdateByocSettingsBody): Promise<ByocSettingsDto>;
  startCopilotGrant(requester: Requester, sessionId: string, runnerId: string): Promise<RunnerFlowStart>;
  getCopilotGrantStatus(requester: Requester, sessionId: string, runnerId: string, flowId: string): FlowStatus;
  completeCopilotGrant(requester: Requester, sessionId: string, runnerId: string, flowId: string): RunnerSummaryDto;
  cancelCopilotGrant(requester: Requester, sessionId: string, runnerId: string, flowId: string): void;
  sweepExpiredPairings(): void;
  pollCopilotFlows(): Promise<void>;
  runSchedulerPass(): void;
  enqueueLease(input: NewByocLeaseInput): ByocLeaseRecord;
  getLease(leaseId: string): ByocLeaseRecord | null;
  getActiveLeaseForSession(sessionRowId: string): ByocLeaseRecord | null;
  revokeRunLeases(runId: string, reason: string): Promise<void>;
  listOpenQuestions(runId: string): ByocQuestionRecord[];
  answerQuestion(requester: Requester, runId: string, questionId: string, answer: string): ByocQuestionRecord;
  availableRunnersForRun(requester: Requester): ByocRunOptionRunner[];
  recordToolAudit(entry: ToolAuditEntry): void;
  listToolAuditForRun(runId: string): ToolAuditEntry[];
  readonly toolAuditSink: ToolAuditSink;
}

export type { RunnersModule as ByocModule, RunnersModuleOptions as ByocModuleOptions };

/**
 * Constructs the `runners` domain module supervising `factory-gateway`, runner pairings,
 * Copilot grants, BYOC session leases, owner questions, and the `byoc_tool_audit` {@link ToolAuditSink} port.
 */
export function createRunnersModule(options: RunnersModuleOptions): RunnersModule {
  const now = options.now ?? Date.now;
  const closeDelayMs = options.closeDelayMs ?? DEFAULT_CLOSE_DELAY_MS;
  const pairingSweepIntervalMs = options.pairingSweepIntervalMs ?? DEFAULT_PAIRING_SWEEP_INTERVAL_MS;
  const copilotPollIntervalMs = options.copilotPollIntervalMs ?? DEFAULT_COPILOT_POLL_INTERVAL_MS;
  const artifactRetryIntervalMs = options.artifactRetryIntervalMs ?? DEFAULT_ARTIFACT_RETRY_INTERVAL_MS;
  const schedulerIntervalMs = options.schedulerIntervalMs ?? DEFAULT_SCHEDULER_INTERVAL_MS;
  const instanceName = options.instanceName ?? DEFAULT_INSTANCE_NAME;
  const { onLog, runPorts } = options;

  const persistence = createRunnersPersistence({
    db: options.db,
    vault: options.vault,
    now,
    runnerGrants: options.runnerGrants,
  });
  const { runners: store, leases, audit, toolAuditSink, runnerGrants } = persistence;

  const backgroundTasks = new Set<Promise<void>>();
  function trackBackground(promise: Promise<void>): void {
    const wrapped = promise.catch(() => {}).finally(() => backgroundTasks.delete(wrapped));
    backgroundTasks.add(wrapped);
  }

  const resolveOwnerUserId =
    options.resolveOwnerUserId ?? createDefaultOwnerUserIdResolver(options.db, options.setup);

  const copilotFlows = createRunnerCopilotFlows({
    store,
    setup: options.setup,
    githubClientId: options.githubClientId,
    registrationBinding: options.registrationBinding,
    device: options.device,
    verifyIdentity: options.verifyIdentity,
    resolveIdentityId: options.resolveIdentityId,
    now,
    onBackground: trackBackground,
    ...(options.hostId !== undefined ? { hostId: options.hostId } : {}),
    ...(options.fetcher !== undefined ? { fetcher: options.fetcher } : {}),
    ...(onLog !== undefined ? { onLog } : {}),
  });

  const workerArtifacts: WorkerArtifactPublisher | null =
    options.workerArtifacts ??
    (options.branches && options.artifacts
      ? createWorkerArtifactPublisher({
          store,
          branches: options.branches,
          artifacts: options.artifacts,
          now,
          onError: (msg) => onLog?.('warn', msg),
        })
      : null);

  let started = false;
  let bridge!: GatewayBridge;

  const tokenBroker: ByocTokenBroker =
    options.tokenBroker ??
    createByocTokenBroker({
      runnerGrants,
      githubClientId: options.githubClientId,
      githubClientSecret: options.githubClientSecret,
      githubTokenEndpoint: options.githubTokenEndpoint,
      verifyRepositoryAccess: options.verifyRepositoryAccess,
      readRepositoryToken: options.readRepositoryToken,
      reservePushBranch: options.reservePushBranch ?? (() => {}),
      getCopilotTokenLent: (runnerId) => store.getCopilotTokenLent(runnerId),
      setCopilotTokenLent: (runnerId, lent) => store.setCopilotTokenLent(runnerId, lent),
      onCopilotRotated: (runnerId) => {
        if (leases.countActiveLeasesForRunner(runnerId) > 0) {
          bridge.sendToRunner(runnerId, jsonRpcNotification('token.rotated', { kind: 'copilot' }));
        }
      },
      onLog,
      fetcher: options.fetcher,
      now,
    });

  const builtinTools = createByocBuiltinTools({
    leases,
    getRunContext: runPorts?.getRunContext,
    recordProgress: runPorts?.recordProgress,
    recordFinding: runPorts?.recordFinding,
    onQuestionAsked: runPorts?.onQuestionAsked,
    onLeaseChanged: runPorts?.onLeaseChanged,
    now,
  });

  const leaseCoordinator = createLeaseCoordinator({
    store,
    leases,
    tokenBroker,
    builtinTools,
    getBridge: () => bridge,
    resolveOwnerUserId,
    trackBackground,
    mcpGateway: options.mcpGateway,
    runPorts,
    offerTimeoutMs: options.offerTimeoutMs,
    lapseWindowMs: options.lapseWindowMs,
    now,
  });

  const pairingOps = createPairingOps({
    store,
    leases,
    copilotFlows,
    workerArtifacts,
    getBridge: () => bridge,
    triggerScheduler: () => leaseCoordinator.runSchedulerPass(),
    resolveOwnerUserId,
    trackBackground,
    onLeaseChanged: runPorts?.onLeaseChanged,
    onLog,
    instanceName,
    closeDelayMs,
    now,
  });

  bridge = createGatewayBridge({
    artifactDir: options.artifactDir,
    repoRoot: options.repoRoot,
    envBin: options.envBin,
    container: options.container,
    pinnedPort: options.pinnedPort,
    advertiseDirectAddresses: options.advertiseDirectAddresses,
    spawn: options.spawn,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
    backoffBaseMs: options.backoffBaseMs,
    closeDelayMs,
    instanceName,
    store,
    leases,
    getTokenBroker: () => tokenBroker,
    builtinTools,
    getLeaseCoordinator: () => leaseCoordinator,
    runLoadouts: options.runLoadouts,
    mcpGateway: options.mcpGateway,
    isRunActive: (runId) => (runPorts?.isRunActive ? runPorts.isRunActive(runId) : true),
    isStarted: () => started,
    onLeaseChanged: runPorts?.onLeaseChanged,
    onGatewayReady: () => pairingOps.triggerPendingArtifacts(),
    publishRunnerAsync: (requester, runner) => pairingOps.publishRunnerAsync(requester, runner),
    rotateUnpairedTokens: (prior, canceled) => pairingOps.rotateUnpairedTokens(prior, canceled),
    trackBackground,
    onLog,
  });

  let stopObservingRunners: (() => void) | null = null;
  let pairingSweepTimer: ReturnType<typeof setInterval> | null = null;
  let copilotPollTimer: ReturnType<typeof setInterval> | null = null;
  let artifactRetryTimer: ReturnType<typeof setInterval> | null = null;
  let schedulerTimer: ReturnType<typeof setInterval> | null = null;
  let pollPending: Promise<void> | undefined;

  function stop(): void {
    started = false;
    stopObservingRunners?.();
    stopObservingRunners = null;
    if (pairingSweepTimer !== null) clearInterval(pairingSweepTimer);
    if (copilotPollTimer !== null) clearInterval(copilotPollTimer);
    if (artifactRetryTimer !== null) clearInterval(artifactRetryTimer);
    if (schedulerTimer !== null) clearInterval(schedulerTimer);
    pairingSweepTimer = null;
    copilotPollTimer = null;
    artifactRetryTimer = null;
    schedulerTimer = null;
    bridge.resetConnections();
  }

  return {
    start(): void {
      if (started) return;
      started = true;
      stopObservingRunners = observeByocRunners(() => bridge.connectedRunnerCount());
      bridge.startGateway();

      pairingSweepTimer = setInterval(() => bridge.sweepExpiredPairings(), pairingSweepIntervalMs);
      pairingSweepTimer.unref();

      copilotPollTimer = setInterval(() => {
        if (pollPending) return;
        pollPending = copilotFlows
          .pollNext()
          .catch((error: unknown) => {
            logEvent('warn', 'BYOC_COPILOT_POLLER_FAILED', { 'byoc.event': 'copilot_poll' }, error);
            onLog?.('warn', 'Runner Copilot flow poller failed');
          })
          .finally(() => {
            pollPending = undefined;
          });
      }, copilotPollIntervalMs);
      copilotPollTimer.unref();

      if (workerArtifacts) {
        artifactRetryTimer = setInterval(() => pairingOps.triggerPendingArtifacts(), artifactRetryIntervalMs);
        artifactRetryTimer.unref();
      }

      schedulerTimer = setInterval(() => leaseCoordinator.runSchedulerPass(), schedulerIntervalMs);
      schedulerTimer.unref();
    },

    stop,

    async close(): Promise<void> {
      stop();
      if (pollPending) await pollPending;
      await pairingOps.waitArtifactRetry();
      await bridge.stopGateway();
      if (backgroundTasks.size > 0) {
        await Promise.allSettled([...backgroundTasks]);
      }
    },

    list: pairingOps.list,
    createPairing: pairingOps.createPairing,
    getPairing: pairingOps.getPairing,
    cancelPairing: pairingOps.cancelPairing,
    updateRunner: pairingOps.updateRunner,
    unpairRunner: pairingOps.unpairRunner,
    updateSettings: pairingOps.updateSettings,
    startCopilotGrant: pairingOps.startCopilotGrant,
    getCopilotGrantStatus: pairingOps.getCopilotGrantStatus,
    completeCopilotGrant: pairingOps.completeCopilotGrant,
    cancelCopilotGrant: pairingOps.cancelCopilotGrant,
    sweepExpiredPairings: () => bridge.sweepExpiredPairings(),
    pollCopilotFlows: pairingOps.pollCopilotFlows,
    runSchedulerPass: leaseCoordinator.runSchedulerPass,
    enqueueLease: leaseCoordinator.enqueueLease,
    getLease: leaseCoordinator.getLease,
    getActiveLeaseForSession: leaseCoordinator.getActiveLeaseForSession,
    revokeRunLeases: leaseCoordinator.revokeRunLeases,
    listOpenQuestions: leaseCoordinator.listOpenQuestions,
    answerQuestion: leaseCoordinator.answerQuestion,
    availableRunnersForRun: pairingOps.availableRunnersForRun,
    recordToolAudit: audit.recordToolAudit,
    listToolAuditForRun: audit.listToolAuditForRun,
    toolAuditSink,
  };
}

export { createRunnersModule as createByocModule };
