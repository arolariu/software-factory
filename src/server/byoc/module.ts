import { randomBytes } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type {
  ByocSettingsDto,
  FlowStatus,
  LinkPath,
  PairingCreatedDto,
  PairingStatusDto,
  RunnersResponseDto,
  RunnerSummaryDto,
  RunnerUnpairedDto,
  UpdateByocSettingsBody,
} from '../../shared/api/byoc-schemas.js';
import type { RunLoadoutStore } from '../capabilities/run-loadouts.js';
import { sha256Hex } from '../digest.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { CredentialVault, Tokens } from '../slices/identity/credentials.js';
import { githubDeviceApproval, type createGitHubDeviceFlow } from '../slices/identity/device-flow.js';
import {
  createRunnerCopilotGrantStore,
  type RunnerCopilotGrantState,
  type RunnerCopilotGrantStore,
} from '../slices/identity/runner-grants.js';
import { sessionHash, type SetupStore } from '../slices/settings/setup.js';
import type { ToolAuditEntry } from '../mcp-gateway/audit.js';
import type { McpGateway } from '../mcp-gateway/module.js';
import type { ArtifactBranchStore } from '../repositories/artifact-branch-store.js';
import type { ArtifactGitHubService } from '../repositories/artifact-github.js';
import { redactSecrets } from '../runs/factory-managed/redact.js';
import { localSessionEventKinds, type LocalSessionEventKind } from '../runs/types.js';
import {
  domainSyncOperation,
  observeByocRunners,
  recordSessionFinished,
  recordSessionStarted,
} from '../telemetry/domain.js';
import { logEvent } from '../telemetry/logger.js';
import { createRunnerCopilotFlows, type RunnerFlowStart } from './copilot-flows.js';
import { createGatewaySupervisor, type GatewaySpawnFn } from './gateway-supervisor.js';
import {
  createByocLeaseStore,
  toLeaseOfferParams,
  type ByocLeaseRecord,
  type ByocLeaseRole,
  type ByocQuestionRecord,
  type NewByocLeaseInput,
} from './leases.js';
import {
  encodePairingTicket,
  HEARTBEAT_INTERVAL_SECS,
  jsonRpcError,
  jsonRpcLeaseNotCurrentError,
  jsonRpcNotification,
  jsonRpcRequest,
  jsonRpcResult,
  ONLINE_WINDOW_MS,
  PAIRING_TTL_MS,
  parseJsonRpcMessage,
  parseLeaseOfferResult,
  parseOkResult,
  PROTOCOL_VERSION,
  RPC_INVALID_PAIRING,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
  RPC_RUNNER_MISMATCH,
  RPC_UNSUPPORTED_PROTOCOL,
  RUNNER_CAPABILITIES,
  sanitizeRunnerName,
  sanitizeVersion,
  type GitChangedFile,
  type JsonRpcErrorObject,
} from './protocol.js';
import { createByocScheduler } from './scheduler.js';
import { createByocStore, type ByocSettingsRecord, type RunnerRecord } from './store.js';
import {
  createByocTokenBroker,
  TokenBrokerError,
  type ByocTokenBroker,
  type ReservePushBranchInput,
  type ValidatedLease,
} from './token-broker.js';
import { createByocBuiltinTools, type ByocFindingInput } from './tools.js';
import {
  buildWorkerArtifactSnapshotJson,
  createWorkerArtifactPublisher,
  type WorkerArtifactPublisher,
} from './worker-artifacts.js';

const DEFAULT_CLOSE_DELAY_MS = 50;
const DEFAULT_PAIRING_SWEEP_INTERVAL_MS = 10_000;
const DEFAULT_COPILOT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_ARTIFACT_RETRY_INTERVAL_MS = 30_000;
const DEFAULT_SCHEDULER_INTERVAL_MS = 30_000;
const DEFAULT_INSTANCE_NAME = 'Software Factory';
const HTTPS_RELAY_URL = /^https:\/\/[^\s]+$/;
const MAX_CONSOLE_PAYLOAD_BYTES = 4096;
const CONSOLE_TRUNCATION_SUFFIX = '\n… [truncated]';
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const VALID_CONSOLE_EVENT_KINDS: ReadonlySet<string> = new Set<string>(localSessionEventKinds);

interface ActiveConnection {
  runnerId: string | null;
  remoteKey: string;
  path: LinkPath | null;
  authenticated: boolean;
}

interface PendingOutboundRequest {
  connId: string;
  runnerId: string;
  offerKey?: string | undefined;
  onResult: (result: unknown) => void;
  onError: (error: JsonRpcErrorObject) => void;
}

export interface ByocSessionEventInput {
  runId: string;
  sessionRowId: string;
  seq: number;
  kind: LocalSessionEventKind;
  payload: Record<string, unknown>;
  occurredAt: number;
  sdkType?: string;
  eventId?: string;
  parentEventId?: string;
}

export interface ByocUsageReportInput {
  runId: string;
  sessionRowId: string;
  role: ByocLeaseRole;
  aiCredits: number | null;
  premiumRequests: number | null;
  source: 'sdk';
}

export interface ByocGitPushedInput {
  runId: string;
  leaseId: string;
  sessionRowId: string;
  branch: string;
  baseSha: string;
  headSha: string;
  changedFiles: GitChangedFile[];
}

export interface ByocRunOptionRunner {
  id: string;
  name: string;
  online: boolean;
  linkPath: LinkPath | null;
  capacity: number;
  runningSessions: number;
  engineAvailable: boolean;
  isDefault: boolean;
  state: 'needs_copilot' | 'paired';
  copilotGrantState: RunnerCopilotGrantState | null;
}

export interface ByocRunPorts {
  isRunActive?(runId: string): boolean;
  getRunContext?(runId: string, sessionRowId: string, role: ByocLeaseRole): Record<string, unknown> | null;
  recordProgress?(runId: string, sessionRowId: string, status: string): void;
  recordFinding?(runId: string, sessionRowId: string, finding: ByocFindingInput): void;
  runInTransaction?<T>(fn: () => T): T;
  appendSessionEvent?(input: ByocSessionEventInput): void;
  recordUsage?(input: ByocUsageReportInput): void;
  confirmPush?(input: ByocGitPushedInput): void;
  onLeaseChanged?(lease: ByocLeaseRecord): void;
  onRunnerLost?(runId: string, runnerId: string, leaseIds: string[]): void;
  onQuestionAsked?(question: ByocQuestionRecord): void;
}

export interface ByocModuleOptions {
  db: SQLite.Database;
  vault: CredentialVault;
  runnerGrants?: RunnerCopilotGrantStore;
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

export interface ByocModule {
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
}

function toSettingsDto(record: ByocSettingsRecord): ByocSettingsDto {
  return {
    version: record.version,
    relayMode: record.relayMode,
    relayUrl: record.relayUrl,
    accountSessionLimit: record.accountSessionLimit,
  };
}

function validateRelayUrl(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!HTTPS_RELAY_URL.test(trimmed)) {
    throw new ApiFailure('INVALID_REQUEST');
  }
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.protocol !== 'https:') {
    throw new ApiFailure('INVALID_REQUEST');
  }
  return trimmed;
}

