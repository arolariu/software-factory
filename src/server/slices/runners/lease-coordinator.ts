import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import {
  domainSyncOperation,
  recordSessionFinished,
  recordSessionStarted,
} from '../../core/telemetry/domain.js';
import { redactSecrets } from '../runs/runtimes/factory-managed/redact.js';
import type { LocalSessionEventKind } from '../runs/types.js';
import type { McpGateway } from '../mcp-gateway/module.js';
import {
  CONSOLE_TRUNCATION_SUFFIX,
  MAX_CONSOLE_PAYLOAD_BYTES,
  SANITIZE_CONTROL_CHARS_PATTERN,
  VALID_CONSOLE_EVENT_KINDS,
} from './constants.js';
import type { GatewayBridge } from './gateway-bridge.js';
import { toLeaseOfferParams } from './leases.js';
import { parseLeaseOfferResult } from './protocol/protocol.js';
import { createByocScheduler } from './scheduler.js';
import type { ByocStore, LeasesQuestionsStore } from './store/store.js';
import type { ByocTokenBroker } from './token-broker.js';
import type { ByocBuiltinTools } from './tools.js';
import type {
  ByocLeaseRecord,
  ByocQuestionRecord,
  ByocRunPorts,
  GitChangedFile,
  GitPushedParams,
  HeldSessionSummary,
  NewByocLeaseInput,
  SessionEventItem,
  SessionStateParams,
  UsageReportParams,
} from './types.js';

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

  const boundaries: number[] = [0];
  let offset = 0;
  for (const ch of redactedText) {
    offset += ch.length;
    boundaries.push(offset);
    if (boundaries.length > MAX_CONSOLE_PAYLOAD_BYTES) break;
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

/** Redacts secrets and caps a runner `session.events` payload to `4 KiB` without splitting surrogate pairs. */
export function sanitizeConsoleEventPayload(raw: unknown): Record<string, unknown> {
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

/** Normalizes an inbound `session.events` `kind` string to a known {@link LocalSessionEventKind}. */
export function normalizeConsoleEventKind(kind: string): LocalSessionEventKind {
  return VALID_CONSOLE_EVENT_KINDS.has(kind) ? (kind as LocalSessionEventKind) : 'status';
}

/** Parses an ISO-8601 `occurredAt` string, falling back to `fallback` when malformed. */
export function parseOccurredAt(raw: string, fallback: number): number {
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Strips control characters and bounds `git.pushed` changed-file path and status strings. */
export function sanitizeChangedFiles(files: readonly GitChangedFile[]): GitChangedFile[] {
  return files.map((file) => ({
    path: file.path.replace(SANITIZE_CONTROL_CHARS_PATTERN, '').trim().slice(0, 1024),
    status: file.status.replace(SANITIZE_CONTROL_CHARS_PATTERN, '').trim().slice(0, 32),
  }));
}

/** Dependencies for {@link createLeaseCoordinator}. */
export interface LeaseCoordinatorDeps {
  readonly store: Pick<ByocStore, 'getSettings' | 'getRunnerById' | 'listActiveRunners'>;
  readonly leases: LeasesQuestionsStore;
  readonly tokenBroker: ByocTokenBroker;
  readonly builtinTools: ByocBuiltinTools;
  readonly getBridge: () => GatewayBridge;
  readonly resolveOwnerUserId: () => string | null;
  readonly trackBackground: (promise: Promise<void>) => void;
  readonly mcpGateway?: Pick<McpGateway, 'closeForRun'> | undefined;
  readonly runPorts?: ByocRunPorts | undefined;
  readonly offerTimeoutMs?: number | undefined;
  readonly lapseWindowMs?: number | undefined;
  readonly now: () => number;
}

/** Coordinator managing BYOC lease dispatch, reconnect readoption, owner questions, revocations, and session callbacks. */
export interface LeaseCoordinator {
  runSchedulerPass(): void;
  enqueueLease(input: NewByocLeaseInput): ByocLeaseRecord;
  getLease(leaseId: string): ByocLeaseRecord | null;
  getActiveLeaseForSession(sessionRowId: string): ByocLeaseRecord | null;
  revokeRunLeases(runId: string, reason: string): Promise<void>;
  listOpenQuestions(runId: string): ByocQuestionRecord[];
  answerQuestion(requester: Requester, runId: string, questionId: string, answer: string): ByocQuestionRecord;
  reconcileAfterHello(
    connId: string,
    runnerId: string,
    heldSessions: readonly HeldSessionSummary[],
    reconciled: { readopted: ByocLeaseRecord[]; missing: ByocLeaseRecord[] },
  ): void;
  handleSessionState(runnerId: string, lease: ByocLeaseRecord, params: SessionStateParams): void;
  handleSessionEvents(lease: ByocLeaseRecord, events: readonly SessionEventItem[]): { ackedSeq: number };
  handleUsageReport(lease: ByocLeaseRecord, params: UsageReportParams): void;
  handleGitPushed(lease: ByocLeaseRecord, params: GitPushedParams): boolean;
}

/** Creates the BYOC lease coordinator wiring the FIFO scheduler, question delivery, and token rotation hooks. */
export function createLeaseCoordinator(deps: LeaseCoordinatorDeps): LeaseCoordinator {
  const {
    store,
    leases,
    tokenBroker,
    builtinTools,
    getBridge,
    resolveOwnerUserId,
    trackBackground,
    mcpGateway,
    runPorts,
    offerTimeoutMs,
    lapseWindowMs,
    now,
  } = deps;

  function sendLeaseOffer(lease: ByocLeaseRecord): boolean {
    const bridge = getBridge();
    if (!bridge.isRunnerConnected(lease.runnerId)) return false;
    return domainSyncOperation(
      'byoc.lease',
      {
        'run.id': lease.runId,
        'runner.id': lease.runnerId,
        'session.row_id': lease.sessionRowId,
        'session.role': lease.role,
        'byoc.event': 'offer',
      },
      () =>
        bridge.sendOutboundOffer(lease, toLeaseOfferParams(lease), {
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
        }),
    );
  }

  function sendQuestionAnswer(connId: string, lease: ByocLeaseRecord, question: ByocQuestionRecord): void {
    if (question.answer === null) return;
    getBridge().sendOutboundQuestionAnswer(
      connId,
      lease.runnerId,
      {
        leaseId: lease.id,
        epoch: lease.epoch,
        sessionId: lease.sessionRowId,
        questionId: question.id,
        answer: question.answer,
      },
      () => {
        leases.markAnswerDelivered(question.id);
      },
    );
  }

  const scheduler = createByocScheduler({
    leases,
    getAccountSessionLimit: () => store.getSettings().accountSessionLimit,
    getRunner: (runnerId) => store.getRunnerById(runnerId),
    listRunners: () => store.listActiveRunners(),
    isRunnerConnected: (runnerId) => getBridge().isRunnerConnected(runnerId),
    sendOffer: sendLeaseOffer,
    onOfferCleared: (leaseId, epoch) => {
      getBridge().clearPendingOffer(leaseId, epoch);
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
    ...(offerTimeoutMs !== undefined ? { offerTimeoutMs } : {}),
    ...(lapseWindowMs !== undefined ? { lapseWindowMs } : {}),
  });

  return {
    runSchedulerPass(): void {
      scheduler.trigger();
    },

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
          const created = leases.enqueueLease(input);
          scheduler.trigger();
          return leases.getLease(created.id) ?? created;
        },
      );
    },

    getLease(leaseId): ByocLeaseRecord | null {
      return leases.getLease(leaseId);
    },

    getActiveLeaseForSession(sessionRowId): ByocLeaseRecord | null {
      return leases.getActiveLeaseForSession(sessionRowId);
    },

    async revokeRunLeases(runId, reason): Promise<void> {
      const bridge = getBridge();
      const affectedRunners = domainSyncOperation(
        'byoc.lease',
        {
          'run.id': runId,
          'byoc.event': 'revoke',
          'reason.code': reason,
        },
        () => {
          const revoked = leases.revokeRunLeases(runId, reason);
          mcpGateway?.closeForRun(runId);
          builtinTools.clearRun(runId);
          const runners = new Set<string>();
          for (const lease of revoked) {
            runners.add(lease.runnerId);
            if (lease.acceptedAt !== null) {
              recordSessionFinished(lease.role, 'cancelled', 'byoc');
            }
            runPorts?.onLeaseChanged?.(lease);
            if (lease.offeredAt !== null) {
              bridge.sendOutboundRevoke(lease.runnerId, {
                leaseId: lease.id,
                epoch: lease.epoch,
                reason,
              });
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
      return leases.listOpenQuestions(runId);
    },

    answerQuestion(requester, runId, questionId, answer): ByocQuestionRecord {
      const ownerUserId = resolveOwnerUserId();
      if (ownerUserId !== null && requester.id !== ownerUserId) {
        throw new ApiFailure('NOT_FOUND');
      }
      const { question, lease } = leases.answerQuestion(runId, questionId, answer);
      runPorts?.onLeaseChanged?.(lease);
      const connId = getBridge().getRunnerConnId(lease.runnerId);
      if (connId && (lease.state === 'active' || lease.state === 'waiting_owner')) {
        sendQuestionAnswer(connId, lease, question);
      }
      return question;
    },

    reconcileAfterHello(connId, runnerId, heldSessions, reconciled): void {
      const bridge = getBridge();
      const readoptedIds = new Set(reconciled.readopted.map((lease) => lease.id));
      if (reconciled.readopted.length > 0 || reconciled.missing.length > 0) {
        domainSyncOperation(
          'byoc.lease',
          {
            'runner.id': runnerId,
            'byoc.event': 'readopt',
            count: reconciled.readopted.length,
          },
          () => {
            for (const readopted of reconciled.readopted) {
              runPorts?.onLeaseChanged?.(readopted);
              for (const pendingAnswer of leases.listUndeliveredAnswers(readopted.id)) {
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
        const existing = leases.getLease(held.leaseId);
        const revokeEpoch = existing && existing.epoch > held.epoch ? existing.epoch : held.epoch;
        bridge.sendOutboundRevokeOnConn(connId, {
          leaseId: held.leaseId,
          epoch: revokeEpoch,
          reason: 'LEASE_NOT_CURRENT',
        });
      }
      if (reconciled.missing.length > 0 && leases.countActiveLeasesForRunner(runnerId) === 0) {
        trackBackground(tokenBroker.rotateIfLent(runnerId, 'idle'));
      }
      scheduler.trigger();
    },

    handleSessionState(runnerId, lease, params): void {
      const updatedLease = leases.updateSessionState(lease.id, lease.epoch, {
        state: params.state,
        resultSha: params.resultSha,
        errorCode: params.errorCode,
        errorCategory: params.errorCategory,
        errorNote: params.errorNote,
      })!;
      runPorts?.onLeaseChanged?.(updatedLease);
      if (updatedLease.state === 'completed' || updatedLease.state === 'failed') {
        recordSessionFinished(
          updatedLease.role,
          updatedLease.state === 'completed' ? 'success' : 'failure',
          'byoc',
        );
        if (leases.countActiveLeasesForRunner(runnerId) === 0) {
          trackBackground(tokenBroker.rotateIfLent(runnerId, 'idle'));
        }
        scheduler.trigger();
      }
    },

    handleSessionEvents(lease, events): { ackedSeq: number } {
      return leases.processSessionEvents(
        lease.id,
        lease.epoch,
        events,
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
    },

    handleUsageReport(lease, params): void {
      runPorts?.recordUsage?.({
        runId: lease.runId,
        sessionRowId: lease.sessionRowId,
        role: lease.role,
        aiCredits: params.aiCredits ?? null,
        premiumRequests: params.premiumRequests ?? null,
        source: params.source,
      });
    },

    handleGitPushed(lease, params): boolean {
      if (!lease.offer.pushBranch || params.branch !== lease.offer.branchName) {
        return false;
      }
      runPorts?.confirmPush?.({
        runId: lease.runId,
        leaseId: lease.id,
        sessionRowId: lease.sessionRowId,
        branch: params.branch,
        baseSha: params.baseSha,
        headSha: params.headSha,
        changedFiles: sanitizeChangedFiles(params.changedFiles),
      });
      return true;
    },
  };
}
