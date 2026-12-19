import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import { ApiFailure } from '../../../core/http/problems.js';
import { redactSecrets } from '../../../core/security/activity-redact.js';
import {
  GIT_SHA_HEX_PATTERN,
  LAPSE_WINDOW_MS,
  MAX_CONSECUTIVE_DECLINES,
  OFFER_TIMEOUT_MS,
  SANITIZE_CONTROL_CHARS_PATTERN,
  VALID_BYOC_ERROR_CATEGORIES,
} from '../constants.js';
import type {
  ByocErrorCategory,
  ByocLeaseOfferPayload,
  ByocLeasePassKind,
  ByocLeaseRecord,
  ByocLeaseRole,
  ByocLeaseState,
  ByocQuestionRecord,
  ByocQuestionState,
  HeldSessionSummary,
  LeaseValidationResult,
  NewByocLeaseInput,
  SessionEventItem,
} from '../types.js';

/** Persistence store owning `byoc_leases` and `byoc_questions` tables (ADR 0021). */
export interface LeasesQuestionsStore {
  enqueueLease(input: NewByocLeaseInput): ByocLeaseRecord;
  getLease(leaseId: string): ByocLeaseRecord | null;
  getActiveLeaseForSession(sessionRowId: string): ByocLeaseRecord | null;
  listLeasesForRun(runId: string): ByocLeaseRecord[];
  listQueuedLeases(): ByocLeaseRecord[];
  countUsedSlots(at?: number): { total: number; byRunner: Map<string, number> };
  countActiveLeasesForRunner(runnerId: string): number;
  markOffered(leaseId: string): ByocLeaseRecord | null;
  markAccepted(leaseId: string, epoch: number): ByocLeaseRecord | null;
  recordOfferDeclineOrTimeout(
    leaseId: string,
    epoch: number,
    reason: string,
  ): { lease: ByocLeaseRecord; failed: boolean } | null;
  listTimedOutOffers(timeoutMs?: number): ByocLeaseRecord[];
  markLapsedForRunner(runnerId: string, lapseWindowMs?: number): ByocLeaseRecord[];
  failExpiredLapsedLeases(): ByocLeaseRecord[];
  reconcileHeldSessions(
    runnerId: string,
    heldSessions: readonly HeldSessionSummary[],
  ): { readopted: ByocLeaseRecord[]; missing: ByocLeaseRecord[] };
  updateSessionState(
    leaseId: string,
    epoch: number,
    input: {
      state: string;
      resultSha?: string | undefined;
      errorCode?: string | undefined;
      errorCategory?: string | undefined;
      errorNote?: string | undefined;
    },
  ): ByocLeaseRecord | null;
  revokeRunLeases(runId: string, reason: string): ByocLeaseRecord[];
  revokeRunnerLeases(runnerId: string, reason: string): ByocLeaseRecord[];
  validateCurrentLease(runnerId: string, leaseId: string, epoch: number): LeaseValidationResult;
  processSessionEvents(
    leaseId: string,
    epoch: number,
    events: readonly SessionEventItem[],
    onNewEvent: (event: SessionEventItem) => void,
    runInTransaction?: <T>(fn: () => T) => T,
  ): { ackedSeq: number } | null;
  askQuestion(input: {
    id: string;
    runId: string;
    leaseId: string;
    sessionRowId: string;
    question: string;
    choices?: readonly string[] | undefined;
  }): { question: ByocQuestionRecord; lease: ByocLeaseRecord; created: boolean };
  listOpenQuestions(runId: string): ByocQuestionRecord[];
  answerQuestion(
    runId: string,
    questionId: string,
    answer: string,
  ): { question: ByocQuestionRecord; lease: ByocLeaseRecord };
  listUndeliveredAnswers(leaseId: string): ByocQuestionRecord[];
  markAnswerDelivered(questionId: string): boolean;
}

interface LeaseRow {
  id: string;
  run_id: string;
  session_row_id: string;
  runner_id: string;
  epoch: number;
  role: ByocLeaseRole;
  pass_kind: ByocLeasePassKind;
  state: ByocLeaseState;
  offer_payload_json: string;
  last_acked_seq: number;
  result_sha: string | null;
  error_code: string | null;
  error_category: ByocErrorCategory | null;
  error_note: string | null;
  consecutive_declines: number;
  offered_at: number | null;
  accepted_at: number | null;
  lapsed_at: number | null;
  lapse_deadline_at: number | null;
  ended_at: number | null;
  created_at: number;
  updated_at: number;
}

