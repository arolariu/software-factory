import type { Requester } from '../../../shared/core/types.js';
import type { GatewayStatusDto, LinkPath } from '../../../shared/slices/runners/schemas.js';
import { sha256Hex } from '../../core/security/digest.js';
import { domainSyncOperation } from '../../core/telemetry/domain.js';
import { logEvent } from '../../core/telemetry/logger.js';
import type { Tokens } from '../identity/credentials.js';
import type { RunLoadoutStore } from '../loadouts/module.js';
import type { McpGateway } from '../mcp-gateway/module.js';
import {
  HEARTBEAT_INTERVAL_SECS,
  PROTOCOL_VERSION,
  RPC_INVALID_PAIRING,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
  RPC_RUNNER_MISMATCH,
  RPC_UNSUPPORTED_PROTOCOL,
  RUNNER_CAPABILITIES,
} from './constants.js';
import {
  createGatewaySupervisor,
  type GatewayAddr,
  type GatewaySpawnFn,
} from './gateway-supervisor.js';
import type { LeaseCoordinator } from './lease-coordinator.js';
import {
  jsonRpcError,
  jsonRpcLeaseNotCurrentError,
  jsonRpcNotification,
  jsonRpcRequest,
  jsonRpcResult,
  parseJsonRpcMessage,
  parseOkResult,
  sanitizeRunnerName,
  sanitizeVersion,
} from './protocol/protocol.js';
import type { ByocStore, LeasesQuestionsStore } from './store/store.js';
import { TokenBrokerError, type ByocTokenBroker } from './token-broker.js';
import type { ByocBuiltinTools } from './tools.js';
import type {
  ByocLeaseRecord,
  JsonRpcErrorObject,
  LeaseOfferParams,
  LeaseRevokeParams,
  QuestionAnswerParams,
  RunnerRecord,
} from './types.js';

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

/** Dependencies for {@link createGatewayBridge}. */
export interface GatewayBridgeDeps {
  readonly artifactDir: string;
  readonly repoRoot?: string | undefined;
  readonly envBin?: string | undefined;
  readonly container?: boolean | undefined;
  readonly pinnedPort?: number | null | undefined;
  readonly advertiseDirectAddresses?: readonly string[] | undefined;
  readonly spawn?: GatewaySpawnFn | undefined;
  readonly shutdownTimeoutMs?: number | undefined;
  readonly backoffBaseMs?: number | undefined;
  readonly closeDelayMs: number;
  readonly instanceName: string;
  readonly store: ByocStore;
  readonly leases: LeasesQuestionsStore;
  readonly getTokenBroker: () => ByocTokenBroker;
  readonly builtinTools: ByocBuiltinTools;
  readonly getLeaseCoordinator: () => LeaseCoordinator;
  readonly runLoadouts?: Pick<RunLoadoutStore, 'getManifest' | 'readBlobChunk'> | undefined;
  readonly mcpGateway?: Pick<McpGateway, 'callTool' | 'readResultBlobChunk' | 'closeForRun'> | undefined;
  readonly isRunActive: (runId: string) => boolean;
  readonly isStarted: () => boolean;
  readonly onLeaseChanged?: ((lease: ByocLeaseRecord) => void) | undefined;
  readonly onGatewayReady: () => void;
  readonly publishRunnerAsync: (requester: Requester, runner: RunnerRecord) => void;
  readonly rotateUnpairedTokens: (priorTokens: Tokens | null, canceledFlowTokens: readonly Tokens[]) => void;
  readonly trackBackground: (promise: Promise<void>) => void;
  readonly onLog?: ((level: 'warn' | 'error', message: string) => void) | undefined;
}

/** Bridge managing `factory-gateway` connections, outbound JSON-RPC Correlation, and inbound frame dispatch. */
export interface GatewayBridge {
  startGateway(): void;
  restartGateway(): Promise<void>;
  stopGateway(): Promise<void>;
  status(): GatewayStatusDto;
  ticketAddresses(): GatewayAddr | null;
  pushPolicy(): void;
  sweepExpiredPairings(): void;
  resetConnections(): void;
  connectedRunnerCount(): number;
  isRunnerConnected(runnerId: string): boolean;
  getRunnerConnId(runnerId: string): string | undefined;
  sendToRunner(runnerId: string, line: string): boolean;
  broadcastRunnerNotification(line: string): boolean;
  disconnectUnpairedRunner(runnerId: string): void;
  sendOutboundOffer(
    lease: ByocLeaseRecord,
    params: LeaseOfferParams,
    callbacks: {
      onResult: (result: unknown) => void;
      onError: (error: JsonRpcErrorObject) => void;
    },
  ): boolean;
  clearPendingOffer(leaseId: string, epoch: number): void;
  sendOutboundRevoke(runnerId: string, params: LeaseRevokeParams): void;
  sendOutboundRevokeOnConn(connId: string, params: LeaseRevokeParams): void;
  sendOutboundQuestionAnswer(
    connId: string,
    runnerId: string,
    params: QuestionAnswerParams,
    onOk: () => void,
  ): void;
}

