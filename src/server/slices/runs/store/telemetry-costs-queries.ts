import { randomUUID } from 'node:crypto';
import {
  levelToNumber,
  numberToLevel,
  type ActivityEventQuery,
  type ActivityEventRecord,
  type ActivityLevel,
  type ActivityLevelCounts,
  type LocalSessionEventKind,
  type LocalSessionEventRecord,
  type LocalTurnRecord,
  type NewActivityEvent,
  type NewRunCostCheckpoint,
  type RunCostCheckpoint,
  type RunRecord,
  type SessionRecord,
} from '../types.js';
import {
  ALLOWED_ACTIVITY_CATEGORIES,
  DEFAULT_EVENT_PAGE_LIMIT,
  MAX_ACTIVITY_EVENT_TITLE_CHARS,
  MAX_EVENT_PAGE_LIMIT,
  MAX_LOCAL_ERROR_CHARS,
  MAX_LOCAL_OUTPUT_EXCERPT_CHARS,
  MAX_LOCAL_PROMPT_SUMMARY_CHARS,
  MAX_LOCAL_SIGNAL_CHARS,
  MAX_LOCAL_TURN_HISTORY_ITEMS,
} from './constants.js';
import {
  clip,
  clipAgentLabel,
  orderedInsightsMaterial,
  serializeAgentList,
  toActivityEvent,
  toCostCheckpoint,
  toLocalSessionEvent,
  toLocalTurn,
  toRun,
  toSession,
  type ActivityEventRow,
  type CostCheckpointRow,
  type InsightsMaterial,
  type InsightsRow,
  type InsightsScope,
  type LocalSessionEventRow,
  type LocalTurnPatch,
  type LocalTurnRow,
  type NewLocalSessionEvent,
  type NewLocalTurn,
  type RunRow,
  type RunStoreContext,
  type SessionRow,
} from './row-mappers.js';

export const usageCandidatesSql = `
  SELECT DISTINCT r.id AS runId, r.connection_id AS connectionId
  FROM run_sessions s INDEXED BY run_sessions_insights_window
  JOIN runs r ON r.id=s.run_id
  WHERE r.requester_id=? AND coalesce(s.observed_at,s.updated_at) BETWEEN ? AND ?
  ORDER BY r.created_at DESC, r.id`;

/** Generates the indexed SQL query joining `runs`, `run_sessions`, and `run_cost_checkpoints` for Insights. */
export const insightsMaterialSql = (repoFilter: boolean, after = false): string => `
  SELECT s.*, r.repo_id AS insight_repo_id, r.connection_id AS insight_connection_id,
    r.repo_owner AS insight_repo_owner, r.repo_name AS insight_repo_name, r.work_item_key AS insight_work_item_key,
    r.title AS insight_title, r.issue_url AS insight_issue_url, r.work_mode AS insight_work_mode,
    r.state AS insight_state, r.updated_at AS insight_updated_at,
    CASE WHEN c.run_id IS NULL THEN NULL ELSE json_object(
      'run_id',c.run_id,'stage',c.stage,'run_session_id',c.run_session_id,'source',c.source,'source_id',c.source_id,
      'ai_credits',c.ai_credits,'premium_requests',c.premium_requests,'source_ai_credits',c.source_ai_credits,
      'source_premium_requests',c.source_premium_requests,'observation_marker',c.observation_marker,
      'created_at',c.created_at,'updated_at',c.updated_at) END AS insight_cost
  FROM runs r INDEXED BY runs_insights_scope
  CROSS JOIN run_sessions s INDEXED BY run_sessions_insights_order
  LEFT JOIN run_cost_checkpoints c INDEXED BY run_cost_checkpoints_by_session ON c.run_id=s.run_id AND c.run_session_id=s.id
  WHERE r.requester_id=@requesterId AND r.connection_id=@connectionId
    ${repoFilter ? 'AND r.repo_id=@repoId' : ''}
    ${after ? (repoFilter ? 'AND r.id > @afterId' : 'AND (r.repo_id,r.id) > (@afterRepo,@afterId)') : ''}
    AND s.run_id=r.id
    AND EXISTS (SELECT 1 FROM run_sessions candidate INDEXED BY run_sessions_insights_scope
      WHERE candidate.run_id=r.id AND coalesce(candidate.observed_at,candidate.updated_at)>=@start
        AND coalesce(candidate.observed_at,candidate.updated_at)<=@end LIMIT 1 OFFSET 0)
  ORDER BY r.connection_id,r.repo_id,r.id`;