interface QuestionRow {
  id: string;
  run_id: string;
  lease_id: string;
  session_row_id: string;
  question: string;
  choices_json: string | null;
  state: ByocQuestionState;
  answer: string | null;
  delivered: number;
  created_at: number;
  answered_at: number | null;
}

function sanitizeCode(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(SANITIZE_CONTROL_CHARS_PATTERN, '').trim();
  const value = cleaned.length > 0 ? cleaned : fallback;
  return value.length <= 80 ? value : value.slice(0, 80);
}

function sanitizeCategory(raw: string | undefined, fallback: ByocErrorCategory): ByocErrorCategory {
  if (raw !== undefined && VALID_BYOC_ERROR_CATEGORIES.has(raw)) {
    return raw as ByocErrorCategory;
  }
  return fallback;
}

function sanitizeText(raw: string, maxChars: number): string {
  const cleaned = redactSecrets(raw.replace(SANITIZE_CONTROL_CHARS_PATTERN, ' ').trim());
  if (cleaned.length <= maxChars) return cleaned;
  return Array.from(cleaned).slice(0, maxChars).join('');
}

function mapLease(row: LeaseRow): ByocLeaseRecord {
  return {
    id: row.id,
    runId: row.run_id,
    sessionRowId: row.session_row_id,
    runnerId: row.runner_id,
    epoch: row.epoch,
    role: row.role,
    passKind: row.pass_kind,
    state: row.state,
    offer: JSON.parse(row.offer_payload_json) as ByocLeaseOfferPayload,
    lastAckedSeq: row.last_acked_seq,
    resultSha: row.result_sha,
    errorCode: row.error_code,
    errorCategory: row.error_category,
    errorNote: row.error_note,
    consecutiveDeclines: row.consecutive_declines,
    offeredAt: row.offered_at,
    acceptedAt: row.accepted_at,
    lapsedAt: row.lapsed_at,
    lapseDeadlineAt: row.lapse_deadline_at,
    endedAt: row.ended_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapQuestion(row: QuestionRow): ByocQuestionRecord {
  return {
    id: row.id,
    runId: row.run_id,
    leaseId: row.lease_id,
    sessionRowId: row.session_row_id,
    question: row.question,
    choices: row.choices_json === null ? null : (JSON.parse(row.choices_json) as string[]),
    state: row.state,
    answer: row.answer,
    delivered: row.delivered === 1,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
  };
}

/** Creates the SQLite persistence store managing `byoc_leases` and `byoc_questions`. */
export function createLeasesQuestionsStore(
  db: SQLite.Database,
  now: () => number = Date.now,
): LeasesQuestionsStore {
  const selectLeaseById = db.prepare<[string], LeaseRow>('SELECT * FROM byoc_leases WHERE id = ?');
  const selectActiveLeaseForSession = db.prepare<[string], LeaseRow>(`
    SELECT * FROM byoc_leases
    WHERE session_row_id = ? AND state IN ('queued', 'offered', 'active', 'waiting_owner', 'lapsed')
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `);
  const selectLeasesByRun = db.prepare<[string], LeaseRow>(
    'SELECT * FROM byoc_leases WHERE run_id = ? ORDER BY created_at ASC, id ASC',
  );
  const selectQueuedLeases = db.prepare<[], LeaseRow>(
    "SELECT * FROM byoc_leases WHERE state = 'queued' ORDER BY created_at ASC, id ASC",
  );
  const selectQuestionById = db.prepare<[string], QuestionRow>('SELECT * FROM byoc_questions WHERE id = ?');
  const selectQuestionByRunAndId = db.prepare<[string, string], QuestionRow>(
    'SELECT * FROM byoc_questions WHERE run_id = ? AND id = ?',
  );
  const selectOpenQuestionsByRun = db.prepare<[string], QuestionRow>(
    "SELECT * FROM byoc_questions WHERE run_id = ? AND state = 'open' ORDER BY created_at ASC, id ASC",
  );
  const selectHasOpenQuestionForLease = db.prepare<[string], { present: number }>(
    "SELECT 1 AS present FROM byoc_questions WHERE lease_id = ? AND state = 'open' LIMIT 1",
  );
  const selectUndeliveredAnswers = db.prepare<[string], QuestionRow>(
    "SELECT * FROM byoc_questions WHERE lease_id = ? AND state = 'answered' AND delivered = 0 ORDER BY answered_at ASC, id ASC",
  );

  function cancelOpenQuestionsForLease(leaseId: string, nextState: 'cancelled' | 'expired'): void {
    db.prepare("UPDATE byoc_questions SET state = ? WHERE lease_id = ? AND state = 'open'").run(nextState, leaseId);
  }

  return {
    enqueueLease(input: NewByocLeaseInput): ByocLeaseRecord {
      const id = input.id ?? randomUUID();
      const at = now();
      db.prepare(`
        INSERT INTO byoc_leases (
          id, run_id, session_row_id, runner_id, epoch, role, pass_kind,
          state, offer_payload_json, last_acked_seq, consecutive_declines,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, 1, ?, ?, 'queued', ?, 0, 0, ?, ?)
      `).run(
        id,
        input.runId,
        input.sessionRowId,
        input.runnerId,
        input.role,
        input.passKind,
        JSON.stringify(input.offer),
        at,
        at,
      );
      return mapLease(selectLeaseById.get(id)!);
    },

    getLease(leaseId: string): ByocLeaseRecord | null {
      const row = selectLeaseById.get(leaseId);
      return row ? mapLease(row) : null;
    },

    getActiveLeaseForSession(sessionRowId: string): ByocLeaseRecord | null {
      const row = selectActiveLeaseForSession.get(sessionRowId);
      return row ? mapLease(row) : null;
    },

    listLeasesForRun(runId: string): ByocLeaseRecord[] {
      return selectLeasesByRun.all(runId).map(mapLease);
    },

    listQueuedLeases(): ByocLeaseRecord[] {
      return selectQueuedLeases.all().map(mapLease);
    },

    countUsedSlots(at: number = now()): { total: number; byRunner: Map<string, number> } {
      const rows = db.prepare<[number], { runner_id: string; used: number }>(`
        SELECT runner_id, COUNT(*) AS used
        FROM byoc_leases
        WHERE state IN ('offered', 'active', 'waiting_owner')
           OR (state = 'lapsed' AND (lapse_deadline_at IS NULL OR lapse_deadline_at > ?))
        GROUP BY runner_id
      `).all(at);
      const byRunner = new Map<string, number>();
      let total = 0;
      for (const row of rows) {
        byRunner.set(row.runner_id, row.used);
        total += row.used;
      }
      return { total, byRunner };
    },

    countActiveLeasesForRunner(runnerId: string): number {
      const row = db.prepare<[string], { count: number }>(`
        SELECT COUNT(*) AS count FROM byoc_leases
        WHERE runner_id = ? AND state IN ('offered', 'active', 'waiting_owner', 'lapsed')
      `).get(runnerId);
      return row?.count ?? 0;
    },

    markOffered(leaseId: string): ByocLeaseRecord | null {
      return db.transaction(() => {
        const existing = selectLeaseById.get(leaseId);
        if (!existing || existing.state !== 'queued') return null;
        const at = now();
        const nextEpoch = existing.offered_at === null ? existing.epoch : existing.epoch + 1;
        db.prepare(`
          UPDATE byoc_leases
          SET state = 'offered', epoch = ?, offered_at = ?, updated_at = ?
          WHERE id = ? AND state = 'queued'
        `).run(nextEpoch, at, at, leaseId);
        return mapLease(selectLeaseById.get(leaseId)!);
      }).immediate();
    },

    markAccepted(leaseId: string, epoch: number): ByocLeaseRecord | null {
      const at = now();
      const result = db.prepare(`
        UPDATE byoc_leases
        SET state = 'active', accepted_at = ?, consecutive_declines = 0, updated_at = ?
        WHERE id = ? AND state = 'offered' AND epoch = ?
      `).run(at, at, leaseId, epoch);
      if (result.changes === 0) return null;
      return mapLease(selectLeaseById.get(leaseId)!);
    },

    recordOfferDeclineOrTimeout(
      leaseId: string,
      epoch: number,
      reason: string,
    ): { lease: ByocLeaseRecord; failed: boolean } | null {
      return db.transaction(() => {
        const existing = selectLeaseById.get(leaseId);
        if (!existing || existing.state !== 'offered' || existing.epoch !== epoch) return null;
        const at = now();
        const nextDeclines = existing.consecutive_declines + 1;
        if (nextDeclines >= MAX_CONSECUTIVE_DECLINES) {
          const code = sanitizeCode(reason, 'OFFER_DECLINED');
          const category: ByocErrorCategory = code === 'OFFER_TIMEOUT' ? 'timeout' : 'startup';
          const note = sanitizeText(`Runner failed to accept lease after ${nextDeclines} attempts (${code}).`, 2000);
          db.prepare(`
            UPDATE byoc_leases
            SET state = 'failed', error_code = ?, error_category = ?, error_note = ?,
                consecutive_declines = ?, ended_at = ?, updated_at = ?
            WHERE id = ? AND state = 'offered' AND epoch = ?
          `).run(code, category, note, nextDeclines, at, at, leaseId, epoch);
          return { lease: mapLease(selectLeaseById.get(leaseId)!), failed: true };
        }
        db.prepare(`
          UPDATE byoc_leases
          SET state = 'queued', consecutive_declines = ?, updated_at = ?
          WHERE id = ? AND state = 'offered' AND epoch = ?
        `).run(nextDeclines, at, leaseId, epoch);
        return { lease: mapLease(selectLeaseById.get(leaseId)!), failed: false };
      }).immediate();
    },

    listTimedOutOffers(timeoutMs: number = OFFER_TIMEOUT_MS): ByocLeaseRecord[] {
      const cutoff = now() - timeoutMs;
      return db.prepare<[number], LeaseRow>(`
        SELECT * FROM byoc_leases
        WHERE state = 'offered' AND offered_at IS NOT NULL AND offered_at <= ?
        ORDER BY offered_at ASC, id ASC
      `).all(cutoff).map(mapLease);
    },

    markLapsedForRunner(runnerId: string, lapseWindowMs: number = LAPSE_WINDOW_MS): ByocLeaseRecord[] {
      return db.transaction(() => {
        const rows = db.prepare<[string], LeaseRow>(`
          SELECT * FROM byoc_leases
          WHERE runner_id = ? AND state IN ('active', 'waiting_owner')
          ORDER BY created_at ASC, id ASC
        `).all(runnerId);
        if (rows.length === 0) return [];
        const at = now();
        const deadline = at + lapseWindowMs;
        db.prepare(`
          UPDATE byoc_leases
          SET state = 'lapsed', lapsed_at = ?, lapse_deadline_at = ?, updated_at = ?
          WHERE runner_id = ? AND state IN ('active', 'waiting_owner')
        `).run(at, deadline, at, runnerId);
        return rows.map((row) => mapLease(selectLeaseById.get(row.id)!));
      }).immediate();
    },

    failExpiredLapsedLeases(): ByocLeaseRecord[] {
      return db.transaction(() => {
        const at = now();
        const rows = db.prepare<[number], LeaseRow>(`
          SELECT * FROM byoc_leases
          WHERE state = 'lapsed' AND lapse_deadline_at IS NOT NULL AND lapse_deadline_at <= ?
          ORDER BY lapse_deadline_at ASC, id ASC
        `).all(at);
        if (rows.length === 0) return [];
        const update = db.prepare(`
          UPDATE byoc_leases
          SET state = 'failed', error_code = 'RUNNER_LOST', error_category = 'interrupted',
              error_note = 'Runner did not reconnect within the lapse window.',
              ended_at = ?, updated_at = ?
          WHERE id = ? AND state = 'lapsed'
        `);
        const failed: ByocLeaseRecord[] = [];
        for (const row of rows) {
          update.run(at, at, row.id);
          cancelOpenQuestionsForLease(row.id, 'expired');
          failed.push(mapLease(selectLeaseById.get(row.id)!));
        }
        return failed;
      }).immediate();
    },

    reconcileHeldSessions(
      runnerId: string,
      heldSessions: readonly HeldSessionSummary[],
    ): { readopted: ByocLeaseRecord[]; missing: ByocLeaseRecord[] } {
      return db.transaction(() => {
        const rows = db.prepare<[string], LeaseRow>(`
          SELECT * FROM byoc_leases
          WHERE runner_id = ? AND state IN ('offered', 'active', 'waiting_owner', 'lapsed')
          ORDER BY created_at ASC, id ASC
        `).all(runnerId);
        if (rows.length === 0) return { readopted: [], missing: [] };

        const heldByLease = new Map<string, HeldSessionSummary>();
        for (const item of heldSessions) {
          heldByLease.set(item.leaseId, item);
        }

        const at = now();
        const readopted: ByocLeaseRecord[] = [];
        const missing: ByocLeaseRecord[] = [];

        for (const row of rows) {
          const held = heldByLease.get(row.id);
          if (held && held.sessionId === row.session_row_id && held.epoch === row.epoch) {
            if (row.state === 'offered') {
              db.prepare(`
                UPDATE byoc_leases
                SET state = 'active', epoch = epoch + 1, accepted_at = ?, consecutive_declines = 0,
                    lapsed_at = NULL, lapse_deadline_at = NULL, updated_at = ?
                WHERE id = ?
              `).run(at, at, row.id);
            } else {
              const hasOpenQuestion = selectHasOpenQuestionForLease.get(row.id) !== undefined;
              const nextState: ByocLeaseState = hasOpenQuestion ? 'waiting_owner' : 'active';
              db.prepare(`
                UPDATE byoc_leases
                SET state = ?, epoch = epoch + 1, lapsed_at = NULL, lapse_deadline_at = NULL, updated_at = ?
                WHERE id = ?
              `).run(nextState, at, row.id);
            }
            readopted.push(mapLease(selectLeaseById.get(row.id)!));
          } else if (row.state !== 'offered') {
            db.prepare(`
              UPDATE byoc_leases
              SET state = 'failed', error_code = 'SESSION_MISSING', error_category = 'interrupted',
                  error_note = 'Runner reconnected without holding this session.',
                  ended_at = ?, updated_at = ?
              WHERE id = ?
            `).run(at, at, row.id);
            cancelOpenQuestionsForLease(row.id, 'cancelled');
            missing.push(mapLease(selectLeaseById.get(row.id)!));
          }
        }

        return { readopted, missing };
      }).immediate();
    },

    updateSessionState(leaseId, epoch, input): ByocLeaseRecord | null {
      return db.transaction(() => {
        const existing = selectLeaseById.get(leaseId);
        if (
          !existing ||
          existing.epoch !== epoch ||
          (existing.state !== 'active' && existing.state !== 'waiting_owner')
        ) {
          return null;
        }
        const at = now();
        const normalizedState = input.state.trim().toLowerCase();
        const completed = normalizedState === 'ended' || normalizedState === 'completed';
        const failed = normalizedState === 'failed' || normalizedState === 'timed_out' || normalizedState === 'aborted';
        const completingFix = completed && existing.pass_kind === 'fix_piece';
        const endingResolution = (completed || failed) && existing.pass_kind === 'resolve_conflicts';
        // Preserve the blocker before terminal cleanup cancels the open question.
        const unanswered = (completingFix || endingResolution) && selectHasOpenQuestionForLease.get(leaseId) !== undefined;
        const fallbackSha = completingFix ? null : existing.result_sha;
        const validSha =
          input.resultSha !== undefined && GIT_SHA_HEX_PATTERN.test(input.resultSha)
            ? input.resultSha
            : fallbackSha;

        if (completed && !unanswered) {
          db.prepare(`
            UPDATE byoc_leases
            SET state = 'completed', result_sha = ?, ended_at = ?, updated_at = ?
            WHERE id = ? AND epoch = ?
          `).run(validSha, at, at, leaseId, epoch);
          cancelOpenQuestionsForLease(leaseId, 'cancelled');
          return mapLease(selectLeaseById.get(leaseId)!);
        }

        if (unanswered || failed) {
          const defaultCode = normalizedState === 'timed_out' ? 'SESSION_TIMEOUT' : 'SESSION_FAILED';
          const defaultCat: ByocErrorCategory = normalizedState === 'timed_out' ? 'timeout' : 'unknown';
          const failure = unanswered ? {
            errorCode: 'AGENT_QUESTION', errorCategory: 'validation',
            errorNote: endingResolution
              ? 'Conflict resolution ended before the owner answered an open question.'
              : 'The fix ended before the owner answered an open question.',
          } : input;
          const errorCode = sanitizeCode(failure.errorCode, defaultCode);
          const errorCategory = sanitizeCategory(failure.errorCategory, defaultCat);
          const errorNote = failure.errorNote !== undefined ? sanitizeText(failure.errorNote, 2000) : null;
          db.prepare(`
            UPDATE byoc_leases
            SET state = 'failed', result_sha = ?, error_code = ?, error_category = ?,
                error_note = ?, ended_at = ?, updated_at = ?
            WHERE id = ? AND epoch = ?
          `).run(validSha, errorCode, errorCategory, errorNote, at, at, leaseId, epoch);
          cancelOpenQuestionsForLease(leaseId, 'cancelled');
          return mapLease(selectLeaseById.get(leaseId)!);
        }

        const nextState: ByocLeaseState = normalizedState === 'waiting_owner' ? 'waiting_owner' : 'active';
        db.prepare(`
          UPDATE byoc_leases
          SET state = ?, result_sha = ?, updated_at = ?
          WHERE id = ? AND epoch = ?
        `).run(nextState, validSha, at, leaseId, epoch);
        return mapLease(selectLeaseById.get(leaseId)!);
      }).immediate();
    },

    revokeRunLeases(runId: string, reason: string): ByocLeaseRecord[] {
      return db.transaction(() => {
        const rows = db.prepare<[string], LeaseRow>(`
          SELECT * FROM byoc_leases
          WHERE run_id = ? AND state IN ('queued', 'offered', 'active', 'waiting_owner', 'lapsed')
          ORDER BY created_at ASC, id ASC
        `).all(runId);
        if (rows.length === 0) return [];
        const at = now();
        const code = sanitizeCode(reason, 'REVOKED');
        const update = db.prepare(`
          UPDATE byoc_leases
          SET state = 'revoked', error_code = ?, error_category = 'interrupted',
              ended_at = ?, updated_at = ?
          WHERE id = ?
        `);
        const revoked: ByocLeaseRecord[] = [];
        for (const row of rows) {
          update.run(code, at, at, row.id);
          cancelOpenQuestionsForLease(row.id, 'cancelled');
          revoked.push(mapLease(selectLeaseById.get(row.id)!));
        }
        return revoked;
      }).immediate();
    },

    revokeRunnerLeases(runnerId: string, reason: string): ByocLeaseRecord[] {
      return db.transaction(() => {
        const rows = db.prepare<[string], LeaseRow>(`
          SELECT * FROM byoc_leases
          WHERE runner_id = ? AND state IN ('queued', 'offered', 'active', 'waiting_owner', 'lapsed')
          ORDER BY created_at ASC, id ASC
        `).all(runnerId);
        if (rows.length === 0) return [];
        const at = now();
        const code = sanitizeCode(reason, 'RUNNER_UNPAIRED');
        const update = db.prepare(`
          UPDATE byoc_leases
          SET state = 'revoked', error_code = ?, error_category = 'interrupted',
              ended_at = ?, updated_at = ?
          WHERE id = ?
        `);
        const revoked: ByocLeaseRecord[] = [];
        for (const row of rows) {
          update.run(code, at, at, row.id);
          cancelOpenQuestionsForLease(row.id, 'cancelled');
          revoked.push(mapLease(selectLeaseById.get(row.id)!));
        }
        return revoked;
      }).immediate();
    },

    validateCurrentLease(runnerId: string, leaseId: string, epoch: number): LeaseValidationResult {
      const row = selectLeaseById.get(leaseId);
      if (!row) return { ok: false, detail: 'REVOKED' };
      if (row.runner_id !== runnerId) return { ok: false, detail: 'MOVED' };
      if (row.state === 'lapsed') return { ok: false, detail: 'LAPSED' };
      if (row.state !== 'active' && row.state !== 'waiting_owner') return { ok: false, detail: 'REVOKED' };
      if (row.epoch !== epoch) return { ok: false, detail: 'EPOCH_STALE' };
      return { ok: true, lease: mapLease(row) };
    },

    processSessionEvents(
      leaseId: string,
      epoch: number,
      events: readonly SessionEventItem[],
      onNewEvent: (event: SessionEventItem) => void,
      runInTransaction?: <T>(fn: () => T) => T,
    ): { ackedSeq: number } | null {
      const execute = (): { ackedSeq: number } | null => {
        const row = selectLeaseById.get(leaseId);
        if (
          !row ||
          row.epoch !== epoch ||
          (row.state !== 'active' && row.state !== 'waiting_owner')
        ) {
          return null;
        }

        let ackedSeq = row.last_acked_seq;
        const fresh = events
          .filter((ev) => ev.seq > ackedSeq)
          .sort((a, b) => a.seq - b.seq);

        for (const ev of fresh) {
          if (ev.seq <= ackedSeq) continue;
          onNewEvent(ev);
          ackedSeq = ev.seq;
        }

        if (ackedSeq > row.last_acked_seq) {
          db.prepare('UPDATE byoc_leases SET last_acked_seq = ?, updated_at = ? WHERE id = ? AND epoch = ?')
            .run(ackedSeq, now(), leaseId, epoch);
        }

        return { ackedSeq };
      };
      return runInTransaction ? runInTransaction(execute) : db.transaction(execute).immediate();
    },

    askQuestion(input): { question: ByocQuestionRecord; lease: ByocLeaseRecord; created: boolean } {
      return db.transaction(() => {
        const existing = selectQuestionById.get(input.id);
        if (existing) {
          if (existing.lease_id !== input.leaseId || existing.session_row_id !== input.sessionRowId) {
            throw new ApiFailure('INVALID_REQUEST');
          }
          const lease = selectLeaseById.get(existing.lease_id)!;
          return { question: mapQuestion(existing), lease: mapLease(lease), created: false };
        }

        const sanitizedQuestion = sanitizeText(input.question, 2000);
        if (sanitizedQuestion.length === 0) {
          throw new ApiFailure('INVALID_REQUEST');
        }
        let choicesJson: string | null = null;
        if (input.choices !== undefined) {
          const cleanedChoices = input.choices
            .map((choice) => sanitizeText(choice, 512))
            .filter((choice) => choice.length > 0)
            .slice(0, 64);
          if (cleanedChoices.length > 0) {
            choicesJson = JSON.stringify(cleanedChoices);
          }
        }

        const at = now();
        db.prepare(`
          INSERT INTO byoc_questions (
            id, run_id, lease_id, session_row_id, question, choices_json,
            state, answer, delivered, created_at, answered_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, 0, ?, NULL)
        `).run(input.id, input.runId, input.leaseId, input.sessionRowId, sanitizedQuestion, choicesJson, at);

        db.prepare(`
          UPDATE byoc_leases
          SET state = 'waiting_owner', updated_at = ?
          WHERE id = ? AND state = 'active'
        `).run(at, input.leaseId);

        return {
          question: mapQuestion(selectQuestionById.get(input.id)!),
          lease: mapLease(selectLeaseById.get(input.leaseId)!),
          created: true,
        };
      }).immediate();
    },

    listOpenQuestions(runId: string): ByocQuestionRecord[] {
      return selectOpenQuestionsByRun.all(runId).map(mapQuestion);
    },

    answerQuestion(
      runId: string,
      questionId: string,
      answer: string,
    ): { question: ByocQuestionRecord; lease: ByocLeaseRecord } {
      const cleanedAnswer = answer.replace(SANITIZE_CONTROL_CHARS_PATTERN, ' ').trim();
      if (cleanedAnswer.length === 0 || cleanedAnswer.length > 4000) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      return db.transaction(() => {
        const existing = selectQuestionByRunAndId.get(runId, questionId);
        if (!existing) throw new ApiFailure('NOT_FOUND');
        if (existing.state !== 'open') throw new ApiFailure('ACTION_UNAVAILABLE');
        const at = now();
        db.prepare(`
          UPDATE byoc_questions
          SET state = 'answered', answer = ?, delivered = 0, answered_at = ?
          WHERE id = ? AND state = 'open'
        `).run(cleanedAnswer, at, questionId);

        const stillOpen = selectHasOpenQuestionForLease.get(existing.lease_id) !== undefined;
        if (!stillOpen) {
          db.prepare(`
            UPDATE byoc_leases
            SET state = 'active', updated_at = ?
            WHERE id = ? AND state = 'waiting_owner'
          `).run(at, existing.lease_id);
        }

        return {
          question: mapQuestion(selectQuestionById.get(questionId)!),
          lease: mapLease(selectLeaseById.get(existing.lease_id)!),
        };
      }).immediate();
    },

    listUndeliveredAnswers(leaseId: string): ByocQuestionRecord[] {
      return selectUndeliveredAnswers.all(leaseId).map(mapQuestion);
    },

    markAnswerDelivered(questionId: string): boolean {
      const result = db.prepare(
        "UPDATE byoc_questions SET delivered = 1 WHERE id = ? AND state = 'answered' AND delivered = 0",
      ).run(questionId);
      return result.changes > 0;
    },
  };
}