function omitUndefined<T extends Record<string, unknown>>(obj: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

function buildBoundedConsoleTextPayload(
  redactedText: string,
  forceTruncatedFlag: boolean,
): Record<string, unknown> {
  const fullPayload = forceTruncatedFlag
    ? { text: redactedText, truncated: true }
    : { text: redactedText };
  if (Buffer.byteLength(JSON.stringify(fullPayload), 'utf8') <= MAX_CONSOLE_PAYLOAD_BYTES) {
    return fullPayload;
  }

  // Collect UTF-16 code-unit end offsets on Unicode code-point boundaries so truncation never
  // splits a surrogate pair. Each code point serializes to >= 1 UTF-8 byte in JSON.
  const boundaries: number[] = [0];
  let offset = 0;
  for (const ch of redactedText) {
    offset += ch.length;
    boundaries.push(offset);
    if (boundaries.length > MAX_CONSOLE_PAYLOAD_BYTES) {
      break;
    }
  }

  let lo = 0;
  let hi = boundaries.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = {
      text: `${redactedText.slice(0, boundaries[mid]!)}${CONSOLE_TRUNCATION_SUFFIX}`,
      truncated: true,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_CONSOLE_PAYLOAD_BYTES) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  return {
    text: `${redactedText.slice(0, boundaries[lo]!)}${CONSOLE_TRUNCATION_SUFFIX}`,
    truncated: true,
  };
}

function sanitizeConsoleEventPayload(raw: unknown): Record<string, unknown> {
  const redactedJson = redactSecrets(JSON.stringify(raw ?? {}));
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    if (Buffer.byteLength(redactedJson, 'utf8') <= MAX_CONSOLE_PAYLOAD_BYTES) {
      try {
        return JSON.parse(redactedJson) as Record<string, unknown>;
      } catch {
        // Fall through to redacted text wrapper if a multi-field secret span crossed JSON delimiters.
      }
    }
    return buildBoundedConsoleTextPayload(redactedJson, true);
  }
  const text = typeof raw === 'string' ? redactSecrets(raw) : redactedJson;
  return buildBoundedConsoleTextPayload(text, false);
}

function normalizeConsoleEventKind(kind: string): LocalSessionEventKind {
  return VALID_CONSOLE_EVENT_KINDS.has(kind) ? (kind as LocalSessionEventKind) : 'status';
}

