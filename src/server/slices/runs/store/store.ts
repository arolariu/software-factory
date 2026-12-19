import type SQLite from 'better-sqlite3';
import { buildLifecycleActivityEvent } from '../activity/lifecycle.js';
import { fitActivityPayload, MAX_ACTIVITY_PAYLOAD_JSON_CHARS } from '../activity/redact.js';
import type {
  ActivityEventInput,
  ActivityEventRecord,
  ActivityKind,
  RunRecord,
} from '../types.js';
import { createConflictsAndTakeoverQueries } from './conflicts-takeover-queries.js';
import {
  LOCAL_SESSION_EVENT_RETENTION_MS,
  localSessionEventRetentionMs,
  MAX_ACTIVITY_EVENT_TITLE_CHARS,
  MAX_ACTIVITY_LABEL_CHARS,
} from './constants.js';
import {
  createDefaultsAndRequestQueries,
  rescheduleVisualEvidenceHeldRuns,
} from './defaults-queries.js';
import { createHandoffQueries } from './handoff-queries.js';
import { createLifecycleQueries } from './lifecycle-queries.js';
import { createPiecesAndReviewsQueries } from './pieces-reviews-queries.js';
import {
  clip,
  toActivityEvent,
  toRun,
  type ActivityEventRow,
  type ClaimTakeoverPatch,
  type ClosedPr,
  type ConflictAttemptPatch,
  type HydratedActivity,
  type HydratedEffect,
  type HydratedPiece,
  type HydratedRunBundle,
  type HydrateRunResult,
  type InsightsMaterial,
  type InsightsPosition,
  type InsightsScope,
  type LocalTurnPatch,
  type NewConflictAttempt,
  type NewLocalSessionEvent,
  type NewLocalTurn,
  type NewRun,
  type NewSession,
  type NewWorkspace,
  type PiecePatch,
  type Receipt,
  type RequestKind,
  type RoundPatch,
  type RunDefaults,
  type RunPatch,
  type RunRow,
  type RunStoreActivityBus,
  type RunStoreContext,
  type RunTakeoverIntent,
  type SessionPatch,
  type WorkspacePatch,
} from './row-mappers.js';
import {
  createTelemetryAndCostsQueries,
  insightsMaterialSql,
} from './telemetry-costs-queries.js';

export {
  insightsMaterialSql,
  LOCAL_SESSION_EVENT_RETENTION_MS,
  localSessionEventRetentionMs,
  rescheduleVisualEvidenceHeldRuns,
  type ClaimTakeoverPatch,
  type ClosedPr,
  type ConflictAttemptPatch,
  type HydratedActivity,
  type HydratedEffect,
  type HydratedPiece,
  type HydratedRunBundle,
  type HydrateRunResult,
  type InsightsMaterial,
  type InsightsPosition,
  type InsightsScope,
  type LocalTurnPatch,
  type NewConflictAttempt,
  type NewLocalSessionEvent,
  type NewLocalTurn,
  type NewRun,
  type NewSession,
  type NewWorkspace,
  type PiecePatch,
  type Receipt,
  type RequestKind,
  type RoundPatch,
  type RunDefaults,
  type RunPatch,
  type RunStoreActivityBus,
  type RunTakeoverIntent,
  type SessionPatch,
  type WorkspacePatch,
};

/**
 * Creates the SQLite-backed run store coordinating atomic state transitions, piece/review rounds,
 * cross-device mirror snapshots, takeover intents, cost checkpoints, and unified activity events.
 */
