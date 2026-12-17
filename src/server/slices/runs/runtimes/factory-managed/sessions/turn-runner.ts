import { addAbortListener } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trace } from '@opentelemetry/api';
import {
  domainOperation,
  recordLocalRetry,
  recordSessionFinished,
  recordSessionStarted,
} from '../../../../../core/telemetry/domain.js';
import { sanitizeAttributes } from '../../../../../core/telemetry/sanitize.js';
import { createSdkEventNormalizer, type SdkEventNormalizer } from '../../../activity/normalize.js';
import type { ActivityIngestPort } from '../../../activity/types.js';
import { captureCost, costObservationMarker } from '../../../costs.js';
import type { RunStore } from '../../../store/store.js';
import type { LocalTurnStatusTransition, SessionUsage } from '../../../types.js';
import type { AgentQuestionEscalation } from '../factory-tools.js';
import {
  boundedConfirm,
  boundedIgnore,
  buildLocalSessionConfig,
  buildStrippedEnv,
  classifyAttemptFailure,
  isTimeoutError,
  isTransientTransportError,
  raceWithSignal,
  readBestEffortUsage,
  roleForPass,
  toSessionUsage,
  waitBackoff,
} from './client-pool.js';
import { CLEANUP_TIMEOUT_MS, MAX_EXCERPT_CHARS } from './constants.js';
import { attachSdkSessionObserver, createTurnConsoleBridge } from './event-bridge.js';
import type {
  CircuitBreakFailure,
  ClassifiedFailure,
  LocalClientFactory,
  LocalSdkClient,
  QueuedTurnLaunch,
  RunningTurn,
} from './types.js';

/** Appends a status transition entry to a local turn's existing history. */
export function appendStatusHistory(
  store: RunStore,
  sessionRowId: string,
  status: string,
  at: number,
  note?: string,
): LocalTurnStatusTransition[] {
  const existing = store.localTurn(sessionRowId)?.statusHistory ?? [];
  const next: LocalTurnStatusTransition = note ? { status, at, note } : { status, at };
  return [...existing, next];
}

function recordSdkUsage(
  store: RunStore,
  sessionRowId: string,
  runId: string,
  sessionId: string,
  usage: SessionUsage,
  observedAt: number,
): void {
  const updatedRow = store.sessions(runId).find((row) => row.id === sessionRowId)!;
  captureCost(
    store,
    updatedRow,
    'sdk',
    sessionId,
    usage,
    costObservationMarker(store, runId, observedAt),
  );
}