const offerKey = (leaseId: string, epoch: number) => `${leaseId}:${epoch}`;

/** Creates the `factory-gateway` connection and JSON-RPC frame bridge. */
export function createGatewayBridge(deps: GatewayBridgeDeps): GatewayBridge {
  const {
    store,
    leases,
    getTokenBroker,
    builtinTools,
    getLeaseCoordinator,
    runLoadouts,
    mcpGateway,
    isRunActive,
    isStarted,
    onLeaseChanged,
    onGatewayReady,
    publishRunnerAsync,
    rotateUnpairedTokens,
    trackBackground,
    closeDelayMs,
    instanceName,
    onLog,
  } = deps;

  const activeConnections = new Map<string, ActiveConnection>();
  const runnerConnections = new Map<string, string>();
  const pendingCloses = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingOutbound = new Map<string, PendingOutboundRequest>();
  const pendingOfferRpcKeys = new Map<string, string>();
  let nextOutboundRpcId = 1;
  let lastAllowPairing = false;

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

  function clearPendingForConn(connId: string): void {
    for (const [rpcKey, entry] of [...pendingOutbound]) {
      if (entry.connId !== connId) continue;
      pendingOutbound.delete(rpcKey);
      if (entry.offerKey && pendingOfferRpcKeys.get(entry.offerKey) === rpcKey) {
        pendingOfferRpcKeys.delete(entry.offerKey);
      }
    }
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

    const coordinator = getLeaseCoordinator();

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
        const reconciled = leases.reconcileHeldSessions(updated.id, heldSessions);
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

        coordinator.reconcileAfterHello(connId, updated.id, heldSessions, reconciled);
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
        gateway.send(connId, jsonRpcResult(parsed.id, { ok: true, pairingState: updated.state }));
        coordinator.runSchedulerPass();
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

        const revokedLeases = leases.revokeRunnerLeases(runner.id, 'RUNNER_UNPAIRED');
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
          onLeaseChanged?.(revoked);
        }
        rotateUnpairedTokens(unpaired.priorTokens, unpaired.canceledFlowTokens);
        publishRunnerAsync({ id: unpaired.runner.userId }, unpaired.runner);
        coordinator.runSchedulerPass();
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
        const validation = leases.validateCurrentLease(runnerId, parsed.params.leaseId, parsed.params.epoch);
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
            if (!runLoadouts || parsed.params.loadoutDigest !== lease.offer.loadoutDigest) {
              gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Loadout not found'));
              return;
            }
            const manifest = runLoadouts.getManifest(lease.runId, lease.role, parsed.params.loadoutDigest);
            if (!manifest) {
              gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Loadout not found'));
              return;
            }
            gateway.send(connId, jsonRpcResult(parsed.id, { digest: manifest.digest, manifest }));
            return;
          }

          case 'blob.get': {
            const chunk =
              runLoadouts?.readBlobChunk(
                lease.runId,
                lease.role,
                parsed.params.sha256,
                parsed.params.offset,
                parsed.params.length,
              ) ??
              mcpGateway?.readResultBlobChunk(
                lease.id,
                parsed.params.sha256,
                parsed.params.offset,
                parsed.params.length,
              ) ??
              null;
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
                const issued = await getTokenBroker().issueToken({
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
                const recheck = leases.validateCurrentLease(runnerId, lease.id, lease.epoch);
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
              if (runLoadouts) {
                const manifest = runLoadouts.getManifest(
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
            if (!mcpGateway) {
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
            coordinator.handleSessionState(runnerId, lease, parsed.params);
            gateway.send(connId, jsonRpcResult(parsed.id, { ok: true }));
            return;
          }

          case 'session.events': {
            const processed = coordinator.handleSessionEvents(lease, parsed.params.events);
            gateway.send(connId, jsonRpcResult(parsed.id, processed));
            return;
          }

          case 'usage.report': {
            coordinator.handleUsageReport(lease, parsed.params);
            gateway.send(connId, jsonRpcResult(parsed.id, { ok: true }));
            return;
          }

          case 'git.pushed': {
            if (!coordinator.handleGitPushed(lease, parsed.params)) {
              gateway.send(connId, jsonRpcError(parsed.id, RPC_INVALID_REQUEST, 'Push branch not permitted for lease'));
              return;
            }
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
    artifactDir: deps.artifactDir,
    ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
    ...(deps.envBin !== undefined ? { envBin: deps.envBin } : {}),
    ...(deps.container !== undefined ? { container: deps.container } : {}),
    ...(deps.pinnedPort !== undefined ? { pinnedPort: deps.pinnedPort } : {}),
    ...(deps.advertiseDirectAddresses !== undefined
      ? { advertiseDirectAddresses: deps.advertiseDirectAddresses }
      : {}),
    ...(deps.spawn !== undefined ? { spawn: deps.spawn } : {}),
    ...(deps.shutdownTimeoutMs !== undefined ? { shutdownTimeoutMs: deps.shutdownTimeoutMs } : {}),
    ...(deps.backoffBaseMs !== undefined ? { backoffBaseMs: deps.backoffBaseMs } : {}),
    ...(onLog !== undefined ? { onLog } : {}),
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
      if (boundPort > 0 && deps.pinnedPort == null) {
        store.saveGatewayPort(boundPort);
      }
      if (isStarted()) {
        onGatewayReady();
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

  return {
    startGateway: () => gateway.start(),
    restartGateway: () => gateway.restart(),
    stopGateway: () => gateway.stop(),
    status: () => gateway.status(),
    ticketAddresses: () => gateway.ticketAddresses(),
    pushPolicy,

    sweepExpiredPairings(): void {
      const swept = store.sweepExpiredPairings();
      const currentAllowPairing = store.hasActivePairing();
      if (swept > 0 || (lastAllowPairing && !currentAllowPairing)) {
        pushPolicy();
      }
    },

    resetConnections,
    connectedRunnerCount: () => runnerConnections.size,
    isRunnerConnected: (runnerId) => runnerConnections.has(runnerId),
    getRunnerConnId: (runnerId) => runnerConnections.get(runnerId),

    sendToRunner(runnerId, line): boolean {
      const connId = runnerConnections.get(runnerId);
      return connId ? gateway.send(connId, line) : false;
    },

    broadcastRunnerNotification(line): boolean {
      let notified = false;
      for (const connId of runnerConnections.values()) {
        gateway.send(connId, line);
        notified = true;
      }
      return notified;
    },

    disconnectUnpairedRunner(runnerId): void {
      const activeConnId = runnerConnections.get(runnerId);
      if (!activeConnId) return;
      clearPendingForConn(activeConnId);
      runnerConnections.delete(runnerId);
      gateway.send(activeConnId, jsonRpcNotification('runner.unpaired', { runnerId }));
      scheduleClose(activeConnId, true);
    },

    sendOutboundOffer(lease, params, callbacks): boolean {
      const connId = runnerConnections.get(lease.runnerId);
      if (!connId) return false;
      const rpcId = `sf-${nextOutboundRpcId++}`;
      const rpcKey = `${connId}:${rpcId}`;
      const key = offerKey(lease.id, lease.epoch);
      pendingOfferRpcKeys.set(key, rpcKey);
      pendingOutbound.set(rpcKey, {
        connId,
        runnerId: lease.runnerId,
        offerKey: key,
        onResult: callbacks.onResult,
        onError: callbacks.onError,
      });
      gateway.send(connId, jsonRpcRequest(rpcId, 'lease.offer', params));
      return true;
    },

    clearPendingOffer(leaseId, epoch): void {
      const key = offerKey(leaseId, epoch);
      const rpcKey = pendingOfferRpcKeys.get(key);
      if (rpcKey) {
        pendingOfferRpcKeys.delete(key);
        pendingOutbound.delete(rpcKey);
      }
    },

    sendOutboundRevoke(runnerId, params): void {
      const connId = runnerConnections.get(runnerId);
      if (!connId) return;
      const rpcId = `sf-${nextOutboundRpcId++}`;
      gateway.send(connId, jsonRpcRequest(rpcId, 'lease.revoke', params));
    },

    sendOutboundRevokeOnConn(connId, params): void {
      const rpcId = `sf-${nextOutboundRpcId++}`;
      gateway.send(connId, jsonRpcRequest(rpcId, 'lease.revoke', params));
    },

    sendOutboundQuestionAnswer(connId, runnerId, params, onOk): void {
      const rpcId = `sf-${nextOutboundRpcId++}`;
      const rpcKey = `${connId}:${rpcId}`;
      pendingOutbound.set(rpcKey, {
        connId,
        runnerId,
        onResult: (result) => {
          if (parseOkResult(result) !== null) onOk();
        },
        onError: () => {},
      });
      gateway.send(connId, jsonRpcRequest(rpcId, 'question.answer', params));
    },
  };
}
