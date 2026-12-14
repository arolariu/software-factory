import type { RunStore } from '../../persistence/run-store.js';
import type { ActivityEventBus } from './bus.js';
import { fitActivityPayload, redactSecrets } from './redact.js';
import {
  numberToLevel,
  type ActivityEventInput,
  type ActivityEventRecord,
  type ActivityIngestPort,
  type ActivityLevel,
} from './types.js';

type CappedActivityLevel = 3 | 4 | 5;
export type CappedActivityLevelName = 'info' | 'debug' | 'trace';

export const DEFAULT_ACTIVITY_TIER_CAPS: Readonly<Record<CappedActivityLevelName, number>> = {
  info: 2_000,
  debug: 2_000,
  trace: 1_000,
};

const DEFAULT_MAX_TRACKED_SESSIONS = 512;

export type ActivityIngestStore = Pick<RunStore, 'appendActivityEvent' | 'markActivityFinalized'> &
  Partial<Pick<RunStore, 'afterCommit' | 'setActivityBus'>>;

export interface ActivityIngestDeps {
  store: ActivityIngestStore;
  bus: ActivityEventBus;
  now?: () => number;
  caps?: Partial<Record<CappedActivityLevelName, number>>;
  maxTrackedSessions?: number;
}

interface SessionTierState {
  runId: string;
  counts: Record<CappedActivityLevel, number>;
  capped: Record<CappedActivityLevel, boolean>;
}

function isCappedLevel(level: ActivityLevel): level is CappedActivityLevel {
  return level === 3 || level === 4 || level === 5;
}

export function createActivityIngest(deps: ActivityIngestDeps): ActivityIngestPort {
  const { store, bus } = deps;
  const now = deps.now ?? Date.now;
  const scheduleAfterCommit = (fn: () => void): void => {
    if (store.afterCommit) {
      store.afterCommit(fn);
    } else {
      fn();
    }
  };
  store.setActivityBus?.(bus);
  const maxTrackedSessions = Math.max(1, deps.maxTrackedSessions ?? DEFAULT_MAX_TRACKED_SESSIONS);
  const numericCaps: Record<CappedActivityLevel, number> = {
    3: Math.max(0, deps.caps?.info ?? DEFAULT_ACTIVITY_TIER_CAPS.info),
    4: Math.max(0, deps.caps?.debug ?? DEFAULT_ACTIVITY_TIER_CAPS.debug),
    5: Math.max(0, deps.caps?.trace ?? DEFAULT_ACTIVITY_TIER_CAPS.trace),
  };

  // Bounded LRU map keyed by sessionRowId so per-session tier counters stay bounded in memory.
  const sessionStates = new Map<string, SessionTierState>();

  function getOrCreateSessionState(runId: string, sessionRowId: string): SessionTierState {
    const existing = sessionStates.get(sessionRowId);
    if (existing !== undefined) {
      sessionStates.delete(sessionRowId);
      sessionStates.set(sessionRowId, existing);
      return existing;
    }
    const created: SessionTierState = {
      runId,
      counts: { 3: 0, 4: 0, 5: 0 },
      capped: { 3: false, 4: false, 5: false },
    };
    sessionStates.set(sessionRowId, created);
    if (sessionStates.size > maxTrackedSessions) {
      const oldestKey = sessionStates.keys().next().value as string;
      sessionStates.delete(oldestKey);
    }
    return created;
  }

  function record(input: ActivityEventInput): ActivityEventRecord | null {
    const sessionRowId = input.sessionRowId ?? null;
    const at = input.occurredAt ?? now();
    let cappedTier: { state: SessionTierState; level: CappedActivityLevel } | undefined;

    if (sessionRowId !== null && isCappedLevel(input.level)) {
      const state = getOrCreateSessionState(input.runId, sessionRowId);
      const cap = numericCaps[input.level];
      if (state.counts[input.level] >= cap) {
        if (!state.capped[input.level]) {
          state.capped[input.level] = true;
          const tierName = numberToLevel(input.level);
          const markerId = `capped:${sessionRowId}:${tierName}`.slice(0, 256);
          const cappedRecord = store.appendActivityEvent({
            runId: input.runId,
            pieceId: input.pieceId ?? null,
            sessionRowId,
            runtimeSource: input.runtimeSource,
            eventId: markerId,
            sourceVersion: markerId,
            parentEventId: null,
            sdkType: 'supervisor.events_capped',
            category: 'lifecycle',
            level: 2,
            status: 'info',
            title: `Activity ${tierName} events capped at ${cap}`,
            payload: fitActivityPayload({
              tier: tierName,
              level: input.level,
              cap,
              sessionRowId,
            }),
            occurredAt: at,
          });
          if (cappedRecord !== null) {
            scheduleAfterCommit(() => bus.publish(cappedRecord));
          }
        }
        return null;
      }
      cappedTier = { state, level: input.level };
    }

    const trimmedSdkType = input.sdkType.trim();
    const redactedTitle = redactSecrets(input.title).trim();
    const safeTitle = (redactedTitle || trimmedSdkType || 'Activity event').slice(0, 300);
    const safeSdkType = (trimmedSdkType || 'unknown').slice(0, 128);

    const saved = store.appendActivityEvent({
      ...input,
      pieceId: input.pieceId ?? null,
      sessionRowId,
      sourceVersion: input.sourceVersion ?? null,
      parentEventId: input.parentEventId ?? null,
      sdkType: safeSdkType,
      title: safeTitle,
      payload: fitActivityPayload(input.payload),
      occurredAt: at,
    });
    if (saved === null) return null;

    if (cappedTier !== undefined) {
      cappedTier.state.counts[cappedTier.level] += 1;
    }

    scheduleAfterCommit(() => bus.publish(saved));
    return saved;
  }

  return {
    record,
    recordMany(inputs: readonly ActivityEventInput[]): ActivityEventRecord[] {
      const persisted: ActivityEventRecord[] = [];
      for (const input of inputs) {
        const saved = record(input);
        if (saved !== null) persisted.push(saved);
      }
      return persisted;
    },
    finalize(runId: string, state: string, at?: number): void {
      store.markActivityFinalized(runId, at ?? now());
      scheduleAfterCommit(() => {
        for (const [sessionKey, entry] of sessionStates) {
          if (entry.runId === runId) {
            sessionStates.delete(sessionKey);
          }
        }
        bus.notifyFinalized(runId, state);
      });
    },
  };
}
