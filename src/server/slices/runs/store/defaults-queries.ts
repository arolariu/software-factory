import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { RunDefaultsDto } from '../../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { ActivePiece, RunRecord, WorkMode } from '../types.js';
import { NONTERMINAL_RUN_SQL } from './constants.js';
import {
  toRun,
  toTakeoverIntent,
  type Receipt,
  type RequestKind,
  type RunRow,
  type RunStoreContext,
  type RunTakeoverIntent,
  type TakeoverIntentRow,
} from './row-mappers.js';

/** Returns a callback for when the visual-evidence gate is disabled: runs held on `VISUAL_EVIDENCE_INVALID` are due at once. */
export function createHeldRunsRescheduler(db: SQLite.Database): (at: number) => void {
  const reschedule = db.prepare<[number]>(
    "UPDATE runs SET next_poll_at=? WHERE state='needs_attention' AND attention_code='VISUAL_EVIDENCE_INVALID'",
  );
  return (at) => { reschedule.run(at); };
}

/** Builds request-receipt, user run-defaults, and repository-scoped active-run queries. */
export function createDefaultsAndRequestQueries(ctx: RunStoreContext) {
  const { db, now } = ctx;

  const requestRow = db.prepare<
    [string, string],
    { kind: RequestKind; fingerprint: string; run_id: string; operation_id: string }
  >('SELECT kind,fingerprint,run_id,operation_id FROM run_requests WHERE requester_id=? AND request_id=?');
  const insertRequest = db.prepare(
    `INSERT INTO run_requests (requester_id,request_id,kind,fingerprint,run_id,operation_id,created_at)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(requester_id,request_id) DO NOTHING`,
  );
  const requestByOperation = db.prepare<
    [string],
    { requester_id: string; kind: RequestKind; run_id: string }
  >('SELECT requester_id,kind,run_id FROM run_requests WHERE operation_id=?');
  const defaultsRow = db.prepare<
    [string],
    {
      work_mode: WorkMode | null;
      planner_model: string | null;
      implementer_model: string | null;
      reviewer_model: string | null;
      merger_model: string | null;
    }
  >(
    'SELECT work_mode,planner_model,implementer_model,reviewer_model,merger_model FROM run_defaults WHERE user_id=?',
  );
  const upsertDefaults = db.prepare(
    `INSERT INTO run_defaults (user_id,work_mode,planner_model,implementer_model,reviewer_model,merger_model,updated_at)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET work_mode=excluded.work_mode,planner_model=excluded.planner_model,
      implementer_model=excluded.implementer_model,reviewer_model=excluded.reviewer_model,merger_model=excluded.merger_model,
      updated_at=excluded.updated_at`,
  );
  const repositoryRuns = db.prepare<[string], RunRow>(
    `SELECT * FROM runs WHERE repo_id=? AND ${NONTERMINAL_RUN_SQL} ORDER BY created_at,id`,
  );
  const repositoryPieces = db.prepare<[string], ActivePiece>(
    `SELECT p.run_id AS runId,p.piece_id AS pieceId,p.issue_number AS issueNumber FROM run_pieces p JOIN runs r ON r.id=p.run_id
    WHERE r.repo_id=? AND r.${NONTERMINAL_RUN_SQL} ORDER BY r.created_at,r.id,p.ordinal`,
  );
  const repositoryPulls = db.prepare<[string], { pull_number: number }>(
    'SELECT pull_number FROM runs WHERE repo_id=? AND pull_number IS NOT NULL ORDER BY pull_number',
  );
  const takeoverIntentRow = db.prepare<[string], TakeoverIntentRow>(
    'SELECT * FROM run_takeover_intents WHERE run_id=?',
  );
  const takeoverIntentRows = db.prepare<[], TakeoverIntentRow>(
    'SELECT * FROM run_takeover_intents ORDER BY created_at,run_id',
  );
  const upsertTakeoverIntentStmt = db.prepare(`INSERT INTO run_takeover_intents
    (run_id,requester_id,request_id,fingerprint,expected_epoch,target_epoch,expected_blob_sha,target_blob_sha,
      copilot_account_id,connection_generation,intent,clear_guidance,factory_managed_transfer,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(run_id) DO UPDATE SET
      requester_id=excluded.requester_id,request_id=excluded.request_id,fingerprint=excluded.fingerprint,
      expected_epoch=excluded.expected_epoch,target_epoch=excluded.target_epoch,
      expected_blob_sha=excluded.expected_blob_sha,target_blob_sha=excluded.target_blob_sha,
      copilot_account_id=excluded.copilot_account_id,connection_generation=excluded.connection_generation,
      intent=excluded.intent,clear_guidance=excluded.clear_guidance,
      factory_managed_transfer=excluded.factory_managed_transfer,updated_at=excluded.updated_at`);
  const deleteTakeoverIntentStmt = db.prepare('DELETE FROM run_takeover_intents WHERE run_id=?');

  return {
    receipt(
      requesterId: string,
      requestId: string,
      kind: RequestKind,
      fingerprint: string,
    ): Receipt | undefined {
      const row = requestRow.get(requesterId, requestId);
      if (!row) return undefined;
      if (row.kind !== kind || row.fingerprint !== fingerprint) {
        throw new ApiFailure('REQUEST_ID_REUSED');
      }
      return { runId: row.run_id, operationId: row.operation_id };
    },
    recordRequest(
      requesterId: string,
      requestId: string,
      kind: RequestKind,
      fingerprint: string,
      runId: string,
    ): Receipt {
      const operationId = randomUUID();
      if (
        insertRequest.run(requesterId, requestId, kind, fingerprint, runId, operationId, now())
          .changes === 0
      ) {
        throw new ApiFailure('REQUEST_ID_REUSED');
      }
      return { runId, operationId };
    },
    operation(
      operationId: string,
    ): { requesterId: string; kind: RequestKind; runId: string } | undefined {
      const row = requestByOperation.get(operationId);
      return row && { requesterId: row.requester_id, kind: row.kind, runId: row.run_id };
    },
    runDefaults(userId: string): RunDefaultsDto | undefined {
      const row = defaultsRow.get(userId);
      return (
        row && {
          workMode: row.work_mode,
          plannerModel: row.planner_model,
          implementerModel: row.implementer_model,
          reviewerModel: row.reviewer_model,
          mergerModel: row.merger_model,
        }
      );
    },
    saveRunDefaults(userId: string, defaults: RunDefaultsDto): void {
      const mergerModel =
        defaults.mergerModel === undefined
          ? (defaultsRow.get(userId)?.merger_model ?? null)
          : defaults.mergerModel;
      upsertDefaults.run(
        userId,
        defaults.workMode,
        defaults.plannerModel,
        defaults.implementerModel,
        defaults.reviewerModel,
        mergerModel,
        now(),
      );
    },
    activeRunsIn(repoId: string): RunRecord[] {
      return repositoryRuns.all(repoId).map(toRun);
    },
    activePiecesIn(repoId: string): ActivePiece[] {
      return repositoryPieces.all(repoId);
    },
    recordedPulls(repoId: string): number[] {
      return repositoryPulls.all(repoId).map(({ pull_number }) => pull_number);
    },
    getTakeoverIntent(runId: string): RunTakeoverIntent | undefined {
      const row = takeoverIntentRow.get(runId);
      return row && toTakeoverIntent(row);
    },
    saveTakeoverIntent(intent: Omit<RunTakeoverIntent, 'createdAt' | 'updatedAt'>): RunTakeoverIntent {
      const at = now();
      upsertTakeoverIntentStmt.run(
        intent.runId, intent.requesterId, intent.requestId, intent.fingerprint,
        intent.expectedEpoch, intent.targetEpoch, intent.expectedBlobSha, intent.targetBlobSha,
        intent.copilotAccountId, intent.connectionGeneration, intent.intent,
        Number(intent.clearGuidance), Number(intent.factoryManagedTransfer), at, at,
      );
      return toTakeoverIntent(takeoverIntentRow.get(intent.runId) as TakeoverIntentRow);
    },
    deleteTakeoverIntent(runId: string): void {
      deleteTakeoverIntentStmt.run(runId);
    },
    listTakeoverIntents(): RunTakeoverIntent[] {
      return takeoverIntentRows.all().map(toTakeoverIntent);
    },
  };
}