/** Builds cost-checkpoint, Insights materialization, local-turn, and unified activity-event queries. */
export function createTelemetryAndCostsQueries(
  ctx: RunStoreContext,
  insertActivityEventStmt: ReturnType<RunStoreContext['db']['prepare']>,
) {
  const { db, now, touchOwnedSnapshotVersion } = ctx;
  const insertActivityEvent = insertActivityEventStmt as ReturnType<
    typeof db.prepare<unknown[], ActivityEventRow>
  >;

  const insightsRows = [false, true].map((repoFilter) =>
    [false, true].map((after) =>
      db.prepare<
        {
          requesterId: string;
          connectionId: string;
          repoId?: string;
          start: number;
          end: number;
          afterRepo?: string;
          afterId?: string;
        },
        InsightsRow
      >(insightsMaterialSql(repoFilter, after)),
    ),
  );
  const changes = db.prepare<[], { changes: number }>('SELECT total_changes() AS changes');
  const insightsEpoch = randomUUID();

  const hydrationBounds = db.prepare<[], { minimum: number | null; maximum: number | null }>(
    `SELECT min(s.rowid) AS minimum,max(s.rowid) AS maximum FROM run_sessions s
      JOIN runs r ON r.id=s.run_id
      WHERE r.sync_mode='owned' AND s.session_id IS NOT NULL AND s.session_id<>''`,
  );
  const missingCost = `NOT EXISTS (SELECT 1 FROM run_cost_checkpoints c WHERE c.run_id=s.run_id
    AND c.run_session_id=s.id AND c.source_id=s.session_id AND (c.ai_credits IS NOT NULL OR c.premium_requests IS NOT NULL))`;
  const hydrationQuery = (condition: string) =>
    db.prepare<[number, number, number], SessionRow>(
      `SELECT s.* FROM run_sessions s
    JOIN runs r ON r.id=s.run_id
    WHERE r.sync_mode='owned' AND s.rowid>=? AND s.rowid<? AND s.session_id IS NOT NULL AND s.session_id<>'' AND (${condition})
      AND NOT EXISTS (SELECT 1 FROM run_sessions later WHERE later.run_id=s.run_id AND later.session_id=s.session_id
        AND (later.created_at>s.created_at OR (later.created_at=s.created_at AND later.rowid>s.rowid)))
    ORDER BY s.rowid LIMIT ?`,
    );
  const hydrationMissing = hydrationQuery(missingCost);
  const hydrationActive = hydrationQuery(`NOT (${missingCost}) AND s.active=1`);
  const hydrationRest = hydrationQuery(`NOT (${missingCost}) AND s.active=0`);

  const costCheckpointRows = db.prepare<[string], CostCheckpointRow>(
    'SELECT * FROM run_cost_checkpoints WHERE run_id=? ORDER BY observation_marker,created_at,run_session_id,stage,source,source_id',
  );
  const candidates = db.prepare<[string, number, number], { runId: string; connectionId: string }>(usageCandidatesSql);
  const periodSessions = db.prepare<[string], SessionRow>(`
    SELECT * FROM run_sessions WHERE run_id IN (SELECT value FROM json_each(?))
    ORDER BY run_id,created_at,rowid`);
  const periodCosts = db.prepare<[string], CostCheckpointRow>(`
    SELECT * FROM run_cost_checkpoints WHERE run_id IN (SELECT value FROM json_each(?))
    ORDER BY run_id,observation_marker,created_at,run_session_id,stage,source,source_id`);
  const matchingRunSession = db.prepare<[string, string], { id: string }>(
    'SELECT id FROM run_sessions WHERE id=? AND run_id=?',
  );
  const upsertCostCheckpoint = db.prepare(`INSERT INTO run_cost_checkpoints
    (run_id,stage,run_session_id,source,source_id,ai_credits,premium_requests,source_ai_credits,source_premium_requests,
    observation_marker,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(run_id,stage,run_session_id,source,source_id) DO UPDATE SET
    ai_credits=max(coalesce(excluded.ai_credits,run_cost_checkpoints.ai_credits),coalesce(run_cost_checkpoints.ai_credits,excluded.ai_credits)),
    premium_requests=max(coalesce(excluded.premium_requests,run_cost_checkpoints.premium_requests),
      coalesce(run_cost_checkpoints.premium_requests,excluded.premium_requests)),
    source_ai_credits=max(coalesce(excluded.source_ai_credits,run_cost_checkpoints.source_ai_credits),
      coalesce(run_cost_checkpoints.source_ai_credits,excluded.source_ai_credits)),
    source_premium_requests=max(coalesce(excluded.source_premium_requests,run_cost_checkpoints.source_premium_requests),
      coalesce(run_cost_checkpoints.source_premium_requests,excluded.source_premium_requests)),
    observation_marker=excluded.observation_marker,updated_at=excluded.updated_at
    WHERE excluded.observation_marker>run_cost_checkpoints.observation_marker`);
  const fillCostCheckpoint = db.prepare(`UPDATE run_cost_checkpoints SET
    ai_credits=coalesce(ai_credits,?),premium_requests=coalesce(premium_requests,?),updated_at=?
    WHERE run_id=? AND stage=? AND run_session_id=? AND source=? AND source_id=? AND observation_marker=?`);

  const insertLocalTurn = db.prepare<unknown[], LocalTurnRow>(`INSERT INTO run_local_turns
    (session_row_id,run_id,pass_kind,base_sha,status,prompt_summary,status_history_json,
     agent_package,agent_name,agent_skills_json,agent_scripts_json,created_at,updated_at)
    VALUES (?,?,?,?,'queued',?,?,?,?,?,?,?,?) RETURNING *`);
  const localTurnRow = db.prepare<[string], LocalTurnRow>(
    'SELECT * FROM run_local_turns WHERE session_row_id=?',
  );
  const localTurnsByRunRows = db.prepare<[string], LocalTurnRow>(
    'SELECT * FROM run_local_turns WHERE run_id=? ORDER BY created_at ASC,rowid ASC',
  );
  const activeLocalTurnRows = db.prepare<[], LocalTurnRow>(
    "SELECT * FROM run_local_turns WHERE status IN ('queued','running') ORDER BY created_at ASC,rowid ASC",
  );
  const activeLocalTurnRowsByRun = db.prepare<[string], LocalTurnRow>(
    "SELECT * FROM run_local_turns WHERE run_id=? AND status IN ('queued','running') ORDER BY created_at ASC,rowid ASC",
  );
  const writeLocalTurn = db.prepare(`UPDATE run_local_turns SET
    result_sha=?,status=?,error_code=?,error_note=?,failure_category=?,error_detail=?,exit_code=?,exit_signal=?,
    retry_count=?,tool_call_count=?,failed_tool_count=?,prompt_summary=?,last_output_excerpt=?,status_history_json=?,
    agent_package=?,agent_name=?,agent_skills_json=?,agent_scripts_json=?,
    started_at=?,ended_at=?,heartbeat_at=?,updated_at=?
    WHERE session_row_id=?`);
  const insertLocalSessionEvent = db.prepare<
    [string, string, LocalSessionEventKind, string, number],
    LocalSessionEventRow
  >(
    `INSERT INTO run_local_session_events (run_id,session_row_id,kind,payload_json,occurred_at)
      VALUES (?,?,?,?,?) RETURNING *`,
  );
  const countLocalSessionEventsRow = db.prepare<[string], { total: number }>(
    'SELECT COUNT(*) AS total FROM run_local_session_events WHERE session_row_id=?',
  );
  const countRunFindingsRow = db.prepare<[string, string], { total: number }>(`SELECT (
      (SELECT COUNT(*) FROM run_local_session_events WHERE run_id=? AND kind='status' AND json_extract(payload_json, '$.toolName')='report_finding')
      + (SELECT COUNT(*) FROM run_activity_events WHERE run_id=? AND sdk_type='supervisor.status' AND json_extract(payload_json, '$.toolName')='report_finding')
    ) AS total`);
  const localSessionEventsByRun = db.prepare<[string, number, number], LocalSessionEventRow>(
    'SELECT * FROM run_local_session_events WHERE run_id=? AND seq>? ORDER BY seq ASC LIMIT ?',
  );
  const localSessionEventsBySession = db.prepare<
    [string, string, number, number],
    LocalSessionEventRow
  >(
    'SELECT * FROM run_local_session_events WHERE run_id=? AND session_row_id=? AND seq>? ORDER BY seq ASC LIMIT ?',
  );
  const localSessionEventsTailByRun = db.prepare<[string, number, number], LocalSessionEventRow>(
    'SELECT * FROM run_local_session_events WHERE run_id=? AND seq<? ORDER BY seq DESC LIMIT ?',
  );
  const localSessionEventsTailBySession = db.prepare<
    [string, string, number, number],
    LocalSessionEventRow
  >(
    'SELECT * FROM run_local_session_events WHERE run_id=? AND session_row_id=? AND seq<? ORDER BY seq DESC LIMIT ?',
  );
  const purgeExpiredLocalSessionEventsStmt = db.prepare<[number]>(
    "DELETE FROM run_local_session_events WHERE run_id IN (SELECT id FROM runs WHERE state IN ('completed', 'rejected', 'stopped', 'failed') AND updated_at<=?)",
  );
  const countActivityEventsBySessionEventStmt = db.prepare<
    [string, string, string],
    { total: number }
  >(
    'SELECT COUNT(*) AS total FROM run_activity_events WHERE run_id=? AND session_row_id=? AND event_id=?',
  );
  const markActivityFinalizedStmt = db.prepare<[number, string]>(
    'UPDATE runs SET activity_finalized_at=? WHERE id=? AND activity_finalized_at IS NULL',
  );
  const pendingActivityFinalizationRows = db.prepare<[number], RunRow>(`
    SELECT * FROM runs
    WHERE activity_finalized_at IS NULL AND state IN ('completed', 'rejected', 'stopped', 'failed')
    ORDER BY updated_at ASC, id ASC LIMIT ?`);
  const pruneOldActivityEventsStmt = db.prepare<[number]>(`
    DELETE FROM run_activity_events
    WHERE level >= 4 AND run_id IN (
      SELECT id FROM runs WHERE state IN ('completed', 'rejected', 'stopped', 'failed') AND updated_at <= ?
    )`);
  const pruneOldActivityEventsTxn = db.transaction((olderThanMs: number): number =>
    pruneOldActivityEventsStmt.run(olderThanMs).changes +
    purgeExpiredLocalSessionEventsStmt.run(olderThanMs).changes,
  );

  const upsertCostCheckpointTxn = db.transaction((checkpoint: NewRunCostCheckpoint): boolean => {
    const marker = checkpoint.observationMarker;
    if (!Number.isSafeInteger(marker) || marker < 0) {
      throw new TypeError('INVALID_COST_OBSERVATION_MARKER');
    }
    for (const value of [
      checkpoint.usage.aiCredits,
      checkpoint.usage.premiumRequests,
      checkpoint.sourceCoverage?.aiCredits,
      checkpoint.sourceCoverage?.premiumRequests,
    ]) {
      if (value !== null && value !== undefined && (!Number.isFinite(value) || value < 0)) {
        throw new TypeError('INVALID_COST_USAGE');
      }
    }
    if (!matchingRunSession.get(checkpoint.runSessionId, checkpoint.runId)) {
      throw new TypeError('COST_CHECKPOINT_SESSION_MISMATCH');
    }
    const at = now();
    const coverage = checkpoint.sourceCoverage;
    const updated =
      upsertCostCheckpoint.run(
        checkpoint.runId, checkpoint.stage, checkpoint.runSessionId, checkpoint.source, checkpoint.sourceId,
        checkpoint.usage.aiCredits, checkpoint.usage.premiumRequests, coverage?.aiCredits ?? null,
        coverage?.premiumRequests ?? null, marker, at, at,
      ).changes === 1;
    if (updated) touchOwnedSnapshotVersion(checkpoint.runId);
    return updated;
  });
  const fillMissingCostCheckpointTxn = db.transaction(
    (checkpoint: RunCostCheckpoint, usage: RunCostCheckpoint['usage']): boolean => {
      for (const value of [usage.aiCredits, usage.premiumRequests]) {
        if (value !== null && (!Number.isFinite(value) || value < 0)) {
          throw new TypeError('INVALID_COST_USAGE');
        }
      }
      const updated =
        fillCostCheckpoint.run(
          usage.aiCredits, usage.premiumRequests, now(), checkpoint.runId, checkpoint.stage,
          checkpoint.runSessionId, checkpoint.source, checkpoint.sourceId, checkpoint.observationMarker,
        ).changes === 1;
      if (updated) touchOwnedSnapshotVersion(checkpoint.runId);
      return updated;
    },
  );
  const updateLocalTurn = db.transaction((sessionRowId: string, patch: LocalTurnPatch): void => {
    const row = localTurnRow.get(sessionRowId);
    if (!row) return;
    const next = { ...toLocalTurn(row), ...patch };
    const clippedHistory = next.statusHistory.slice(-MAX_LOCAL_TURN_HISTORY_ITEMS);
    writeLocalTurn.run(
      next.resultSha, next.status, next.errorCode,
      next.errorNote === null ? null : clip(next.errorNote, MAX_LOCAL_ERROR_CHARS),
      next.failureCategory,
      next.errorDetail === null ? null : clip(next.errorDetail, MAX_LOCAL_ERROR_CHARS),
      next.exitCode,
      next.exitSignal === null ? null : clip(next.exitSignal, MAX_LOCAL_SIGNAL_CHARS),
      next.retryCount, next.toolCallCount, next.failedToolCount,
      next.promptSummary === null ? null : clip(next.promptSummary, MAX_LOCAL_PROMPT_SUMMARY_CHARS),
      next.lastOutputExcerpt === null ? null : clip(next.lastOutputExcerpt, MAX_LOCAL_OUTPUT_EXCERPT_CHARS),
      JSON.stringify(clippedHistory),
      clipAgentLabel(next.agentPackage), clipAgentLabel(next.agentName),
      serializeAgentList(next.agentSkills), serializeAgentList(next.agentScripts, true),
      next.startedAt, next.endedAt, next.heartbeatAt, now(), sessionRowId,
    );
  });

  function buildScopeWhere(runId: string, scope?: { sessionRowId?: string; pieceId?: string }) {
    const clauses = ['run_id = ?'];
    const params: unknown[] = [runId];
    if (scope?.sessionRowId !== undefined) {
      clauses.push('session_row_id = ?');
      params.push(scope.sessionRowId);
    }
    if (scope?.pieceId !== undefined) {
      clauses.push('piece_id = ?');
      params.push(scope.pieceId);
    }
    return { where: clauses.join(' AND '), params };
  }

  return {
    countActivityEventsByEventId: ctx.countActivityEventsByEventId,
    countActivityEventsBySessionEvent(runId: string, sessionRowId: string, eventId: string): number {
      return countActivityEventsBySessionEventStmt.get(runId, sessionRowId, eventId)!.total;
    },
    costHydrationCandidates(limit: number, random: () => number = Math.random): SessionRecord[] {
      if (!Number.isSafeInteger(limit) || limit <= 0) return [];
      const { minimum, maximum } = hydrationBounds.get()!;
      if (minimum === null || maximum === null) return [];
      const pivot = minimum + Math.floor(random() * (maximum - minimum + 1));
      const rows: SessionRow[] = [];
      for (const query of [hydrationMissing, hydrationActive, hydrationRest]) {
        if (rows.length >= limit) break;
        rows.push(...query.all(pivot, maximum + 1, limit - rows.length));
        if (rows.length < limit) rows.push(...query.all(minimum, pivot, limit - rows.length));
      }
      return rows.map(toSession);
    },
    upsertCostCheckpoint: upsertCostCheckpointTxn.immediate,
    fillMissingCostCheckpoint: fillMissingCostCheckpointTxn.immediate,
    costCheckpoints(runId: string): RunCostCheckpoint[] {
      return costCheckpointRows.all(runId).map(toCostCheckpoint);
    },
    usageCandidates(requesterId: string, start: number, end: number) {
      return candidates.all(requesterId, start, end);
    },
    usageMaterials(runIds: readonly string[]) {
      const inputs = new Map<string, { sessions: SessionRecord[]; costs: RunCostCheckpoint[] }>();
      for (const id of runIds) inputs.set(id, { sessions: [], costs: [] });
      if (inputs.size) {
        // Retain older siblings so reused source IDs are attributed exactly as in the report.
        const ids = JSON.stringify(runIds);
        for (const row of periodSessions.iterate(ids)) inputs.get(row.run_id)!.sessions.push(toSession(row));
        for (const row of periodCosts.iterate(ids)) inputs.get(row.run_id)!.costs.push(toCostCheckpoint(row));
      }
      return inputs.values();
    },
    insightsRevision(): string {
      return `${insightsEpoch}:${db.pragma('data_version', { simple: true })}:${changes.get()!.changes}`;
    },
    *insightsMaterials(scope: InsightsScope): Generator<InsightsMaterial> {
      if (scope.connectionIds.length === 0) return;
      let material: InsightsMaterial | undefined;
      let sessionId: string | undefined;
      const { after, connectionIds, ...filters } = scope;
      const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
      for (const connectionId of [...new Set(connectionIds)].sort(compare)) {
        const connectionOrder = after ? compare(connectionId, after.connectionId) : 1;
        if (connectionOrder < 0) continue;
        const repoOrder = after && scope.repoId !== undefined ? compare(scope.repoId, after.repoId) : 0;
        if (connectionOrder === 0 && repoOrder < 0) continue;
        const useAfter = !!after && connectionOrder === 0 && (scope.repoId === undefined || repoOrder === 0);
        const params = { ...filters, connectionId, ...(useAfter && { afterRepo: after.repoId, afterId: after.id }) };
        for (const row of insightsRows[scope.repoId === undefined ? 0 : 1]![useAfter ? 1 : 0]!.iterate(params)) {
          if (material?.run.id !== row.run_id) {
            if (material) yield orderedInsightsMaterial(material);
            material = {
              run: {
                id: row.run_id, repoId: row.insight_repo_id, connectionId: row.insight_connection_id,
                repoOwner: row.insight_repo_owner, repoName: row.insight_repo_name, workItemKey: row.insight_work_item_key,
                title: row.insight_title, issueUrl: row.insight_issue_url, workMode: row.insight_work_mode,
                state: row.insight_state, updatedAt: row.insight_updated_at,
              },
              sessions: [],
              costs: [],
            };
            sessionId = undefined;
          }
          if (sessionId !== row.id) {
            material.sessions.push(toSession(row));
            sessionId = row.id;
          }
          if (row.insight_cost !== null) {
            material.costs.push(toCostCheckpoint(JSON.parse(row.insight_cost) as CostCheckpointRow));
          }
        }
      }
      if (material) yield orderedInsightsMaterial(material);
    },
    addLocalTurn(input: NewLocalTurn): LocalTurnRecord {
      const at = now();
      const summary = input.promptSummary == null ? null : clip(input.promptSummary, MAX_LOCAL_PROMPT_SUMMARY_CHARS);
      const historyJson = JSON.stringify([{ status: 'queued', at }]);
      return toLocalTurn(
        insertLocalTurn.get(
          input.sessionRowId, input.runId, input.passKind, input.baseSha, summary, historyJson,
          clipAgentLabel(input.agentPackage), clipAgentLabel(input.agentName),
          serializeAgentList(input.agentSkills), serializeAgentList(input.agentScripts, true), at, at,
        ) as LocalTurnRow,
      );
    },
    localTurn(sessionRowId: string): LocalTurnRecord | undefined {
      const row = localTurnRow.get(sessionRowId);
      return row && toLocalTurn(row);
    },
    localTurnsForRun(runId: string): LocalTurnRecord[] {
      return localTurnsByRunRows.all(runId).map(toLocalTurn);
    },
    activeLocalTurns(runId?: string): LocalTurnRecord[] {
      return (runId === undefined ? activeLocalTurnRows.all() : activeLocalTurnRowsByRun.all(runId)).map(toLocalTurn);
    },
    updateLocalTurn: updateLocalTurn.immediate,
    appendLocalSessionEvent(input: NewLocalSessionEvent): LocalSessionEventRecord {
      const at = input.occurredAt ?? now();
      const json = JSON.stringify(input.payload);
      return toLocalSessionEvent(
        insertLocalSessionEvent.get(input.runId, input.sessionRowId, input.kind, json, at) as LocalSessionEventRow,
      );
    },
    countLocalSessionEvents(sessionRowId: string): number {
      return countLocalSessionEventsRow.get(sessionRowId)?.total ?? 0;
    },
    localSessionEvents(
      runId: string,
      options?: { sessionRowId?: string; afterSeq?: number; beforeSeq?: number; tail?: boolean; limit?: number },
    ): LocalSessionEventRecord[] {
      const limit = Math.min(MAX_EVENT_PAGE_LIMIT, Math.max(1, options?.limit ?? DEFAULT_EVENT_PAGE_LIMIT));
      if (options?.tail || options?.beforeSeq !== undefined) {
        const beforeSeq = options.beforeSeq ?? Number.MAX_SAFE_INTEGER;
        const descRows =
          options.sessionRowId === undefined
            ? localSessionEventsTailByRun.all(runId, beforeSeq, limit)
            : localSessionEventsTailBySession.all(runId, options.sessionRowId, beforeSeq, limit);
        return descRows.reverse().map(toLocalSessionEvent);
      }
      const afterSeq = options?.afterSeq ?? 0;
      const rows =
        options?.sessionRowId === undefined
          ? localSessionEventsByRun.all(runId, afterSeq, limit)
          : localSessionEventsBySession.all(runId, options.sessionRowId, afterSeq, limit);
      return rows.map(toLocalSessionEvent);
    },
    purgeExpiredLocalSessionEvents(cutoffAt: number): number {
      return purgeExpiredLocalSessionEventsStmt.run(cutoffAt).changes;
    },
    appendActivityEvent(input: NewActivityEvent): ActivityEventRecord | null {
      const at = input.occurredAt ?? now();
      const row = insertActivityEvent.get(
        input.runId, input.pieceId ?? null, input.sessionRowId ?? null, input.runtimeSource,
        input.eventId, input.sourceVersion ?? null, input.parentEventId ?? null, input.sdkType,
        input.category, input.level, input.status, clip(input.title, MAX_ACTIVITY_EVENT_TITLE_CHARS),
        JSON.stringify(input.payload), at,
      );
      return row ? toActivityEvent(row) : null;
    },
    activityEvents(runId: string, query: ActivityEventQuery = {}): ActivityEventRecord[] {
      const limit = Math.min(MAX_EVENT_PAGE_LIMIT, Math.max(1, query.limit ?? DEFAULT_EVENT_PAGE_LIMIT));
      const clauses = ['run_id = ?'];
      const params: unknown[] = [runId];
      if (query.minLevel !== undefined) {
        clauses.push('level <= ?');
        params.push(typeof query.minLevel === 'string' ? levelToNumber(query.minLevel) : query.minLevel);
      }
      if (query.categories !== undefined && query.categories.length > 0) {
        const allowed = query.categories.filter((category) => ALLOWED_ACTIVITY_CATEGORIES.has(category));
        if (allowed.length === 0) return [];
        clauses.push(`category IN (${allowed.map(() => '?').join(',')})`);
        params.push(...allowed);
      }
      if (query.sessionRowId !== undefined) {
        clauses.push('session_row_id = ?');
        params.push(query.sessionRowId);
      }
      if (query.pieceId !== undefined) {
        clauses.push('piece_id = ?');
        params.push(query.pieceId);
      }
      if (query.afterSeq !== undefined) {
        clauses.push('seq > ?');
        params.push(query.afterSeq);
      }
      if (query.beforeSeq !== undefined) {
        clauses.push('seq < ?');
        params.push(query.beforeSeq);
      }
      const descending = query.tail === true || (query.beforeSeq !== undefined && query.afterSeq === undefined);
      const sql = `SELECT * FROM run_activity_events WHERE ${clauses.join(' AND ')} ORDER BY seq ${descending ? 'DESC' : 'ASC'} LIMIT ?`;
      params.push(limit);
      const rows = db.prepare<unknown[], ActivityEventRow>(sql).all(...params);
      return (descending ? rows.reverse() : rows).map(toActivityEvent);
    },
    activityLevelCounts(runId: string, scope?: { sessionRowId?: string; pieceId?: string }): ActivityLevelCounts {
      const { where, params } = buildScopeWhere(runId, scope);
      const counts: ActivityLevelCounts = { error: 0, warn: 0, info: 0, debug: 0, trace: 0 };
      const rows = db
        .prepare<unknown[], { level: ActivityLevel; total: number }>(
          `SELECT level, COUNT(*) AS total FROM run_activity_events WHERE ${where} GROUP BY level`,
        )
        .all(...params);
      for (const row of rows) counts[numberToLevel(row.level)] = row.total;
      return counts;
    },
    activityLevelCountsSnapshot(
      runId: string,
      scope?: { sessionRowId?: string; pieceId?: string },
    ): { seq: number; levelCounts: ActivityLevelCounts } {
      const { where, params } = buildScopeWhere(runId, scope);
      const levelCounts: ActivityLevelCounts = { error: 0, warn: 0, info: 0, debug: 0, trace: 0 };
      let maxSeq = 0;
      const rows = db
        .prepare<unknown[], { level: ActivityLevel; total: number; max_seq: number | null }>(
          `SELECT level, COUNT(*) AS total, MAX(seq) AS max_seq FROM run_activity_events WHERE ${where} GROUP BY level`,
        )
        .all(...params);
      for (const row of rows) {
        levelCounts[numberToLevel(row.level)] = row.total;
        if (row.max_seq !== null && row.max_seq > maxSeq) maxSeq = row.max_seq;
      }
      return { seq: maxSeq, levelCounts };
    },
    markActivityFinalized(runId: string, at?: number): boolean {
      return markActivityFinalizedStmt.run(at ?? now(), runId).changes === 1;
    },
    runsPendingActivityFinalization(limit = 50): RunRecord[] {
      if (!Number.isSafeInteger(limit) || limit <= 0) return [];
      return pendingActivityFinalizationRows.all(limit).map(toRun);
    },
    pruneOldActivityEvents: pruneOldActivityEventsTxn.immediate,
    countRunFindings(runId: string): number {
      return countRunFindingsRow.get(runId, runId)?.total ?? 0;
    },
  };
}
