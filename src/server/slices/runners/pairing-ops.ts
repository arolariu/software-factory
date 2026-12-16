import { randomBytes } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type {
  ByocSettingsDto,
  FlowStatus,
  PairingCreatedDto,
  PairingStatusDto,
  RunnersResponseDto,
  RunnerSummaryDto,
  RunnerUnpairedDto,
  UpdateByocSettingsBody,
} from '../../../shared/slices/runners/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { domainSyncOperation } from '../../core/telemetry/domain.js';
import { logEvent } from '../../core/telemetry/logger.js';
import type { Tokens } from '../identity/credentials.js';
import { githubDeviceApproval } from '../identity/device-flow.js';
import { sessionHash, type SetupStore } from '../settings/setup.js';
import {
  HTTPS_RELAY_URL_REGEX,
  ONLINE_WINDOW_MS,
  PAIRING_TTL_MS,
} from './constants.js';
import type { RunnerCopilotFlows, RunnerFlowStart } from './copilot-flows.js';
import type { GatewayBridge } from './gateway-bridge.js';
import {
  encodePairingTicket,
  jsonRpcNotification,
  sanitizeRunnerName,
} from './protocol/protocol.js';
import type { ByocStore, LeasesQuestionsStore } from './store/store.js';
import type {
  ByocLeaseRecord,
  ByocRunOptionRunner,
  ByocSettingsRecord,
  RunnerRecord,
} from './types.js';
import {
  buildWorkerArtifactSnapshotJson,
  type WorkerArtifactPublisher,
} from './worker-artifacts.js';

function omitUndefined<T extends Record<string, unknown>>(
  obj: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

/** Projects a persisted {@link ByocSettingsRecord} to its wire DTO. */
export function toSettingsDto(record: ByocSettingsRecord): ByocSettingsDto {
  return {
    version: record.version,
    relayMode: record.relayMode,
    relayUrl: record.relayUrl,
    accountSessionLimit: record.accountSessionLimit,
  };
}

/** Builds a read-only fallback resolver mapping the bound `setup.owner()` account to its `identities.user_id`. */
export function createDefaultOwnerUserIdResolver(
  db: SQLite.Database,
  setup: Pick<SetupStore, 'owner'>,
): () => string | null {
  const selectOwnerUserId = db.prepare<[string, string, string, string, string], { user_id: string }>(
    `SELECT user_id FROM identities
     WHERE provider = ? AND issuer IN (?, ?) AND subject = ?
     ORDER BY CASE WHEN issuer = ? THEN 0 ELSE 1 END
     LIMIT 1`,
  );
  return () => {
    const ownerAccount = setup.owner();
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
  };
}

/** Validates and normalizes an HTTPS `iroh-relay` URL, throwing `INVALID_REQUEST` when malformed. */
export function validateRelayUrl(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!HTTPS_RELAY_URL_REGEX.test(trimmed)) {
    throw new ApiFailure('INVALID_REQUEST');
  }
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.protocol !== 'https:') {
    throw new ApiFailure('INVALID_REQUEST');
  }
  return trimmed;
}

/** Dependencies for {@link createPairingOps}. */
export interface PairingOpsDeps {
  readonly store: ByocStore;
  readonly leases: Pick<LeasesQuestionsStore, 'revokeRunnerLeases'>;
  readonly copilotFlows: RunnerCopilotFlows;
  readonly workerArtifacts: WorkerArtifactPublisher | null;
  readonly getBridge: () => GatewayBridge;
  readonly triggerScheduler: () => void;
  readonly resolveOwnerUserId: () => string | null;
  readonly trackBackground: (promise: Promise<void>) => void;
  readonly onLeaseChanged?: ((lease: ByocLeaseRecord) => void) | undefined;
  readonly onLog?: ((level: 'warn' | 'error', message: string) => void) | undefined;
  readonly instanceName: string;
  readonly closeDelayMs: number;
  readonly now: () => number;
}

/** Pairing ticket, runner management, Copilot grant, and BYOC settings operations. */
export interface PairingOps {
  isRunnerOnline(runner: RunnerRecord): boolean;
  toRunnerSummaryDto(runner: RunnerRecord, sessionId?: string): RunnerSummaryDto;
  publishRunnerAsync(requester: Requester, runner: RunnerRecord): void;
  rotateUnpairedTokens(priorTokens: Tokens | null, canceledFlowTokens: readonly Tokens[]): void;
  triggerPendingArtifacts(): void;
  waitArtifactRetry(): Promise<void>;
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
  availableRunnersForRun(requester: Requester): ByocRunOptionRunner[];
  pollCopilotFlows(): Promise<void>;
}