export function createRunStore(db: SQLite.Database, now: () => number = Date.now) {
  const runById = db.prepare<[string], RunRow>('SELECT * FROM runs WHERE id=?');
  const touchOwnedStmt = db.prepare<[string]>(
    "UPDATE runs SET snapshot_version=snapshot_version+1 WHERE id=? AND sync_mode='owned'",
  );
  const insertActivity = db.prepare(
    'INSERT INTO run_activity (run_id,piece_id,kind,label,occurred_at) VALUES (?,?,?,?,?)',
  );
  const countMatchingActivityStmt = db.prepare<
    [string, number, ActivityKind, string | null, string],
    { total: number }
  >(
    'SELECT COUNT(*) AS total FROM run_activity WHERE run_id=? AND occurred_at=? AND kind=? AND piece_id IS ? AND label=?',
  );
  const insertActivityEvent = db.prepare<unknown[], ActivityEventRow>(`
    INSERT INTO run_activity_events (
      run_id, piece_id, session_row_id, runtime_source, event_id, source_version,
      parent_event_id, sdk_type, category, level, status, title, payload_json, occurred_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT (run_id, source_version) WHERE source_version IS NOT NULL DO NOTHING
    RETURNING *
  `);
  const countActivityEventsByEventIdStmt = db.prepare<[string, string], { total: number }>(
    'SELECT COUNT(*) AS total FROM run_activity_events WHERE run_id=? AND event_id=?',
  );
  const countActivityEventsBySdkTypeStmt = db.prepare<[string, string], { total: number }>(
    'SELECT COUNT(*) AS total FROM run_activity_events WHERE run_id=? AND sdk_type=?',
  );

  let activityBus: RunStoreActivityBus | null = null;
  let txDepth = 0;
  let pendingAfterCommit: Array<() => void> = [];

  function afterCommit(fn: () => void): void {
    if (txDepth > 0) {
      pendingAfterCommit.push(fn);
    } else {
      fn();
    }
  }

  function runInTx<Args extends unknown[], R>(work: (...args: Args) => R): (...args: Args) => R {
    const txn = db.transaction(work);
    return (...args: Args): R => {
      const callbackStart = pendingAfterCommit.length;
      txDepth += 1;
      let committed = false;
      try {
        const result = txn.immediate(...args);
        committed = true;
        return result;
      } finally {
        txDepth -= 1;
        // A caught savepoint rollback must not publish its events when the outer transaction commits.
        if (!committed) pendingAfterCommit.length = callbackStart;
        if (txDepth === 0) {
          const callbacks = pendingAfterCommit;
          pendingAfterCommit = [];
          for (const callback of callbacks) callback();
        }
      }
    };
  }

  function persistProjectedActivity(input: ActivityEventInput): ActivityEventRecord | null {
    const at = input.occurredAt ?? now();
    const row = insertActivityEvent.get(
      input.runId,
      input.pieceId ?? null,
      input.sessionRowId ?? null,
      input.runtimeSource,
      input.eventId,
      input.sourceVersion ?? null,
      input.parentEventId ?? null,
      input.sdkType,
      input.category,
      input.level,
      input.status,
      clip(input.title, MAX_ACTIVITY_EVENT_TITLE_CHARS),
      JSON.stringify(fitActivityPayload(input.payload, MAX_ACTIVITY_PAYLOAD_JSON_CHARS)),
      at,
    );
    if (!row) return null;
    const record = toActivityEvent(row);
    afterCommit(() => activityBus?.publish(record));
    return record;
  }

  function load(runId: string): RunRecord | undefined {
    const row = runById.get(runId);
    return row && toRun(row);
  }

  function insertActivityRow(
    runId: string,
    kind: ActivityKind,
    label: string,
    pieceId: string | null = null,
  ): void {
    const clipped = clip(label, MAX_ACTIVITY_LABEL_CHARS);
    const at = now();
    const shouldProject = kind === 'state' || kind === 'effect' || kind === 'note';
    const occurrence = shouldProject
      ? countMatchingActivityStmt.get(runId, at, kind, pieceId, clipped)!.total
      : 0;
    insertActivity.run(runId, pieceId, kind, clipped, at);
    if (shouldProject) {
      persistProjectedActivity(
        buildLifecycleActivityEvent(
          runId,
          { occurredAt: at, kind, pieceId, label: clipped },
          occurrence,
        ),
      );
    }
  }

  const ctx: RunStoreContext = {
    db,
    now,
    runInTx,
    afterCommit,
    getActivityBus: () => activityBus,
    load,
    touchOwnedSnapshotVersion: (runId) => {
      touchOwnedStmt.run(runId);
    },
    insertActivityRow,
    persistProjectedActivity,
    countActivityEventsByEventId: (runId, eventId) =>
      countActivityEventsByEventIdStmt.get(runId, eventId)!.total,
    countActivityEventsBySdkType: (runId, sdkType) =>
      countActivityEventsBySdkTypeStmt.get(runId, sdkType)!.total,
    insertRawActivityRow: (runId, pieceId, kind, label, occurredAt) => {
      insertActivity.run(runId, pieceId, kind, label, occurredAt);
    },
  };

  const { queueLocalChoice, ...pieces } = createPiecesAndReviewsQueries(ctx);
  const handoffs = createHandoffQueries(ctx, queueLocalChoice);
  return {
    atomic<T>(work: () => T): T {
      return runInTx(work)();
    },
    afterCommit,
    setActivityBus(bus: RunStoreActivityBus | null): void {
      activityBus = bus;
    },
    ...createDefaultsAndRequestQueries(ctx),
    ...createLifecycleQueries(ctx),
    ...pieces,
    ...handoffs,
    ...createConflictsAndTakeoverQueries(ctx, handoffs),
    ...createTelemetryAndCostsQueries(ctx, insertActivityEvent),
  };
}

export type RunStore = ReturnType<typeof createRunStore>;