/** Executes a single supervised local SDK turn with bounded retries, permission guard, and telemetry. */
export function executeSupervisedTurn(deps: {
  input: QueuedTurnLaunch;
  entry: RunningTurn;
  store: RunStore;
  createClient: LocalClientFactory;
  activityIngest: ActivityIngestPort | undefined;
  timeoutLimitMs: number;
  stallLimitMs: number;
  metricsLimitMs: number;
  maxRetries: number;
  retryBackoffMs: readonly number[];
  maxToolFailures: number;
  maxPermissionDenials: number;
  maxEventsLimit: number;
  platform: NodeJS.Platform;
  now: () => number;
  emitLog: (entry: Record<string, unknown>) => void;
  onSettled: () => void;
}): Promise<void> {
  const {
    input, entry, store, createClient, activityIngest, timeoutLimitMs, stallLimitMs,
    metricsLimitMs, maxRetries, retryBackoffMs, maxToolFailures, maxPermissionDenials,
    maxEventsLimit, platform, now, emitLog, onSettled,
  } = deps;
  const outerController = entry.controller;
  const role = roleForPass(input.passKind);

  recordSessionStarted(role, 'factory_managed');
  return domainOperation(
    'run.session',
    {
      'run.id': input.runId,
      'session.row_id': input.sessionRowId,
      'session.role': role,
      'run.mode': 'factory_managed',
      'run.pass_kind': input.passKind,
      'session.model': input.model,
    },
    async () => {
      const sessionSpan = trace.getActiveSpan();
      const addSessionEvent = (name: string, attrs: Record<string, unknown> = {}): void => {
        sessionSpan?.addEvent(name, sanitizeAttributes(attrs));
      };
      let failed = false;
      const turnStartedAt = now();
      let retryCount = 0;
      let totalToolCalls = 0;
      let totalFailedTools = 0;
      let lastOutputExcerpt: string | null = null;
      const knownSecrets: string[] = [];

      const bridge = createTurnConsoleBridge({
        input,
        store,
        activityIngest,
        knownSecrets,
        maxEventsLimit,
        now,
      });

      const phaseAgent = input.agent;
      const agentScriptNames = phaseAgent.scripts.map((script) => script.name);
      const initialPromptSummary = input.promptSummary
        ? bridge.safeRedact(input.promptSummary, MAX_EXCERPT_CHARS)
        : undefined;

      store.atomic(() => {
        const history = appendStatusHistory(store, input.sessionRowId, 'running', turnStartedAt);
        store.updateLocalTurn(input.sessionRowId, {
          status: 'running',
          startedAt: turnStartedAt,
          heartbeatAt: turnStartedAt,
          agentPackage: phaseAgent.packageName,
          agentName: phaseAgent.agentName,
          agentSkills: [...phaseAgent.skills],
          agentScripts: agentScriptNames,
          ...(initialPromptSummary !== undefined && { promptSummary: initialPromptSummary }),
          statusHistory: history,
        });
        store.updateSession(input.sessionRowId, {
          providerState: 'in_progress',
          observedAt: turnStartedAt,
        });
      });

      if (initialPromptSummary !== undefined) {
        bridge.recordConsoleEvent('prompt', initialPromptSummary, { at: turnStartedAt });
      }
      emitLog({
        event: 'local_session.started',
        runId: input.runId,
        sessionRowId: input.sessionRowId,
        passKind: input.passKind,
        model: input.model,
      });

      const timeoutTimer = setTimeout(() => {
        entry.timedOut = true;
        outerController.abort(new DOMException('Local Copilot session timed out.', 'TimeoutError'));
      }, timeoutLimitMs);

      const recordTerminalFailure = (
        classified: ClassifiedFailure,
        endedAt: number,
        usage: SessionUsage | null,
        attemptNumber: number,
      ): void => {
        const terminalStatus = classified.category === 'timeout' ? 'timed_out' : 'failed';
        store.atomic(() => {
          const history = appendStatusHistory(
            store,
            input.sessionRowId,
            terminalStatus,
            endedAt,
            classified.code,
          );
          store.updateLocalTurn(input.sessionRowId, {
            status: terminalStatus,
            failureCategory: classified.category,
            errorCode: classified.code,
            errorNote: classified.note,
            errorDetail: classified.detail,
            exitCode: classified.exitCode,
            exitSignal: classified.exitSignal,
            retryCount,
            toolCallCount: totalToolCalls,
            failedToolCount: totalFailedTools,
            lastOutputExcerpt,
            endedAt,
            heartbeatAt: endedAt,
            statusHistory: history,
          });
          store.updateSession(input.sessionRowId, {
            providerState: terminalStatus,
            observedAt: endedAt,
            turnEndedAt: endedAt,
            ...(usage !== null && { usageSource: 'sdk', usage }),
          });
          if (usage !== null && entry.session) {
            recordSdkUsage(store, input.sessionRowId, input.runId, entry.session.sessionId, usage, endedAt);
          }
        });
        failed = true;
        bridge.recordConsoleEvent('error', classified.note, {
          detail: classified.detail,
          at: endedAt,
        });
        emitLog({
          event: 'local_session.failed',
          runId: input.runId,
          sessionRowId: input.sessionRowId,
          passKind: input.passKind,
          attempt: attemptNumber,
          failureCategory: classified.category,
          errorCode: classified.code,
          exitCode: classified.exitCode,
          exitSignal: classified.exitSignal,
          retryCount,
          toolCallCount: totalToolCalls,
          failedToolCount: totalFailedTools,
          durationMs: Math.max(0, endedAt - turnStartedAt),
        });
      };

      const recordAborted = (
        endedAt: number,
        usage: SessionUsage | null,
        summary: string,
        attemptNumber: number,
      ): void => {
        store.atomic(() => {
          const history = appendStatusHistory(store, input.sessionRowId, 'aborted', endedAt);
          store.updateLocalTurn(input.sessionRowId, {
            status: 'aborted',
            endedAt,
            heartbeatAt: endedAt,
            toolCallCount: totalToolCalls,
            failedToolCount: totalFailedTools,
            retryCount,
            lastOutputExcerpt,
            statusHistory: history,
          });
          store.updateSession(input.sessionRowId, {
            providerState: 'cancelled',
            active: false,
            observedAt: endedAt,
            turnEndedAt: endedAt,
            ...(usage !== null && { usageSource: 'sdk', usage }),
          });
          if (usage !== null && entry.session) {
            recordSdkUsage(store, input.sessionRowId, input.runId, entry.session.sessionId, usage, endedAt);
          }
        });
        bridge.recordConsoleEvent('status', summary, { at: endedAt });
        emitLog({
          event: 'local_session.aborted',
          runId: input.runId,
          sessionRowId: input.sessionRowId,
          passKind: input.passKind,
          attempt: attemptNumber,
          retryCount,
        });
      };

      try {
        while (true) {
          const attemptNumber = retryCount + 1;
          const attemptController = new AbortController();
          const outerAbortLink = addAbortListener(outerController.signal, () => {
            attemptController.abort(outerController.signal.reason);
          });

          let ephemeralHome: ReturnType<typeof mkdtempDisposableSync> | null = null;
          let unsubscribe: (() => void) | null = null;
          let pendingStart: { client: LocalSdkClient; starting: Promise<void>; settled: boolean } | null = null;
          let stallTimer: ReturnType<typeof setTimeout> | undefined;
          let stalled = false;
          let turnStarted = false;
          let metricsAttempted = false;
          let capturedUsage: SessionUsage | null = null;
          let circuitBreak: CircuitBreakFailure | null = null;
          let questionEscalation: AgentQuestionEscalation | null = null;
          const guardRejectedToolCallIds = new Set<string>();

          const normalizer: SdkEventNormalizer | null = activityIngest
            ? createSdkEventNormalizer({
                runId: input.runId,
                sessionRowId: input.sessionRowId,
                pieceId: input.pieceId,
                runtimeSource: 'factory_managed',
                knownSecrets: () => knownSecrets,
                now,
              })
            : null;

          let shellFlushTimer: ReturnType<typeof setTimeout> | undefined;
          const clearShellFlushTimer = (): void => {
            if (shellFlushTimer !== undefined) {
              clearTimeout(shellFlushTimer);
              shellFlushTimer = undefined;
            }
          };
          const scheduleShellFlush = (): void => {
            if (!normalizer) return;
            const delay = normalizer.nextFlushDelayMs();
            if (delay === null) {
              clearShellFlushTimer();
              return;
            }
            if (shellFlushTimer !== undefined) return;
            shellFlushTimer = setTimeout(() => {
              shellFlushTimer = undefined;
              if (!normalizer) return;
              try {
                bridge.safeRecordActivityMany(normalizer.flushExpired());
              } catch {
                // Never let timed flush errors disrupt the session.
              }
              scheduleShellFlush();
            }, delay);
          };
          const flushNormalizer = (): void => {
            clearShellFlushTimer();
            if (!normalizer) return;
            try {
              bridge.safeRecordActivityMany(normalizer.flush());
            } catch {
              // Never let flush errors disrupt teardown.
            }
          };

          const teardownAttempt = async (confirmForRetry = false): Promise<boolean> => {
            let clientStopped = true;
            clearShellFlushTimer();
            unsubscribe?.();
            unsubscribe = null;
            flushNormalizer();
            if (entry.session) {
              await boundedIgnore(() => entry.session!.disconnect(), CLEANUP_TIMEOUT_MS);
              entry.session = null;
            }
            if (pendingStart) {
              const pending = pendingStart;
              pendingStart = null;
              const settled =
                pending.settled ||
                (confirmForRetry &&
                  (await boundedConfirm(
                    () => pending.starting.then(() => undefined, () => undefined),
                    CLEANUP_TIMEOUT_MS,
                  )));
              if (settled) {
                clientStopped = await boundedConfirm(() => pending.client.forceStop(), CLEANUP_TIMEOUT_MS);
              } else {
                clientStopped = false;
                void pending.starting.then(
                  () => boundedIgnore(() => pending.client.forceStop(), CLEANUP_TIMEOUT_MS),
                  () => boundedIgnore(() => pending.client.forceStop(), CLEANUP_TIMEOUT_MS),
                );
              }
            }
            if (entry.client) {
              const client = entry.client;
              entry.client = null;
              const stopped = await boundedConfirm(() => client.forceStop(), CLEANUP_TIMEOUT_MS);
              clientStopped = clientStopped && stopped;
            }
            if (ephemeralHome) {
              try {
                ephemeralHome.remove();
              } catch {
                // Best-effort temp directory cleanup.
              }
              ephemeralHome = null;
            }
            return clientStopped;
          };

          const clearStallTimer = (): void => {
            clearTimeout(stallTimer);
            stallTimer = undefined;
          };
          const resetStallTimer = (): void => {
            clearStallTimer();
            if (!turnStarted || attemptController.signal.aborted) return;
            stallTimer = setTimeout(() => {
              stalled = true;
              addSessionEvent('stall.detected', { 'session.attempt': attemptNumber });
              attemptController.abort(new DOMException('Local Copilot session stalled.', 'StallError'));
            }, stallLimitMs);
          };

          addSessionEvent('attempt.start', {
            'session.attempt': attemptNumber,
            'session.model': input.model,
            'run.pass_kind': input.passKind,
          });
          bridge.recordConsoleEvent(
            'status',
            attemptNumber === 1
              ? `Starting ${input.passKind} session (${input.model}).`
              : `Starting ${input.passKind} retry attempt ${attemptNumber} (${input.model}).`,
          );

          try {
            const token = await raceWithSignal(input.copilotToken(), attemptController.signal);
            if (token.length >= 8 && !knownSecrets.includes(token)) knownSecrets.push(token);
            ephemeralHome = mkdtempDisposableSync(join(tmpdir(), 'factory-local-home-'));
            const env = buildStrippedEnv(ephemeralHome.path, platform);

            const createdClient = createClient({
              gitHubToken: token,
              useLoggedInUser: false,
              mode: 'empty',
              workingDirectory: input.workspacePath,
              baseDirectory: ephemeralHome.path,
              env,
              logLevel: 'none',
            }).then((resolvedClient) => {
              if (attemptController.signal.aborted) {
                void boundedIgnore(() => resolvedClient.forceStop(), CLEANUP_TIMEOUT_MS);
              }
              return resolvedClient;
            });
            const client = await raceWithSignal(createdClient, attemptController.signal);

            const starting = client.start();
            const startTrack = { client, starting, settled: false };
            void starting.then(
              () => { startTrack.settled = true; },
              () => { startTrack.settled = true; },
            );
            pendingStart = startTrack;
            await raceWithSignal(starting, attemptController.signal);
            pendingStart = null;
            entry.client = client;

            const sessionConfig = buildLocalSessionConfig({
              input,
              store,
              activityIngest,
              bridge,
              knownSecrets,
              env,
              platform,
              maxPermissionDenials,
              attemptController,
              resetStallTimer,
              addSessionEvent,
              guardRejectedToolCallIds,
              getCircuitBreak: () => circuitBreak,
              setCircuitBreak: (failure) => { circuitBreak = failure; },
              setQuestionEscalation: (escalation) => { questionEscalation = escalation; },
              now,
            });

            const session = await raceWithSignal(
              client.createSession(sessionConfig),
              attemptController.signal,
            );
            entry.session = session;
            if (session.sessionId) {
              const safeSessionAttrs = sanitizeAttributes({ 'session.id': session.sessionId });
              if (typeof safeSessionAttrs['session.id'] === 'string') {
                sessionSpan?.setAttribute('session.id', safeSessionAttrs['session.id']);
              }
            }

            store.updateSession(input.sessionRowId, {
              sessionId: session.sessionId,
              observedAt: now(),
            });

            bridge.recordConsoleEvent(
              'status',
              `Loaded agent ${phaseAgent.agentName} (${phaseAgent.packageName})`,
              {
                detail: `skills: ${phaseAgent.skills.join(', ')} · scripts: ${agentScriptNames.join(', ')}`,
                extra: {
                  agentName: phaseAgent.agentName,
                  agentPackage: phaseAgent.packageName,
                  agentSkills: [...phaseAgent.skills],
                  agentScripts: agentScriptNames,
                },
              },
            );

            const observer = attachSdkSessionObserver({
              session,
              input,
              store,
              activityIngest,
              normalizer,
              scheduleShellFlush,
              resetStallTimer,
              addSessionEvent,
              bridge,
              guardRejectedToolCallIds,
              maxToolFailures,
              attemptController,
              now,
              counters: {
                getTotalToolCalls: () => totalToolCalls,
                incrementTotalToolCalls: () => { totalToolCalls += 1; },
                getTotalFailedTools: () => totalFailedTools,
                incrementTotalFailedTools: () => { totalFailedTools += 1; },
                getLastOutputExcerpt: () => lastOutputExcerpt,
                setLastOutputExcerpt: (excerpt) => { lastOutputExcerpt = excerpt; },
                getCircuitBreak: () => circuitBreak,
                setCircuitBreak: (failure) => { circuitBreak = failure; },
              },
            });
            unsubscribe = observer.unsubscribe;

            turnStarted = true;
            resetStallTimer();

            await raceWithSignal(
              session.sendAndWait({ prompt: input.prompt }, timeoutLimitMs),
              attemptController.signal,
            );
            clearStallTimer();
            attemptController.signal.throwIfAborted();

            metricsAttempted = true;
            try {
              capturedUsage = toSessionUsage(
                await raceWithSignal(
                  session.rpc.usage.getMetrics(),
                  attemptController.signal,
                  metricsLimitMs,
                ),
              );
            } catch {
              capturedUsage = null;
            }
            attemptController.signal.throwIfAborted();

            const completedAt = now();
            flushNormalizer();
            store.atomic(() => {
              observer.ensureTurnEndedRecorded();
              const history = appendStatusHistory(store, input.sessionRowId, 'completed', completedAt);
              store.updateSession(input.sessionRowId, {
                providerState: 'completed',
                observedAt: completedAt,
                turnEndedAt: completedAt,
                ...(capturedUsage !== null && { usageSource: 'sdk', usage: capturedUsage }),
              });
              if (capturedUsage !== null) {
                recordSdkUsage(store, input.sessionRowId, input.runId, session.sessionId, capturedUsage, completedAt);
              }
              store.updateLocalTurn(input.sessionRowId, {
                status: 'completed',
                endedAt: completedAt,
                heartbeatAt: completedAt,
                toolCallCount: totalToolCalls,
                failedToolCount: totalFailedTools,
                retryCount,
                lastOutputExcerpt,
                statusHistory: history,
              });
            });
            if (capturedUsage !== null) {
              addSessionEvent('usage.captured', { 'session.attempt': attemptNumber });
              bridge.recordConsoleEvent('usage', 'Recorded SDK usage metrics.', {
                extra: {
                  aiCredits: capturedUsage.aiCredits,
                  premiumRequests: capturedUsage.premiumRequests,
                },
                at: completedAt,
              });
            }
            bridge.recordConsoleEvent('status', 'Session completed.', { at: completedAt });
            emitLog({
              event: 'local_session.completed',
              runId: input.runId,
              sessionRowId: input.sessionRowId,
              passKind: input.passKind,
              attempt: attemptNumber,
              retryCount,
              toolCallCount: totalToolCalls,
              failedToolCount: totalFailedTools,
              durationMs: Math.max(0, completedAt - turnStartedAt),
            });
            break;
          } catch (error) {
            clearStallTimer();
            flushNormalizer();
            const isTransportFailure = isTransientTransportError(error);
            const isTimedOut =
              !entry.aborted &&
              questionEscalation === null &&
              (entry.timedOut || (!stalled && !isTransportFailure && isTimeoutError(error)));
            const shouldAbortSession =
              entry.aborted || isTimedOut || stalled || circuitBreak !== null || questionEscalation !== null;
            if (shouldAbortSession && entry.session) {
              await boundedIgnore(() => entry.session!.abort(), CLEANUP_TIMEOUT_MS);
            }

            const usage =
              capturedUsage ??
              (!metricsAttempted && entry.session && entry.session.sessionId.length > 0
                ? await readBestEffortUsage(entry.session, metricsLimitMs)
                : null);

            if (entry.aborted) {
              recordAborted(now(), usage, 'Session aborted.', attemptNumber);
              break;
            }

            const classified = classifyAttemptFailure(error, {
              timedOut: isTimedOut,
              stalled,
              turnStarted,
              circuitBreak,
              questionEscalation,
              knownSecrets,
            });

            const canRetryMidTurn = !turnStarted || typeof input.prepareRetry === 'function';
            const shouldRetry =
              classified.retryable &&
              retryCount < maxRetries &&
              canRetryMidTurn &&
              !outerController.signal.aborted;

            if (shouldRetry) {
              if (usage !== null && entry.session && entry.session.sessionId.length > 0) {
                const usageAt = now();
                const failedSessionId = entry.session.sessionId;
                store.atomic(() => {
                  store.updateSession(input.sessionRowId, {
                    observedAt: usageAt,
                    usageSource: 'sdk',
                    usage,
                  });
                  recordSdkUsage(store, input.sessionRowId, input.runId, failedSessionId, usage, usageAt);
                });
                addSessionEvent('usage.captured', { 'session.attempt': attemptNumber });
                bridge.recordConsoleEvent('usage', 'Recorded SDK usage metrics from failed attempt.', {
                  extra: { aiCredits: usage.aiCredits, premiumRequests: usage.premiumRequests },
                  at: usageAt,
                });
              }

              const clientStopped = await teardownAttempt(true);
              if (!clientStopped) {
                recordTerminalFailure(
                  {
                    category: 'process_exit',
                    code: 'LOCAL_CLEANUP_FAILED',
                    note: 'Local Copilot child process could not be terminated cleanly before retry.',
                    detail: classified.detail,
                    retryable: false,
                    exitCode: classified.exitCode,
                    exitSignal: classified.exitSignal,
                  },
                  now(),
                  null,
                  attemptNumber,
                );
                break;
              }

              const backoffIndex = Math.min(retryCount, Math.max(0, retryBackoffMs.length - 1));
              const delayMs = retryBackoffMs[backoffIndex] ?? 0;
              retryCount += 1;

              const retryAt = now();
              store.atomic(() => {
                const history = appendStatusHistory(
                  store,
                  input.sessionRowId,
                  'retrying',
                  retryAt,
                  `${classified.category} (attempt ${retryCount + 1})`,
                );
                store.updateLocalTurn(input.sessionRowId, {
                  retryCount,
                  heartbeatAt: retryAt,
                  toolCallCount: totalToolCalls,
                  failedToolCount: totalFailedTools,
                  lastOutputExcerpt,
                  statusHistory: history,
                });
              });
              addSessionEvent('retry.scheduled', {
                'session.retry_count': retryCount,
                'session.failure_category': classified.category,
                'error.code': classified.code,
                duration_ms: delayMs,
              });
              recordLocalRetry(classified.category);
              bridge.recordConsoleEvent(
                'retry',
                `Retrying after ${classified.category} (retry ${retryCount} of ${maxRetries}).`,
                { detail: classified.detail, at: retryAt },
              );
              emitLog({
                event: 'local_session.retrying',
                runId: input.runId,
                sessionRowId: input.sessionRowId,
                passKind: input.passKind,
                failureCategory: classified.category,
                errorCode: classified.code,
                retryCount,
                delayMs,
              });

              try {
                await waitBackoff(delayMs, outerController.signal);
                if (turnStarted && input.prepareRetry) {
                  const prepPromise = input.prepareRetry(outerController.signal);
                  try {
                    await raceWithSignal(prepPromise, outerController.signal);
                  } finally {
                    await prepPromise.catch(() => undefined);
                  }
                }
              } catch (retryError) {
                const endedAt = now();
                if (entry.aborted) {
                  recordAborted(endedAt, null, 'Session aborted during retry backoff.', attemptNumber);
                  break;
                }
                const prepFailure = classifyAttemptFailure(retryError, {
                  timedOut: entry.timedOut,
                  stalled: false,
                  turnStarted: false,
                  circuitBreak: null,
                  questionEscalation: null,
                  knownSecrets,
                });
                recordTerminalFailure(prepFailure, endedAt, null, attemptNumber);
                break;
              }
              continue;
            }

            recordTerminalFailure(classified, now(), usage, attemptNumber);
            break;
          } finally {
            clearStallTimer();
            flushNormalizer();
            outerAbortLink[Symbol.dispose]();
            await teardownAttempt();
          }
        }
      } finally {
        clearTimeout(timeoutTimer);
        onSettled();
        recordSessionFinished(
          role,
          entry.aborted ? 'cancelled' : failed ? 'failure' : 'success',
          'factory_managed',
        );
      }
      return failed;
    },
    (failed) => failed,
  ).then(() => undefined);
}
