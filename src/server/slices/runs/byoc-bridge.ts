import type { AnswerRunQuestionDto, ByocQuestionDto } from '../../../shared/slices/runs/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { LoadoutStore, RunLoadoutStore } from '../loadouts/module.js';
import type { McpGateway, ToolAuditEntry, ToolChangeDiff } from '../mcp-gateway/module.js';
import {
  TokenBrokerError,
  type ByocLeaseRecord,
  type ByocModule,
  type ByocRunPorts,
  type ReservePushBranchInput,
  type ValidatedLease,
} from '../runners/module.js';
import type { AccessIdentity } from './access.js';
import { createSdkEventNormalizer, type SdkEventNormalizer } from './activity/normalize.js';
import type { ActivityCategory, ActivityIngestPort, ActivityLevel, ActivityStatus } from './activity/types.js';
import { MAX_BYOC_NORMALIZERS } from './constants.js';
import { captureCost, costObservationMarker } from './costs.js';
import type { ByocEngineDeps } from './engine/engine.js';
import { toByocQuestionDto } from './reads.js';
import { byocBranchName, resolveInstructionPin, type ByocRuntimePort } from './runtimes/byoc/context.js';
import { isTerminal } from './states.js';
import type { RunEffects } from './store/run-effects.js';
import type { RunStore } from './store/store.js';
import {
  runStates,
  type AgentTaskState,
  type LocalSessionEventKind,
  type LocalTurnStatus,
  type RunRecord,
  type RunState,
} from './types.js';

/** Runtime bridge connecting the `runners` and `mcp-gateway` slices into active BYOC runs. */
export interface RunsByocBridge {
  isRunActive(runId: string): boolean;
  verifyRepositoryAccess(lease: ValidatedLease): void;
  reservePushBranch(input: ReservePushBranchInput): void;
  runPorts: ByocRunPorts;
  onToolChanged(runId: string, serverName: string, diff: ToolChangeDiff): void;
  onToolActivity(entry: ToolAuditEntry): void;
}

/** Optional BYOC runner, MCP gateway, and loadout wiring supplied to {@link createRuns}. */
export interface RunsByocDeps {
  byoc: () => ByocModule | undefined;
  mcpGateway?: () => Pick<McpGateway, 'closeForRun'> | undefined;
  loadouts?: Pick<LoadoutStore, 'preview'>;
  runLoadouts?: Pick<RunLoadoutStore, 'pinForRun' | 'getDigest' | 'getManifest'>;
  onBridgeReady?: (bridge: RunsByocBridge) => void;
}

/** Dependencies required to build the BYOC bridge and engine adapter. */
export interface CreateRunsByocBridgeDeps {
  readonly store: RunStore;
  readonly effects: RunEffects;
  readonly identity: AccessIdentity;
  readonly activityIngest: ActivityIngestPort;
  readonly byocDeps?: RunsByocDeps | undefined;
  publishRunChange(
    runId: string,
    change: { urgent: boolean; initial?: boolean; stateChanged?: boolean; versionBumped?: boolean },
  ): void;
  visibleRun(requester: Requester, runId: string): RunRecord;
  now(): number;
}

const LIVE_RUN_STATES: readonly RunState[] = runStates.filter(
  (state) => !isTerminal(state) && state !== 'stopping',
);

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

/**
 * Builds the {@link RunsByocBridge}, {@link ByocEngineDeps} adapter, and BYOC question-answering handler.
 */
export function createRunsByocBridge(deps: CreateRunsByocBridgeDeps) {
  const { store, effects, identity, activityIngest, byocDeps, publishRunChange, visibleRun, now } = deps;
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
      if (
        !run ||
        run.workMode !== 'byoc' ||
        run.syncMode !== 'owned' ||
        isTerminal(run.state) ||
        run.state === 'stopping'
      ) {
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
      const lease = byocDeps?.byoc()?.getLease?.(input.leaseId);
      const session = lease
        ? store.sessions(run.id).find((item) => item.id === lease.sessionRowId)
        : undefined;
      if (session?.headSha === input.headSha && store.localTurn(session.id)?.passKind === 'fix_piece') {
        throw new TokenBrokerError('PROVIDER_ERROR', 'An unchanged fix must not push the run branch.');
      }
      const subject = `push:${input.branch}:${input.headSha}`;
      const existing = effects.find(run.id, 'push_branch', subject);
      if (existing?.state === 'confirmed') return;
      if (existing?.state === 'uncertain' || existing?.state === 'failed') {
        throw new TokenBrokerError(
          'PROVIDER_ERROR',
          'Push branch effect is unsettled and cannot be retried blindly.',
        );
      }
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
        if (session?.headSha === input.headSha && store.localTurn(session.id)?.passKind === 'fix_piece') return;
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
        const isEnded =
          lease.state === 'completed' || lease.state === 'failed' || lease.state === 'revoked';
        store.atomic(() => {
          const turn = store.localTurn(lease.sessionRowId);
          if (turn) {
            store.updateLocalTurn(lease.sessionRowId, {
              status: turnStatus,
              // A partial lease report cannot supply a missing completion result for an unchanged fix.
              ...((lease.resultSha !== null || (turn.passKind === 'fix_piece' && lease.state === 'completed')) &&
                { resultSha: lease.resultSha }),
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
        publishRunChange(lease.runId, {
          urgent: isEnded || lease.state === 'waiting_owner',
          stateChanged: false,
        });
      },
      onRunnerLost(runId) {
        let transitioned = false;
        store.atomic(() => {
          const run = store.run(runId);
          if (!run || run.workMode !== 'byoc') return;
          transitioned = store.transition(runId, LIVE_RUN_STATES, 'needs_recovery', {
            attentionCode: 'RUNNER_LOST',
            attentionNote:
              'The paired runner went offline before completing the active lease. Recheck once a runner is online to resume or rebind.',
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
        appendByocSyntheticActivity(
          question.runId,
          question.sessionRowId,
          'status',
          {
            summary: 'Waiting for owner answer',
            questionId: question.id,
          },
          question.createdAt,
        );
        publishRunChange(question.runId, { urgent: true, stateChanged: false });
      },
    },
    onToolChanged(runId, serverName) {
      if (!store.run(runId)) return;
      store.addActivity(runId, 'note', `MCP tool definition changed on ${serverName}; tool call refused`);
      publishRunChange(runId, { urgent: true, stateChanged: false });
    },
    onToolActivity(entry) {
      appendByocSyntheticActivity(
        entry.runId,
        entry.sessionRowId,
        'tool_result',
        {
          tool: entry.toolName,
          outcome: entry.outcome,
          ...(entry.errorCode !== null ? { errorCode: entry.errorCode } : {}),
          durationMs: entry.durationMs,
        },
        entry.occurredAt,
      );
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

  const byocEngine: ByocEngineDeps | undefined =
    byocDeps && byocRuntimeAdapter
      ? {
          byoc: byocRuntimeAdapter,
          instructionPin(runId, role) {
            return resolveInstructionPin(byocDeps.runLoadouts, runId, role);
          },
          onTerminal(runId) {
            byocDeps.mcpGateway?.()?.closeForRun(runId);
          },
        }
      : undefined;

  function answerQuestion(
    requester: Requester,
    runId: string,
    questionId: string,
    input: AnswerRunQuestionDto,
  ): ByocQuestionDto {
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
  }

  return {
    byocBridge,
    byocEngine,
    answerQuestion,
  };
}