/** Creates the pairing, runner CRUD, Copilot device-flow, artifact snapshot, and relay settings operations. */
export function createPairingOps(deps: PairingOpsDeps): PairingOps {
  const {
    store,
    leases,
    copilotFlows,
    workerArtifacts,
    getBridge,
    triggerScheduler,
    resolveOwnerUserId,
    trackBackground,
    onLeaseChanged,
    onLog,
    instanceName,
    closeDelayMs,
    now,
  } = deps;

  let artifactRetryPending: Promise<void> | undefined;

  function isRunnerOnline(runner: RunnerRecord): boolean {
    return (
      getBridge().isRunnerConnected(runner.id) &&
      runner.lastHeartbeatAt !== null &&
      now() - runner.lastHeartbeatAt < ONLINE_WINDOW_MS
    );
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

  function publishRunnerAsync(requester: Requester, runner: RunnerRecord): void {
    const gatewayId = getBridge().status().endpointId;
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

  function rotateUnpairedTokens(priorTokens: Tokens | null, canceledFlowTokens: readonly Tokens[]): void {
    if (priorTokens) {
      trackBackground(copilotFlows.rotateTokensBestEffort(priorTokens));
    }
    for (const tokens of canceledFlowTokens) {
      trackBackground(copilotFlows.rotateTokensBestEffort(tokens));
    }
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
      .publishPending({ id: ownerUserId }, getBridge().status().endpointId)
      .catch((error: unknown) => {
        logEvent('warn', 'BYOC_ARTIFACT_RETRY_FAILED', { 'byoc.event': 'artifact_retry' }, error);
        onLog?.('warn', 'Runner artifact retry worker failed');
      })
      .finally(() => {
        artifactRetryPending = undefined;
      });
  }

  return {
    isRunnerOnline,
    toRunnerSummaryDto,
    publishRunnerAsync,
    rotateUnpairedTokens,
    triggerPendingArtifacts,

    async waitArtifactRetry(): Promise<void> {
      if (artifactRetryPending) await artifactRetryPending;
    },

    list(requester, sessionId): RunnersResponseDto {
      return {
        gateway: getBridge().status(),
        settings: toSettingsDto(store.getSettings()),
        runners: store.listRunners(requester.id).map((runner) => toRunnerSummaryDto(runner, sessionId)),
      };
    },

    createPairing(requester): PairingCreatedDto {
      return domainSyncOperation('byoc.pairing', { 'byoc.event': 'create_pairing' }, () => {
        const bridge = getBridge();
        const addr = bridge.ticketAddresses();
        if (!addr) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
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
        bridge.pushPolicy();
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
      if (!pairing) throw new ApiFailure('NOT_FOUND');
      return {
        pairingId: pairing.id,
        state: pairing.state,
        expiresAt: pairing.expiresAt,
        runnerId: pairing.runnerId,
      };
    },

    cancelPairing(requester, pairingId): void {
      const cancelled = store.cancelPairing(requester.id, pairingId);
      if (!cancelled) throw new ApiFailure('NOT_FOUND');
      getBridge().pushPolicy();
    },

    updateRunner(requester, runnerId, patch, sessionId): RunnerSummaryDto {
      const before = store.getRunner(requester.id, runnerId);
      if (!before) throw new ApiFailure('NOT_FOUND');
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
      if (!before) throw new ApiFailure('NOT_FOUND');
      const wasUnpaired = before.state === 'unpaired';
      const revokedLeases = leases.revokeRunnerLeases(runnerId, 'RUNNER_UNPAIRED');
      store.setCopilotTokenLent(runnerId, false);
      const result = store.unpairRunner(runnerId, requester.id)!;
      const bridge = getBridge();
      bridge.pushPolicy();
      bridge.disconnectUnpairedRunner(runnerId);
      for (const revoked of revokedLeases) {
        onLeaseChanged?.(revoked);
      }
      rotateUnpairedTokens(result.priorTokens, result.canceledFlowTokens);
      if (!wasUnpaired) {
        publishRunnerAsync(requester, result.runner);
      }
      triggerScheduler();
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
      const bridge = getBridge();
      if (updated.relayMode !== before.relayMode || updated.relayUrl !== before.relayUrl) {
        let notified = false;
        if (updated.relayMode === 'url' || updated.relayMode === 'none') {
          const notification = jsonRpcNotification('gateway.relay_updated', {
            relay: updated.relayMode === 'url' ? updated.relayUrl : null,
          });
          notified = bridge.broadcastRunnerNotification(notification);
        }
        bridge.resetConnections();
        if (notified && closeDelayMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, closeDelayMs);
            timer.unref();
          });
        }
        await bridge.restartGateway();
      } else if (updated.accountSessionLimit !== before.accountSessionLimit) {
        triggerScheduler();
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
      getBridge().sendToRunner(runner.id, jsonRpcNotification('pairing.updated', { state: 'paired' }));
      publishRunnerAsync(requester, runner);
      triggerScheduler();
      return toRunnerSummaryDto(runner, sessionId);
    },

    cancelCopilotGrant(requester, sessionId, runnerId, flowId): void {
      copilotFlows.cancel(requester, sessionId, runnerId, flowId);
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

    pollCopilotFlows(): Promise<void> {
      return copilotFlows.pollNext();
    },
  };
}
