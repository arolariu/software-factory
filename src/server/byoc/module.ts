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
import { sha256Hex } from '../digest.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { CredentialVault, Tokens } from '../identity/credentials.js';
import { githubDeviceApproval, type createGitHubDeviceFlow } from '../identity/device-flow.js';
import type { RunnerCopilotGrantStore } from '../identity/runner-grants.js';
import { sessionHash, type SetupStore } from '../management/setup.js';
import type { ArtifactBranchStore } from '../repositories/artifact-branch-store.js';
import type { ArtifactGitHubService } from '../repositories/artifact-github.js';
import { domainSyncOperation, observeByocRunners } from '../telemetry/domain.js';
import { logEvent } from '../telemetry/logger.js';
import { createRunnerCopilotFlows, type RunnerFlowStart } from './copilot-flows.js';
import { createGatewaySupervisor, type GatewaySpawnFn } from './gateway-supervisor.js';
import {
  encodePairingTicket,
  HEARTBEAT_INTERVAL_SECS,
  jsonRpcError,
  jsonRpcNotification,
  jsonRpcResult,
  ONLINE_WINDOW_MS,
  PAIRING_TTL_MS,
  parseJsonRpcMessage,
  PROTOCOL_VERSION,
  RPC_INVALID_PAIRING,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
  RPC_RUNNER_MISMATCH,
  RPC_UNSUPPORTED_PROTOCOL,
  sanitizeRunnerName,
  sanitizeVersion,
} from './protocol.js';
import { createByocStore, type ByocSettingsRecord, type RunnerRecord } from './store.js';
import {
  buildWorkerArtifactSnapshotJson,
  createWorkerArtifactPublisher,
  type WorkerArtifactPublisher,
} from './worker-artifacts.js';

const DEFAULT_CLOSE_DELAY_MS = 50;
const DEFAULT_PAIRING_SWEEP_INTERVAL_MS = 10_000;
const DEFAULT_COPILOT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_ARTIFACT_RETRY_INTERVAL_MS = 30_000;
const DEFAULT_INSTANCE_NAME = 'Software Factory';
const HTTPS_RELAY_URL = /^https:\/\/[^\s]+$/;

interface ActiveConnection {
  runnerId: string | null;
  remoteKey: string;
  path: LinkPath | null;
  authenticated: boolean;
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
  registrationBinding: string;
  hostId?: string;
  device: ReturnType<typeof createGitHubDeviceFlow>;
  verifyIdentity: (tokens: Tokens) => Promise<{ subject: string }>;
  resolveIdentityId: (userId: string, host: string, subject: string) => string | null;
  resolveOwnerUserId?: () => string | null;
  branches?: Pick<ArtifactBranchStore, 'listForUser'>;
  artifacts?: Pick<ArtifactGitHubService, 'putArtifact'>;
  workerArtifacts?: WorkerArtifactPublisher;
  spawn?: GatewaySpawnFn;
  fetcher?: typeof fetch;
  now?: () => number;
  closeDelayMs?: number;
  pairingSweepIntervalMs?: number;
  copilotPollIntervalMs?: number;
  artifactRetryIntervalMs?: number;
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

export function createByocModule(options: ByocModuleOptions): ByocModule {
  const now = options.now ?? Date.now;
  const closeDelayMs = options.closeDelayMs ?? DEFAULT_CLOSE_DELAY_MS;
  const pairingSweepIntervalMs = options.pairingSweepIntervalMs ?? DEFAULT_PAIRING_SWEEP_INTERVAL_MS;
  const copilotPollIntervalMs = options.copilotPollIntervalMs ?? DEFAULT_COPILOT_POLL_INTERVAL_MS;
  const artifactRetryIntervalMs = options.artifactRetryIntervalMs ?? DEFAULT_ARTIFACT_RETRY_INTERVAL_MS;
  const instanceName = options.instanceName ?? DEFAULT_INSTANCE_NAME;
  const onLog = options.onLog;

  const store = createByocStore(options.db, options.vault, now, options.runnerGrants);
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

  let started = false;
  let lastAllowPairing = false;
  let stopObservingRunners: (() => void) | null = null;
  let pairingSweepTimer: ReturnType<typeof setInterval> | null = null;
  let copilotPollTimer: ReturnType<typeof setInterval> | null = null;
  let artifactRetryTimer: ReturnType<typeof setInterval> | null = null;
  let pollPending: Promise<void> | undefined;
  let artifactRetryPending: Promise<void> | undefined;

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
    const online =
      runnerConnections.has(runner.id) &&
      runner.lastHeartbeatAt !== null &&
      now() - runner.lastHeartbeatAt < ONLINE_WINDOW_MS;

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
        })!;

        const previousConnId = runnerConnections.get(updated.id);
        conn.runnerId = updated.id;
        runnerConnections.set(updated.id, connId);
        if (previousConnId && previousConnId !== connId) {
          const previousConn = activeConnections.get(previousConnId);
          if (previousConn) previousConn.runnerId = null;
          cancelPendingClose(previousConnId);
          gateway.closeConnection(previousConnId, false);
        }

        gateway.send(
          connId,
          jsonRpcResult(parsed.id, {
            protocolVersion: PROTOCOL_VERSION,
            runnerId: updated.id,
            pairingState: updated.state,
            heartbeatIntervalSecs: HEARTBEAT_INTERVAL_SECS,
          }),
        );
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

        const unpaired = store.unpairRunner(runner.id)!;

        const mappedConnId = runnerConnections.get(runner.id);
        if (mappedConnId) {
          runnerConnections.delete(runner.id);
          if (mappedConnId !== connId) {
            cancelPendingClose(mappedConnId);
            gateway.closeConnection(mappedConnId, true);
          }
        }

        pushPolicy();
        gateway.send(connId, jsonRpcResult(parsed.id, { ok: true }));
        scheduleClose(connId, false);
        rotateUnpairedTokens(unpaired.priorTokens, unpaired.canceledFlowTokens);
        publishRunnerAsync({ id: unpaired.runner.userId }, unpaired.runner);
        return;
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
      const result = store.unpairRunner(runnerId, requester.id)!;
      const activeConnId = runnerConnections.get(runnerId);
      pushPolicy();
      if (activeConnId) {
        runnerConnections.delete(runnerId);
        gateway.send(activeConnId, jsonRpcNotification('runner.unpaired', { runnerId }));
        scheduleClose(activeConnId, true);
      }
      rotateUnpairedTokens(result.priorTokens, result.canceledFlowTokens);
      if (!wasUnpaired) {
        publishRunnerAsync(requester, result.runner);
      }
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
        resetConnections();
        await gateway.restart();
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
      return toRunnerSummaryDto(runner, sessionId);
    },

    cancelCopilotGrant(requester, sessionId, runnerId, flowId): void {
      copilotFlows.cancel(requester, sessionId, runnerId, flowId);
    },

    sweepExpiredPairings,
    pollCopilotFlows,
  };
}