function parseOccurredAt(raw: string, fallback: number): number {
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function sanitizeChangedFiles(files: readonly GitChangedFile[]): GitChangedFile[] {
  return files.map((file) => ({
    path: file.path.replace(CONTROL_CHARS, '').trim().slice(0, 1024),
    status: file.status.replace(CONTROL_CHARS, '').trim().slice(0, 32),
  }));
}

export function createByocModule(options: ByocModuleOptions): ByocModule {
  const now = options.now ?? Date.now;
  const closeDelayMs = options.closeDelayMs ?? DEFAULT_CLOSE_DELAY_MS;
  const pairingSweepIntervalMs = options.pairingSweepIntervalMs ?? DEFAULT_PAIRING_SWEEP_INTERVAL_MS;
  const copilotPollIntervalMs = options.copilotPollIntervalMs ?? DEFAULT_COPILOT_POLL_INTERVAL_MS;
  const artifactRetryIntervalMs = options.artifactRetryIntervalMs ?? DEFAULT_ARTIFACT_RETRY_INTERVAL_MS;
  const schedulerIntervalMs = options.schedulerIntervalMs ?? DEFAULT_SCHEDULER_INTERVAL_MS;
  const instanceName = options.instanceName ?? DEFAULT_INSTANCE_NAME;
  const onLog = options.onLog;
  const runPorts = options.runPorts;

  const runnerGrants = options.runnerGrants ?? createRunnerCopilotGrantStore(options.db, options.vault, now);
  const store = createByocStore(options.db, options.vault, now, runnerGrants);
  const leaseStore = createByocLeaseStore(options.db, now);
  const backgroundTasks = new Set<Promise<void>>();

  function trackBackground(promise: Promise<void>): void {
    const wrapped = promise
      .catch(() => {
        // Non-fatal background tasks log their own sanitized warnings.
      })
      .finally(() => {
        backgroundTasks.delete(wrapped);
      });
    backgroundTasks.add(wrapped);
  }

  const selectOwnerUserId = options.db.prepare<[string, string, string, string, string], { user_id: string }>(
    `SELECT user_id FROM identities
     WHERE provider = ? AND issuer IN (?, ?) AND subject = ?
     ORDER BY CASE WHEN issuer = ? THEN 0 ELSE 1 END
     LIMIT 1`,
  );
  const resolveOwnerUserId = options.resolveOwnerUserId ?? (() => {
    const ownerAccount = options.setup.owner();
    if (!ownerAccount) return null;
    const portalIssuer = `portal:${ownerAccount.host}`;
    return (
      selectOwnerUserId.get(
        ownerAccount.provider,
        portalIssuer,
        ownerAccount.host,
        ownerAccount.subject,
        portalIssuer,
      )?.user_id ?? null
    );
  });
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
    ...omitUndefined({
      hostId: options.hostId,
      fetcher: options.fetcher,
      onLog,
    }),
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

  const activeConnections = new Map<string, ActiveConnection>();
  const runnerConnections = new Map<string, string>();
  const pendingCloses = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingOutbound = new Map<string, PendingOutboundRequest>();
  const pendingOfferRpcKeys = new Map<string, string>();
  let nextOutboundRpcId = 1;

  let started = false;
  let lastAllowPairing = false;
  let stopObservingRunners: (() => void) | null = null;
  let pairingSweepTimer: ReturnType<typeof setInterval> | null = null;
  let copilotPollTimer: ReturnType<typeof setInterval> | null = null;
  let artifactRetryTimer: ReturnType<typeof setInterval> | null = null;
  let schedulerTimer: ReturnType<typeof setInterval> | null = null;
  let pollPending: Promise<void> | undefined;
  let artifactRetryPending: Promise<void> | undefined;

  const tokenBroker: ByocTokenBroker = options.tokenBroker ?? createByocTokenBroker({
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
      const connId = runnerConnections.get(runnerId);
      if (connId && leaseStore.countActiveLeasesForRunner(runnerId) > 0) {
        gateway.send(connId, jsonRpcNotification('token.rotated', { kind: 'copilot' }));
      }
    },
    onLog,
    fetcher: options.fetcher,
    now,
  });

  const builtinTools = createByocBuiltinTools({
    leases: leaseStore,
    getRunContext: runPorts?.getRunContext,
    recordProgress: runPorts?.recordProgress,
    recordFinding: runPorts?.recordFinding,
    onQuestionAsked: runPorts?.onQuestionAsked,
    onLeaseChanged: runPorts?.onLeaseChanged,
    now,
  });

  const offerKey = (leaseId: string, epoch: number) => `${leaseId}:${epoch}`;

  function clearPendingForConn(connId: string): void {
    for (const [rpcKey, entry] of [...pendingOutbound]) {
      if (entry.connId !== connId) continue;
      pendingOutbound.delete(rpcKey);
      if (entry.offerKey && pendingOfferRpcKeys.get(entry.offerKey) === rpcKey) {
        pendingOfferRpcKeys.delete(entry.offerKey);
      }
    }
  }

  function sendLeaseOffer(lease: ByocLeaseRecord): boolean {
    const connId = runnerConnections.get(lease.runnerId);
    if (!connId) return false;
    return domainSyncOperation(
      'byoc.lease',
      {
        'run.id': lease.runId,
        'runner.id': lease.runnerId,
        'session.row_id': lease.sessionRowId,
        'session.role': lease.role,
        'byoc.event': 'offer',
      },
      () => {
        const rpcId = `sf-${nextOutboundRpcId++}`;
        const rpcKey = `${connId}:${rpcId}`;
        const key = offerKey(lease.id, lease.epoch);
        pendingOfferRpcKeys.set(key, rpcKey);
        pendingOutbound.set(rpcKey, {
          connId,
          runnerId: lease.runnerId,
          offerKey: key,
          onResult: (result) => {
            const parsed = parseLeaseOfferResult(result);
            const response = parsed ?? { accepted: false, reason: 'INVALID_OFFER_RESPONSE' };
            if (response.accepted) {
              domainSyncOperation(
                'byoc.lease',
                {
                  'run.id': lease.runId,
                  'runner.id': lease.runnerId,
                  'session.row_id': lease.sessionRowId,
                  'session.role': lease.role,
                  'byoc.event': 'accept',
                },
                () => {
                  scheduler.handleOfferResponse(lease.id, lease.epoch, response);
                  recordSessionStarted(lease.role, 'byoc');
                },
              );
            } else {
              scheduler.handleOfferResponse(lease.id, lease.epoch, response);
            }
          },
          onError: (err) => {
            scheduler.handleOfferResponse(lease.id, lease.epoch, {
              accepted: false,
              reason: err.message || 'OFFER_ERROR',
            });
          },
        });
        gateway.send(connId, jsonRpcRequest(rpcId, 'lease.offer', toLeaseOfferParams(lease)));
        return true;
      },
    );
  }

  function sendLeaseRevoke(lease: ByocLeaseRecord, reason: string): void {
    const connId = runnerConnections.get(lease.runnerId);
    if (!connId) return;
    const rpcId = `sf-${nextOutboundRpcId++}`;
    gateway.send(connId, jsonRpcRequest(rpcId, 'lease.revoke', {
      leaseId: lease.id,
      epoch: lease.epoch,
      reason,
    }));
  }

  function sendQuestionAnswer(connId: string, lease: ByocLeaseRecord, question: ByocQuestionRecord): void {
    if (question.answer === null) return;
    const rpcId = `sf-${nextOutboundRpcId++}`;
    const rpcKey = `${connId}:${rpcId}`;
    pendingOutbound.set(rpcKey, {
      connId,
      runnerId: lease.runnerId,
      onResult: (result) => {
        if (parseOkResult(result) !== null) {
          leaseStore.markAnswerDelivered(question.id);
        }
      },
      onError: () => {},
    });
    gateway.send(connId, jsonRpcRequest(rpcId, 'question.answer', {
      leaseId: lease.id,
      epoch: lease.epoch,
      sessionId: lease.sessionRowId,
      questionId: question.id,
      answer: question.answer,
    }));
  }

  const scheduler = createByocScheduler({
    leases: leaseStore,
    getAccountSessionLimit: () => store.getSettings().accountSessionLimit,
    getRunner: (runnerId) => store.getRunnerById(runnerId),
    listRunners: () => store.listActiveRunners(),
    isRunnerConnected: (runnerId) => runnerConnections.has(runnerId),
    sendOffer: sendLeaseOffer,
    onOfferCleared: (leaseId, epoch) => {
      const key = offerKey(leaseId, epoch);
      const rpcKey = pendingOfferRpcKeys.get(key);
      if (rpcKey) {
        pendingOfferRpcKeys.delete(key);
        pendingOutbound.delete(rpcKey);
      }
    },
    onLeaseChanged: runPorts?.onLeaseChanged,
    onRunnerLost: (runId, runnerId, leaseIds) => {
      domainSyncOperation(
        'byoc.lease',
        {
          'run.id': runId,
          'runner.id': runnerId,
          'byoc.event': 'lapse',
          count: leaseIds.length,
        },
        () => {
          runPorts?.onRunnerLost?.(runId, runnerId, leaseIds);
        },
      );
    },
    onRotateCopilot: (runnerId, reason) => {
      trackBackground(tokenBroker.rotateIfLent(runnerId, reason));
    },
    now,
    ...omitUndefined({
      offerTimeoutMs: options.offerTimeoutMs,
      lapseWindowMs: options.lapseWindowMs,
    }),
  });

  function isRunActive(runId: string): boolean {
    return runPorts?.isRunActive ? runPorts.isRunActive(runId) : true;
  }

  function isRunnerOnline(runner: RunnerRecord): boolean {
    return (
      runnerConnections.has(runner.id)
      && runner.lastHeartbeatAt !== null
      && now() - runner.lastHeartbeatAt < ONLINE_WINDOW_MS
    );
  }

  function rotateUnpairedTokens(priorTokens: Tokens | null, canceledFlowTokens: readonly Tokens[]): void {
    if (priorTokens) {
      trackBackground(copilotFlows.rotateTokensBestEffort(priorTokens));
    }
    for (const tokens of canceledFlowTokens) {
      trackBackground(copilotFlows.rotateTokensBestEffort(tokens));
    }
  }

  function cancelPendingClose(connId: string): void {
    const timer = pendingCloses.get(connId);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingCloses.delete(connId);
    }
  }

  function clearAllPendingCloses(): void {
    for (const timer of pendingCloses.values()) {
      clearTimeout(timer);
    }
    pendingCloses.clear();
  }

  function resetConnections(): void {
    clearAllPendingCloses();
    pendingOutbound.clear();
    pendingOfferRpcKeys.clear();
    activeConnections.clear();
    runnerConnections.clear();
  }

  function scheduleClose(connId: string, refused: boolean): void {
    if (pendingCloses.has(connId)) {
      if (refused) {
        cancelPendingClose(connId);
        gateway.closeConnection(connId, true);
      }
      return;
    }
    if (closeDelayMs <= 0) {
      gateway.closeConnection(connId, refused);
      return;
    }
    const timer = setTimeout(() => {
      pendingCloses.delete(connId);
      gateway.closeConnection(connId, refused);
    }, closeDelayMs);
    timer.unref();
    pendingCloses.set(connId, timer);
  }

  function pushPolicy(): void {
    store.sweepExpiredPairings();
    const policy = store.policyKeys();
    lastAllowPairing = policy.allowPairing;
    gateway.updatePolicy(policy);
  }

  function publishRunnerAsync(requester: Requester, runner: RunnerRecord): void {
    const gatewayId = gateway.status().endpointId;
    if (workerArtifacts?.captureSnapshot) {
      workerArtifacts.captureSnapshot(runner, gatewayId);
    } else {
      store.saveArtifactSnapshot(
        runner.id,
        runner.metadataRevision,
        buildWorkerArtifactSnapshotJson(runner, gatewayId),
      );
    }
    if (!workerArtifacts) return;
    trackBackground(workerArtifacts.publishRunner(requester, runner, gatewayId));
  }

  function toRunnerSummaryDto(runner: RunnerRecord, sessionId?: string): RunnerSummaryDto {
    const activeFlow = store.getActiveCopilotFlowForRunner(runner.id);
    const visibleFlow =
      activeFlow && (sessionId === undefined || activeFlow.flow.sessionHash === sessionHash(sessionId))
        ? activeFlow
        : null;
    const online = isRunnerOnline(runner);

    return {
      id: runner.id,
      name: runner.name,
      publicKey: runner.publicKey,
      platform: runner.platform,
      arch: runner.arch,
      version: runner.version,
      state: runner.state as 'needs_copilot' | 'paired',
      isDefault: runner.isDefault,
      online,
      linkPath: runner.linkPath,
      capacity: runner.capacity,
      runningSessions: runner.runningSessions,
      parkedSessions: runner.parkedSessions,
      engineAvailable: runner.engineAvailable,
      copilotGrantState: runner.copilotGrantState,
      activeCopilotFlow: visibleFlow
        ? {
            flowId: visibleFlow.flow.id,
            expiresAt: visibleFlow.flow.expiresAt,
            browserInstructions: {
              url: githubDeviceApproval,
              userCode: visibleFlow.userCode,
            },
          }
        : null,
      lastHeartbeatAt: runner.lastHeartbeatAt,
      createdAt: runner.createdAt,
    };
  }

  function handleFrame(connId: string, line: string): void {
    if (pendingCloses.has(connId)) return;
    try {
      processFrame(connId, line);
    } catch (error) {
      const conn = activeConnections.get(connId);
      logEvent('error', 'BYOC_FRAME_FAILED', {
        'byoc.event': 'frame_error',
        ...(conn?.runnerId ? { 'runner.id': conn.runnerId } : {}),
      }, error);
      onLog?.('error', 'Failed to handle runner frame');
      scheduleClose(connId, false);
    }
  }

  function processFrame(connId: string, line: string): void {
    const conn = activeConnections.get(connId);
    if (!conn) return;

    const parsed = parseJsonRpcMessage(line);
    if (parsed.kind === 'error') {
      gateway.send(connId, jsonRpcError(parsed.id, parsed.code, parsed.message));
      if (!conn.authenticated) {
        scheduleClose(connId, false);
      }
      return;
    }

    if (parsed.kind === 'response' || parsed.kind === 'error_response') {
      if (!conn.authenticated) {
        scheduleClose(connId, false);
        return;
      }
      if (parsed.id !== null) {
        const rpcKey = `${connId}:${String(parsed.id)}`;
        const pending = pendingOutbound.get(rpcKey);
        if (pending) {
          pendingOutbound.delete(rpcKey);
          if (pending.offerKey && pendingOfferRpcKeys.get(pending.offerKey) === rpcKey) {
            pendingOfferRpcKeys.delete(pending.offerKey);
          }
          if (parsed.kind === 'response') {
            pending.onResult(parsed.result);
          } else {
            pending.onError(parsed.error);
          }
        }
      }
      return;
    }

    switch (parsed.method) {
      case 'pair.claim': {
        domainSyncOperation('byoc.pairing', { 'byoc.event': 'pair_claim' }, () => {
          if (!parsed.params.protocolVersions.includes(PROTOCOL_VERSION)) {
            gateway.send(
              connId,
              jsonRpcError(parsed.id, RPC_UNSUPPORTED_PROTOCOL, 'Unsupported protocol version', {
                code: 'UNSUPPORTED_PROTOCOL',
              }),
            );
            scheduleClose(connId, false);
            return;
          }
          const claimed = store.claimPairing({
            secretHash: sha256Hex(parsed.params.secret),
            publicKey: conn.remoteKey,
            name: sanitizeRunnerName(parsed.params.runnerName),
            platform: parsed.params.platform,
            arch: parsed.params.arch,
            version: sanitizeVersion(parsed.params.version),
            protocolVersion: PROTOCOL_VERSION,
          });
          if (claimed.kind === 'already_claimed') {
            gateway.send(
              connId,
              jsonRpcResult(parsed.id, {
                instanceName,
                runnerId: claimed.runner.id,
                state: claimed.runner.state,
              }),
            );
            if (!conn.authenticated) {
              scheduleClose(connId, false);
            }
            return;
          }
          if (conn.authenticated) {
            gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_PAIRING, 'Already paired'));
            return;
          }
          if (claimed.kind === 'revoked_key') {
            gateway.closeConnection(connId, true);
            return;
          }
          if (claimed.kind === 'duplicate_key' || claimed.kind === 'invalid_or_expired') {
            gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_PAIRING, 'Pairing ticket is invalid or expired'));
            scheduleClose(connId, false);
            return;
          }
          pushPolicy();
          logEvent('info', 'BYOC_RUNNER_PAIRED', {
            'runner.id': claimed.runner.id,
            'byoc.event': 'pair_claimed',
            'byoc.state': 'needs_copilot',
          });
          gateway.send(
            connId,
            jsonRpcResult(parsed.id, {
              instanceName,
              runnerId: claimed.runner.id,
              state: 'needs_copilot',
            }),
          );
          scheduleClose(connId, false);
          publishRunnerAsync({ id: claimed.runner.userId }, claimed.runner);
        });
        return;
      }

      case 'hello': {
        if (!conn.authenticated) {
          gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Authentication required'));
          scheduleClose(connId, false);
          return;
        }
        const runner = store.getRunnerByKey(conn.remoteKey);
        if (!runner) {
          gateway.send(connId, jsonRpcError(parsed.id, RPC_RUNNER_MISMATCH, 'Unknown runner'));
          scheduleClose(connId, false);
          return;
        }
        if (runner.state === 'unpaired') {
          gateway.closeConnection(connId, true);
          return;
        }
        if (parsed.params.runnerId !== '' && parsed.params.runnerId !== runner.id) {
          gateway.send(connId, jsonRpcError(parsed.id, RPC_RUNNER_MISMATCH, 'Runner ID mismatch'));
          scheduleClose(connId, false);
          return;
        }
        if (!parsed.params.protocolVersions.includes(PROTOCOL_VERSION)) {
          gateway.send(
            connId,
            jsonRpcError(parsed.id, RPC_UNSUPPORTED_PROTOCOL, 'Unsupported protocol version', {
              code: 'UNSUPPORTED_PROTOCOL',
            }),
          );
          scheduleClose(connId, false);
          return;
        }

        const updated = store.recordHello(runner.id, {
          version: parsed.params.version,
          platform: parsed.params.platform,
          arch: parsed.params.arch,
          capacity: parsed.params.capacity,
          linkPath: conn.path,
          engineAvailable: parsed.params.engineAvailable,
        })!;

        const previousConnId = runnerConnections.get(updated.id);
        conn.runnerId = updated.id;
        runnerConnections.set(updated.id, connId);
        if (previousConnId && previousConnId !== connId) {
          const previousConn = activeConnections.get(previousConnId);
          if (previousConn) previousConn.runnerId = null;
          clearPendingForConn(previousConnId);
          cancelPendingClose(previousConnId);
          gateway.closeConnection(previousConnId, false);
        }

        const gatewayAddr = gateway.ticketAddresses();
        const heldSessions = parsed.params.heldSessions ?? [];
        const reconciled = leaseStore.reconcileHeldSessions(updated.id, heldSessions);
        const readoptedSessions = reconciled.readopted.map((lease) => ({
          leaseId: lease.id,
          epoch: lease.epoch,
        }));
        gateway.send(
          connId,
          jsonRpcResult(parsed.id, {
            protocolVersion: PROTOCOL_VERSION,
            runnerId: updated.id,
            pairingState: updated.state,
            heartbeatIntervalSecs: HEARTBEAT_INTERVAL_SECS,
            capabilities: [...RUNNER_CAPABILITIES],
            ...(gatewayAddr !== null ? { gatewayAddr } : {}),
            ...(readoptedSessions.length > 0 ? { readoptedSessions } : {}),
          }),
        );

        const readoptedIds = new Set(reconciled.readopted.map((lease) => lease.id));
        if (reconciled.readopted.length > 0 || reconciled.missing.length > 0) {
          domainSyncOperation(
            'byoc.lease',
            {
              'runner.id': updated.id,
              'byoc.event': 'readopt',
              count: reconciled.readopted.length,
            },
            () => {
              for (const readopted of reconciled.readopted) {
                runPorts?.onLeaseChanged?.(readopted);
                for (const pendingAnswer of leaseStore.listUndeliveredAnswers(readopted.id)) {
                  sendQuestionAnswer(connId, readopted, pendingAnswer);
                }
              }
              for (const missing of reconciled.missing) {
                recordSessionFinished(missing.role, 'failure', 'byoc');
                runPorts?.onLeaseChanged?.(missing);
              }
            },
          );
        }
        for (const held of heldSessions) {
          if (readoptedIds.has(held.leaseId)) continue;
          const existing = leaseStore.getLease(held.leaseId);
          const revokeEpoch = existing && existing.epoch > held.epoch ? existing.epoch : held.epoch;
          const rpcId = `sf-${nextOutboundRpcId++}`;
          gateway.send(connId, jsonRpcRequest(rpcId, 'lease.revoke', {
            leaseId: held.leaseId,
            epoch: revokeEpoch,
            reason: 'LEASE_NOT_CURRENT',
          }));
        }
        if (reconciled.missing.length > 0 && leaseStore.countActiveLeasesForRunner(updated.id) === 0) {
          trackBackground(tokenBroker.rotateIfLent(updated.id, 'idle'));
        }
        scheduler.trigger();
        return;
      }

      case 'heartbeat': {
        if (!conn.authenticated || conn.runnerId === null) {
          gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Hello required before heartbeat'));
          if (!conn.authenticated) {
            scheduleClose(connId, false);
          }
          return;
        }
        if (parsed.params.path !== undefined) {
          conn.path = parsed.params.path;
        }
        const updated = store.recordHeartbeat(conn.runnerId, {
          capacity: parsed.params.capacity,
          runningSessions: parsed.params.runningSessions ?? 0,
          parkedSessions: parsed.params.parkedSessions ?? 0,
          linkPath: conn.path,
          engineAvailable: parsed.params.engineAvailable,
        });
        if (!updated) {
          gateway.closeConnection(connId, true);
          return;
        }
        gateway.send(
          connId,
          jsonRpcResult(parsed.id, {
            ok: true,
            pairingState: updated.state,
          }),
        );
        scheduler.trigger();
        return;
      }

      case 'runner.unpair': {
        if (!conn.authenticated) {
          gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Authentication required'));
          scheduleClose(connId, false);
          return;
        }
        const runner = store.getRunnerByKey(conn.remoteKey);
        if (!runner) {
          gateway.send(connId, jsonRpcError(parsed.id, RPC_RUNNER_MISMATCH, 'Unknown runner'));
          scheduleClose(connId, false);
          return;
        }
        if (runner.state === 'unpaired') {
          gateway.closeConnection(connId, true);
          return;
        }
        if (runner.id !== parsed.params.runnerId) {
          gateway.send(connId, jsonRpcError(parsed.id, RPC_RUNNER_MISMATCH, 'Runner ID mismatch'));
          scheduleClose(connId, false);
          return;
        }

        const revokedLeases = leaseStore.revokeRunnerLeases(runner.id, 'RUNNER_UNPAIRED');
        store.setCopilotTokenLent(runner.id, false);
        const unpaired = store.unpairRunner(runner.id)!;

        const mappedConnId = runnerConnections.get(runner.id);
        if (mappedConnId) {
          runnerConnections.delete(runner.id);
          if (mappedConnId !== connId) {
            clearPendingForConn(mappedConnId);
            cancelPendingClose(mappedConnId);
            gateway.closeConnection(mappedConnId, true);
          }
        }

        pushPolicy();
        gateway.send(connId, jsonRpcResult(parsed.id, { ok: true }));
        scheduleClose(connId, false);
        for (const revoked of revokedLeases) {
          runPorts?.onLeaseChanged?.(revoked);
        }
        rotateUnpairedTokens(unpaired.priorTokens, unpaired.canceledFlowTokens);
        publishRunnerAsync({ id: unpaired.runner.userId }, unpaired.runner);
        scheduler.trigger();
        return;
      }

      case 'loadout.get':
      case 'blob.get':
      case 'token.get':
      case 'session.state':
      case 'session.events':
      case 'usage.report':
      case 'tool.call':
      case 'question.ask':
      case 'git.pushed': {
        if (!conn.authenticated || conn.runnerId === null) {
          gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Authentication required'));
          if (!conn.authenticated) {
            scheduleClose(connId, false);
          }
          return;
        }
        const runnerId = conn.runnerId;
        const validation = leaseStore.validateCurrentLease(runnerId, parsed.params.leaseId, parsed.params.epoch);
        if (!validation.ok) {
          gateway.send(connId, jsonRpcLeaseNotCurrentError(parsed.id, validation.detail));
          return;
        }
        const lease = validation.lease;

        if ('sessionId' in parsed.params && parsed.params.sessionId !== lease.sessionRowId) {
          gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Session ID mismatch'));
          return;
        }

        switch (parsed.method) {
          case 'loadout.get': {
            if (!options.runLoadouts || parsed.params.loadoutDigest !== lease.offer.loadoutDigest) {
              gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Loadout not found'));
              return;
            }
            const manifest = options.runLoadouts.getManifest(lease.runId, lease.role, parsed.params.loadoutDigest);
            if (!manifest) {
              gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Loadout not found'));
              return;
            }
            gateway.send(connId, jsonRpcResult(parsed.id, { digest: manifest.digest, manifest }));
            return;
          }

          case 'blob.get': {
            const chunk =
              options.runLoadouts?.readBlobChunk(
                lease.runId,
                lease.role,
                parsed.params.sha256,
                parsed.params.offset,
                parsed.params.length,
              )
              ?? options.mcpGateway?.readResultBlobChunk(
                lease.id,
                parsed.params.sha256,
                parsed.params.offset,
                parsed.params.length,
              )
              ?? null;
            if (!chunk) {
              gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Blob not found'));
              return;
            }
            gateway.send(connId, jsonRpcResult(parsed.id, chunk));
            return;
          }

          case 'token.get': {
            if (!isRunActive(lease.runId)) {
              gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Run is not active', { code: 'RUN_NOT_ACTIVE' }));
              return;
            }
            const reqId = parsed.id;
            const reqParams = parsed.params;
            trackBackground((async () => {
              try {
                const issued = await tokenBroker.issueToken({
                  runnerId,
                  lease: {
                    leaseId: lease.id,
                    runId: lease.runId,
                    epoch: lease.epoch,
                    sessionId: lease.sessionRowId,
                    branchName: lease.offer.branchName,
                    pushBranch: lease.offer.pushBranch,
                  },
                  kind: reqParams.kind,
                  purpose: reqParams.purpose,
                  branch: reqParams.branch,
                  headSha: reqParams.headSha,
                });
                if (!activeConnections.has(connId)) return;
                const recheck = leaseStore.validateCurrentLease(runnerId, lease.id, lease.epoch);
                if (!recheck.ok) {
                  gateway.send(connId, jsonRpcLeaseNotCurrentError(reqId, recheck.detail));
                  return;
                }
                gateway.send(connId, jsonRpcResult(reqId, issued));
              } catch (error) {
                if (!activeConnections.has(connId)) return;
                if (error instanceof TokenBrokerError) {
                  gateway.send(connId, jsonRpcError(reqId, RPC_INVALID_REQUEST, error.message, { code: error.code }));
                  return;
                }
                onLog?.('warn', 'BYOC token issuance failed');
                gateway.send(connId, jsonRpcError(reqId, RPC_INVALID_REQUEST, 'Token issuance failed', { code: 'PROVIDER_ERROR' }));
              }
            })());
            return;
          }

          case 'tool.call': {
            if (!parsed.params.tool.includes('__')) {
              if (!isRunActive(lease.runId)) {
                gateway.send(connId, jsonRpcResult(parsed.id, {
                  callId: parsed.params.callId,
                  outcome: 'refused',
                  code: 'RUN_NOT_ACTIVE',
                  message: 'Run is not active.',
                }));
                return;
              }
              if (options.runLoadouts) {
                const manifest = options.runLoadouts.getManifest(
                  lease.runId,
                  lease.role,
                  lease.offer.loadoutDigest,
                );
                if (!manifest || !manifest.builtinTools.includes(parsed.params.tool)) {
                  gateway.send(connId, jsonRpcResult(parsed.id, {
                    callId: parsed.params.callId,
                    outcome: 'refused',
                    code: 'TOOL_NOT_ALLOWED',
                    message: 'Built-in tool is not pinned in this session loadout.',
                  }));
                  return;
                }
              }
              const result = builtinTools.handleToolCall(lease, parsed.params);
              gateway.send(connId, jsonRpcResult(parsed.id, result));
              return;
            }
            if (!options.mcpGateway) {
              gateway.send(connId, jsonRpcResult(parsed.id, {
                callId: parsed.params.callId,
                outcome: 'refused',
                code: 'TOOL_NOT_ALLOWED',
                message: 'MCP gateway is not configured.',
              }));
              return;
            }
            const reqId = parsed.id;
            const reqParams = parsed.params;
            const mcpGateway = options.mcpGateway;
            trackBackground((async () => {
              try {
                const result = await mcpGateway.callTool({
                  runId: lease.runId,
                  sessionRowId: lease.sessionRowId,
                  leaseId: lease.id,
                  role: lease.role,
                  callId: reqParams.callId,
                  tool: reqParams.tool,
                  arguments: reqParams.arguments,
                });
                if (!activeConnections.has(connId)) return;
                gateway.send(connId, jsonRpcResult(reqId, result));
              } catch {
                if (!activeConnections.has(connId)) return;
                onLog?.('warn', 'BYOC MCP tool call failed unexpectedly');
                gateway.send(connId, jsonRpcResult(reqId, {
                  callId: reqParams.callId,
                  outcome: 'failed',
                  code: 'UPSTREAM_ERROR',
                  message: 'MCP tool call failed.',
                }));
              }
            })());
            return;
          }

          case 'question.ask': {
            try {
              const result = builtinTools.handleQuestionAsk(lease, parsed.params);
              gateway.send(connId, jsonRpcResult(parsed.id, result));
            } catch {
              gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Invalid question'));
            }
            return;
          }

          case 'session.state': {
            const updatedLease = leaseStore.updateSessionState(lease.id, lease.epoch, {
              state: parsed.params.state,
              resultSha: parsed.params.resultSha,
              errorCode: parsed.params.errorCode,
              errorCategory: parsed.params.errorCategory,
              errorNote: parsed.params.errorNote,
            })!;
            runPorts?.onLeaseChanged?.(updatedLease);
            if (updatedLease.state === 'completed' || updatedLease.state === 'failed') {
              recordSessionFinished(
                updatedLease.role,
                updatedLease.state === 'completed' ? 'success' : 'failure',
                'byoc',
              );
              if (leaseStore.countActiveLeasesForRunner(runnerId) === 0) {
                trackBackground(tokenBroker.rotateIfLent(runnerId, 'idle'));
              }
              scheduler.trigger();
            }
            gateway.send(connId, jsonRpcResult(parsed.id, { ok: true }));
            return;
          }

          case 'session.events': {
            const processed = leaseStore.processSessionEvents(
              lease.id,
              lease.epoch,
              parsed.params.events,
              (ev) => {
                runPorts?.appendSessionEvent?.({
                  runId: lease.runId,
                  sessionRowId: lease.sessionRowId,
                  seq: ev.seq,
                  kind: normalizeConsoleEventKind(ev.kind),
                  payload: sanitizeConsoleEventPayload(ev.payload),
                  occurredAt: parseOccurredAt(ev.occurredAt, now()),
                  ...(ev.sdkType !== undefined ? { sdkType: ev.sdkType } : {}),
                  ...(ev.eventId !== undefined ? { eventId: ev.eventId } : {}),
                  ...(ev.parentEventId !== undefined ? { parentEventId: ev.parentEventId } : {}),
                });
              },
              runPorts?.runInTransaction,
            )!;
            gateway.send(connId, jsonRpcResult(parsed.id, processed));
            return;
          }

          case 'usage.report': {
            runPorts?.recordUsage?.({
              runId: lease.runId,
              sessionRowId: lease.sessionRowId,
              role: lease.role,
              aiCredits: parsed.params.aiCredits ?? null,
              premiumRequests: parsed.params.premiumRequests ?? null,
              source: parsed.params.source,
            });
            gateway.send(connId, jsonRpcResult(parsed.id, { ok: true }));
            return;
          }

          case 'git.pushed': {
            if (!lease.offer.pushBranch || parsed.params.branch !== lease.offer.branchName) {
              gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Push branch not permitted for lease'));
              return;
            }
            runPorts?.confirmPush?.({
              runId: lease.runId,
              leaseId: lease.id,
              sessionRowId: lease.sessionRowId,
              branch: parsed.params.branch,
              baseSha: parsed.params.baseSha,
              headSha: parsed.params.headSha,
              changedFiles: sanitizeChangedFiles(parsed.params.changedFiles),
            });
            gateway.send(connId, jsonRpcResult(parsed.id, { ok: true }));
            return;
          }
        }
      }

      case 'session.activity_batch': {
        if (!conn.authenticated) {
          gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Authentication required'));
          scheduleClose(connId, false);
          return;
        }
        gateway.send(connId, jsonRpcError(parsed.id, RPC_METHOD_NOT_FOUND, 'Method not found'));
        return;
      }
    }
  }

  const gateway = createGatewaySupervisor({
    artifactDir: options.artifactDir,
    ...omitUndefined({
      repoRoot: options.repoRoot,
      envBin: options.envBin,
      container: options.container,
      pinnedPort: options.pinnedPort,
      advertiseDirectAddresses: options.advertiseDirectAddresses,
      spawn: options.spawn,
      shutdownTimeoutMs: options.shutdownTimeoutMs,
      backoffBaseMs: options.backoffBaseMs,
      onLog,
    }),
    loadLaunchConfig: () => {
      const { secretHex } = store.ensureGatewayKey();
      const settings = store.getSettings();
      return {
        secretHex,
        port: settings.gatewayPort,
        relayMode: settings.relayMode,
        relayUrl: settings.relayUrl,
      };
    },
    loadPolicy: () => {
      store.sweepExpiredPairings();
      const policy = store.policyKeys();
      lastAllowPairing = policy.allowPairing;
      return policy;
    },
    onReady: (boundPort) => {
      if (boundPort > 0 && options.pinnedPort == null) {
        store.saveGatewayPort(boundPort);
      }
      if (started) {
        triggerPendingArtifacts();
      }
    },
    onConnOpened: (event) => {
      activeConnections.set(event.connId, {
        runnerId: null,
        remoteKey: event.remoteKey,
        path: event.path,
        authenticated: event.authenticated,
      });
    },
    onFrame: handleFrame,
    onConnClosed: (connId) => {
      cancelPendingClose(connId);
      clearPendingForConn(connId);
      const conn = activeConnections.get(connId);
      activeConnections.delete(connId);
      if (conn?.runnerId && runnerConnections.get(conn.runnerId) === connId) {
        runnerConnections.delete(conn.runnerId);
      }
    },
    onReset: resetConnections,
  });

  function sweepExpiredPairings(): void {
    const swept = store.sweepExpiredPairings();
    const currentAllowPairing = store.hasActivePairing();
    if (swept > 0 || (lastAllowPairing && !currentAllowPairing)) {
      pushPolicy();
    }
  }

  function pollCopilotFlows(): Promise<void> {
    return copilotFlows.pollNext();
  }

  function triggerPendingArtifacts(): void {
    if (!workerArtifacts || artifactRetryPending) return;
    let ownerUserId: string | null;
    try {
      ownerUserId = resolveOwnerUserId();
    } catch (error) {
      logEvent('warn', 'BYOC_ARTIFACT_OWNER_UNRESOLVED', { 'byoc.event': 'artifact_retry' }, error);
      onLog?.('warn', 'Runner artifact retry could not resolve owner');
      return;
    }
    if (!ownerUserId) return;
    artifactRetryPending = workerArtifacts
      .publishPending({ id: ownerUserId }, gateway.status().endpointId)
      .catch((error: unknown) => {
        logEvent('warn', 'BYOC_ARTIFACT_RETRY_FAILED', { 'byoc.event': 'artifact_retry' }, error);
        onLog?.('warn', 'Runner artifact retry worker failed');
      })
      .finally(() => {
        artifactRetryPending = undefined;
      });
  }

  function stop(): void {
    started = false;
    stopObservingRunners?.();
    stopObservingRunners = null;
    if (pairingSweepTimer !== null) {
      clearInterval(pairingSweepTimer);
      pairingSweepTimer = null;
    }
    if (copilotPollTimer !== null) {
      clearInterval(copilotPollTimer);
      copilotPollTimer = null;
    }
    if (artifactRetryTimer !== null) {
      clearInterval(artifactRetryTimer);
      artifactRetryTimer = null;
    }
    if (schedulerTimer !== null) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    resetConnections();
  }

  return {
    start(): void {
      if (started) return;
      started = true;
      stopObservingRunners = observeByocRunners(() => runnerConnections.size);
      gateway.start();

      pairingSweepTimer = setInterval(() => {
        sweepExpiredPairings();
      }, pairingSweepIntervalMs);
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
        artifactRetryTimer = setInterval(() => {
          triggerPendingArtifacts();
        }, artifactRetryIntervalMs);
        artifactRetryTimer.unref();
      }

      schedulerTimer = setInterval(() => {
        scheduler.trigger();
      }, schedulerIntervalMs);
      schedulerTimer.unref();
    },

    stop,

    async close(): Promise<void> {
      stop();
      if (pollPending) {
        await pollPending;
      }
      if (artifactRetryPending) {
        await artifactRetryPending;
      }
      await gateway.stop();
      if (backgroundTasks.size > 0) {
        await Promise.allSettled([...backgroundTasks]);
      }
    },

    list(requester, sessionId): RunnersResponseDto {
      return {
        gateway: gateway.status(),
        settings: toSettingsDto(store.getSettings()),
        runners: store.listRunners(requester.id).map((runner) => toRunnerSummaryDto(runner, sessionId)),
      };
    },

    createPairing(requester): PairingCreatedDto {
      return domainSyncOperation('byoc.pairing', { 'byoc.event': 'create_pairing' }, () => {
        const addr = gateway.ticketAddresses();
        if (!addr) {
          throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        }
        const secret = randomBytes(32).toString('base64url');
        let ticket: string;
        try {
          ticket = encodePairingTicket({
            v: 1,
            gateway: addr,
            secret,
            instanceName,
          });
        } catch {
          throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        }
        const expiresAt = now() + PAIRING_TTL_MS;
        const pairing = store.createPairing(requester.id, sha256Hex(secret), expiresAt);
        pushPolicy();
        logEvent('info', 'BYOC_PAIRING_CREATED', {
          'pairing.id': pairing.id,
          'byoc.event': 'create_pairing',
          'byoc.state': 'pending',
        });
        return {
          pairingId: pairing.id,
          ticket,
          expiresAt: pairing.expiresAt,
        };
      });
    },

    getPairing(requester, pairingId): PairingStatusDto {
      const pairing = store.getPairing(requester.id, pairingId);
      if (!pairing) {
        throw new ApiFailure('NOT_FOUND');
      }
      return {
        pairingId: pairing.id,
        state: pairing.state,
        expiresAt: pairing.expiresAt,
        runnerId: pairing.runnerId,
      };
    },

    cancelPairing(requester, pairingId): void {
      const cancelled = store.cancelPairing(requester.id, pairingId);
      if (!cancelled) {
        throw new ApiFailure('NOT_FOUND');
      }
      pushPolicy();
    },

    updateRunner(requester, runnerId, patch, sessionId): RunnerSummaryDto {
      const before = store.getRunner(requester.id, runnerId);
      if (!before) {
        throw new ApiFailure('NOT_FOUND');
      }
      let sanitizedName: string | undefined;
      if (patch.name !== undefined) {
        try {
          sanitizedName = sanitizeRunnerName(patch.name);
        } catch {
          throw new ApiFailure('INVALID_REQUEST');
        }
      }
      const updated = store.updateRunner(
        requester.id,
        runnerId,
        omitUndefined({ name: sanitizedName, isDefault: patch.isDefault }),
      )!;
      if (updated.metadataRevision !== before.metadataRevision) {
        publishRunnerAsync(requester, updated);
      }
      return toRunnerSummaryDto(updated, sessionId);
    },

    unpairRunner(requester, runnerId): RunnerUnpairedDto {
      const before = store.getRunner(requester.id, runnerId);
      if (!before) {
        throw new ApiFailure('NOT_FOUND');
      }
      const wasUnpaired = before.state === 'unpaired';
      const revokedLeases = leaseStore.revokeRunnerLeases(runnerId, 'RUNNER_UNPAIRED');
      store.setCopilotTokenLent(runnerId, false);
      const result = store.unpairRunner(runnerId, requester.id)!;
      const activeConnId = runnerConnections.get(runnerId);
      pushPolicy();
      if (activeConnId) {
        clearPendingForConn(activeConnId);
        runnerConnections.delete(runnerId);
        gateway.send(activeConnId, jsonRpcNotification('runner.unpaired', { runnerId }));
        scheduleClose(activeConnId, true);
      }
      for (const revoked of revokedLeases) {
        runPorts?.onLeaseChanged?.(revoked);
      }
      rotateUnpairedTokens(result.priorTokens, result.canceledFlowTokens);
      if (!wasUnpaired) {
        publishRunnerAsync(requester, result.runner);
      }
      scheduler.trigger();
      return {
        runnerId: result.runner.id,
        state: 'unpaired',
      };
    },

    async updateSettings(_requester, input): Promise<ByocSettingsDto> {
      const nextRelayUrl = input.relayMode === 'url' ? validateRelayUrl(input.relayUrl) : null;
      const before = store.getSettings();
      const updated = store.updateSettings({
        version: input.version,
        relayMode: input.relayMode,
        relayUrl: nextRelayUrl,
        ...omitUndefined({ accountSessionLimit: input.accountSessionLimit }),
      });
      if (updated.relayMode !== before.relayMode || updated.relayUrl !== before.relayUrl) {
        let notified = false;
        if (updated.relayMode === 'url' || updated.relayMode === 'none') {
          const notification = jsonRpcNotification('gateway.relay_updated', {
            relay: updated.relayMode === 'url' ? updated.relayUrl : null,
          });
          for (const connId of runnerConnections.values()) {
            gateway.send(connId, notification);
            notified = true;
          }
        }
        resetConnections();
        if (notified && closeDelayMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, closeDelayMs);
            timer.unref();
          });
        }
        await gateway.restart();
      } else if (updated.accountSessionLimit !== before.accountSessionLimit) {
        scheduler.trigger();
      }
      return toSettingsDto(updated);
    },

    startCopilotGrant(requester, sessionId, runnerId): Promise<RunnerFlowStart> {
      return copilotFlows.start(requester, sessionId, runnerId);
    },

    getCopilotGrantStatus(requester, sessionId, runnerId, flowId): FlowStatus {
      return copilotFlows.status(requester, sessionId, runnerId, flowId);
    },

    completeCopilotGrant(requester, sessionId, runnerId, flowId): RunnerSummaryDto {
      const runner = copilotFlows.complete(requester, sessionId, runnerId, flowId);
      const activeConnId = runnerConnections.get(runner.id);
      if (activeConnId) {
        gateway.send(activeConnId, jsonRpcNotification('pairing.updated', { state: 'paired' }));
      }
      publishRunnerAsync(requester, runner);
      scheduler.trigger();
      return toRunnerSummaryDto(runner, sessionId);
    },

    cancelCopilotGrant(requester, sessionId, runnerId, flowId): void {
      copilotFlows.cancel(requester, sessionId, runnerId, flowId);
    },

    sweepExpiredPairings,
    pollCopilotFlows,
    runSchedulerPass: () => scheduler.trigger(),

    enqueueLease(input): ByocLeaseRecord {
      return domainSyncOperation(
        'byoc.lease',
        {
          'run.id': input.runId,
          'runner.id': input.runnerId,
          'session.row_id': input.sessionRowId,
          'session.role': input.role,
          'byoc.event': 'enqueue',
        },
        () => {
          const created = leaseStore.enqueueLease(input);
          scheduler.trigger();
          return leaseStore.getLease(created.id) ?? created;
        },
      );
    },

    getLease(leaseId): ByocLeaseRecord | null {
      return leaseStore.getLease(leaseId);
    },

    getActiveLeaseForSession(sessionRowId): ByocLeaseRecord | null {
      return leaseStore.getActiveLeaseForSession(sessionRowId);
    },

    async revokeRunLeases(runId, reason): Promise<void> {
      const affectedRunners = domainSyncOperation(
        'byoc.lease',
        {
          'run.id': runId,
          'byoc.event': 'revoke',
          'reason.code': reason,
        },
        () => {
          const revoked = leaseStore.revokeRunLeases(runId, reason);
          options.mcpGateway?.closeForRun(runId);
          builtinTools.clearRun(runId);
          const runners = new Set<string>();
          for (const lease of revoked) {
            runners.add(lease.runnerId);
            if (lease.acceptedAt !== null) {
              recordSessionFinished(lease.role, 'cancelled', 'byoc');
            }
            runPorts?.onLeaseChanged?.(lease);
            if (lease.offeredAt !== null) {
              sendLeaseRevoke(lease, reason);
            }
          }
          return runners;
        },
      );
      for (const runnerId of affectedRunners) {
        await tokenBroker.rotateIfLent(runnerId, 'run_stopped');
      }
      scheduler.trigger();
    },

    listOpenQuestions(runId): ByocQuestionRecord[] {
      return leaseStore.listOpenQuestions(runId);
    },

    answerQuestion(requester, runId, questionId, answer): ByocQuestionRecord {
      const ownerUserId = resolveOwnerUserId();
      if (ownerUserId !== null && requester.id !== ownerUserId) {
        throw new ApiFailure('NOT_FOUND');
      }
      const { question, lease } = leaseStore.answerQuestion(runId, questionId, answer);
      runPorts?.onLeaseChanged?.(lease);
      const connId = runnerConnections.get(lease.runnerId);
      if (connId && (lease.state === 'active' || lease.state === 'waiting_owner')) {
        sendQuestionAnswer(connId, lease, question);
      }
      return question;
    },

    availableRunnersForRun(requester): ByocRunOptionRunner[] {
      return store.listRunners(requester.id).map((runner) => ({
        id: runner.id,
        name: runner.name,
        online: isRunnerOnline(runner),
        linkPath: runner.linkPath,
        capacity: runner.capacity,
        runningSessions: runner.runningSessions,
        engineAvailable: runner.engineAvailable,
        isDefault: runner.isDefault,
        state: runner.state as 'needs_copilot' | 'paired',
        copilotGrantState: runner.copilotGrantState,
      }));
    },

    recordToolAudit(entry): void {
      leaseStore.recordToolAudit(entry);
    },
  };
}
