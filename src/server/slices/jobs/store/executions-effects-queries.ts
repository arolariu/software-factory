import { createHash, randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { JobRunYamlDocument } from '../../../../shared/slices/jobs/yaml-schema.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type {
  BeginDraftPublishInput,
  BeginGitHubLaunchInput,
  JobStore,
  RecoverInterruptedJobsResult,
  StartedDraftPublish,
  StartedGitHubLaunch,
  StartedJobEffect,
} from '../types.js';

type PendingCompletionRow = {
  connection_id: string;
  user_id: string;
  job_id: string;
  run_key: string;
  run_doc_json: string;
  attempts: number;
  created_at: number;
  updated_at: number;
};

type EffectState = 'in_flight' | 'confirmed' | 'uncertain' | 'failed';

type DraftPublishEffectRow = {
  id: string;
  user_id: string;
  request_hash: string;
  state: EffectState;
  issue_number: number | null;
  issue_url: string | null;
  problem_code: string | null;
  updated_at: number;
};

type GitHubLaunchEffectRow = {
  id: string;
  state: EffectState;
  issue_number: number | null;
  issue_url: string | null;
  problem_code: string | null;
  updated_at: number;
};

/** Computes the SHA-256 idempotency fingerprint for a `(connectionId, draftId, jobId, runKey)` target. */
export function jobDraftPublishFingerprint(input: {
  connectionId: string;
  jobId: string;
  runKey: string;
  draftId: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        connectionId: input.connectionId,
        draftId: input.draftId,
        jobId: input.jobId,
        runKey: input.runKey,
      }),
    )
    .digest('hex');
}

function mapEffectRow(
  row: Pick<GitHubLaunchEffectRow, 'id' | 'state' | 'issue_number' | 'issue_url' | 'problem_code' | 'updated_at'>,
): Exclude<StartedJobEffect, { state: 'perform' }> {
  if (row.state === 'confirmed') {
    return {
      state: 'confirmed',
      id: row.id,
      issueNumber: row.issue_number!,
      issueUrl: row.issue_url!,
      confirmedAt: row.updated_at,
    };
  }
  if (row.state === 'failed') {
    return {
      state: 'failed',
      id: row.id,
      code: row.problem_code as ApiFailure['code'],
    };
  }
  if (row.state === 'uncertain') {
    return {
      state: 'uncertain',
      id: row.id,
      code: row.problem_code as ApiFailure['code'] | null,
    };
  }
  return { state: 'pending', id: row.id };
}

/** Subset of {@link JobStore} managing `job_pending_completions`, `job_draft_publish_effects`, and `job_github_launch_effects`. */
export type ExecutionsEffectsQueries = Pick<
  JobStore,
  | 'savePendingCompletion'
  | 'listPendingCompletions'
  | 'hasPendingCompletionForJob'
  | 'recordPendingCompletionAttempt'
  | 'deletePendingCompletion'
  | 'beginDraftPublish'
  | 'confirmDraftPublish'
  | 'failDraftPublish'
  | 'uncertainDraftPublish'
  | 'beginGitHubLaunch'
  | 'confirmGitHubLaunch'
  | 'failGitHubLaunch'
  | 'uncertainGitHubLaunch'
  | 'recoverInterrupted'
>;

/** Creates prepared SQLite queries and effect-ledger state transitions for job completions and GitHub effects. */
export function createExecutionsEffectsQueries(
  db: SQLite.Database,
  now: () => number,
): ExecutionsEffectsQueries {
  const upsertPendingCompletionStmt = db.prepare<
    [string, string, string, string, string, number, number]
  >(
    `INSERT INTO job_pending_completions (
        connection_id, user_id, job_id, run_key, run_doc_json, attempts, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(connection_id, job_id, run_key) DO UPDATE SET
        user_id = excluded.user_id,
        run_doc_json = excluded.run_doc_json,
        updated_at = excluded.updated_at`,
  );
  const selectPendingCompletionsForUser = db.prepare<[string], PendingCompletionRow>(
    `SELECT * FROM job_pending_completions
      WHERE user_id = ?
      ORDER BY created_at ASC, connection_id ASC, job_id ASC, run_key ASC`,
  );
  const selectPendingCompletionForJob = db.prepare<[string, string], { present: number }>(
    `SELECT 1 AS present FROM job_pending_completions
      WHERE connection_id = ? AND job_id = ?
      LIMIT 1`,
  );
  const incrementPendingCompletionAttemptStmt = db.prepare<[number, string, string, string]>(
    `UPDATE job_pending_completions
      SET attempts = attempts + 1, updated_at = ?
      WHERE connection_id = ? AND job_id = ? AND run_key = ?`,
  );
  const deletePendingCompletionStmt = db.prepare<[string, string, string]>(
    'DELETE FROM job_pending_completions WHERE connection_id = ? AND job_id = ? AND run_key = ?',
  );

  const findDraftByRequest = db.prepare<[string, string], DraftPublishEffectRow>(
    'SELECT id, user_id, request_hash, state, issue_number, issue_url, problem_code, updated_at FROM job_draft_publish_effects WHERE user_id = ? AND request_id = ?',
  );
  const findDraftByTarget = db.prepare<[string, string, string, string], DraftPublishEffectRow>(
    'SELECT id, user_id, request_hash, state, issue_number, issue_url, problem_code, updated_at FROM job_draft_publish_effects WHERE connection_id = ? AND job_id = ? AND run_key = ? AND draft_id = ?',
  );
  const insertDraftEffect = db.prepare(
    `INSERT INTO job_draft_publish_effects (
        id, user_id, connection_id, job_id, run_key, draft_id, request_id, request_hash,
        state, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in_flight', ?, ?)`,
  );
  const resetFailedDraftEffect = db.prepare(
    `UPDATE job_draft_publish_effects
      SET id = ?, request_id = ?, request_hash = ?, state = 'in_flight', problem_code = NULL, updated_at = ?
      WHERE id = ? AND state = 'failed'`,
  );
  const confirmDraftEffect = db.prepare(
    `UPDATE job_draft_publish_effects
      SET state = 'confirmed', issue_number = ?, issue_url = ?, problem_code = NULL, updated_at = ?
      WHERE id = ? AND state IN ('in_flight', 'uncertain')`,
  );
  const failDraftEffect = db.prepare(
    `UPDATE job_draft_publish_effects
      SET state = 'failed', problem_code = ?, updated_at = ?
      WHERE id = ? AND state IN ('in_flight', 'uncertain')`,
  );
  const uncertainDraftEffect = db.prepare(
    `UPDATE job_draft_publish_effects
      SET state = 'uncertain', problem_code = ?, updated_at = ?
      WHERE id = ? AND state = 'in_flight'`,
  );
  const recoverDraftEffects = db.prepare(
    `UPDATE job_draft_publish_effects
      SET state = 'uncertain', problem_code = 'PROVIDER_ERROR', updated_at = ?
      WHERE state = 'in_flight'`,
  );

  const findLaunchByTarget = db.prepare<[string, string, string], GitHubLaunchEffectRow>(
    'SELECT id, state, issue_number, issue_url, problem_code, updated_at FROM job_github_launch_effects WHERE connection_id = ? AND job_id = ? AND run_key = ?',
  );
  const insertLaunchEffect = db.prepare(
    `INSERT INTO job_github_launch_effects (
        id, user_id, connection_id, job_id, run_key, state, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, 'in_flight', ?, ?)`,
  );
  const confirmLaunchEffect = db.prepare(
    `UPDATE job_github_launch_effects
      SET state = 'confirmed', issue_number = ?, issue_url = ?, problem_code = NULL, updated_at = ?
      WHERE id = ? AND state IN ('in_flight', 'uncertain')`,
  );
  const failLaunchEffect = db.prepare(
    `UPDATE job_github_launch_effects
      SET state = 'failed', problem_code = ?, updated_at = ?
      WHERE id = ? AND state IN ('in_flight', 'uncertain')`,
  );
  const uncertainLaunchEffect = db.prepare(
    `UPDATE job_github_launch_effects
      SET state = 'uncertain', problem_code = ?, updated_at = ?
      WHERE id = ? AND state = 'in_flight'`,
  );
  const recoverLaunchEffects = db.prepare(
    `UPDATE job_github_launch_effects
      SET state = 'uncertain', problem_code = 'PROVIDER_ERROR', updated_at = ?
      WHERE state = 'in_flight'`,
  );

  const beginDraftPublish = db.transaction((input: BeginDraftPublishInput): StartedDraftPublish => {
    const byRequest = findDraftByRequest.get(input.userId, input.requestId);
    if (byRequest) {
      if (byRequest.request_hash !== input.fingerprint) {
        throw new ApiFailure('REQUEST_ID_REUSED');
      }
      if (input.retryFailedRequest && byRequest.state === 'failed') {
        const nextId = randomUUID();
        resetFailedDraftEffect.run(nextId, input.requestId, input.fingerprint, now(), byRequest.id);
        return { state: 'perform', id: nextId };
      }
      return { ...mapEffectRow(byRequest), matchedBy: 'request' };
    }

    const byTarget = findDraftByTarget.get(input.connectionId, input.jobId, input.runKey, input.draftId);
    if (byTarget) {
      if (byTarget.user_id !== input.userId) {
        throw new ApiFailure('JOB_DRAFT_ALREADY_RESOLVED');
      }
      if (byTarget.state !== 'failed') {
        return { ...mapEffectRow(byTarget), matchedBy: 'target' };
      }
      const nextId = randomUUID();
      resetFailedDraftEffect.run(nextId, input.requestId, input.fingerprint, now(), byTarget.id);
      return { state: 'perform', id: nextId };
    }

    const id = randomUUID();
    const at = now();
    insertDraftEffect.run(
      id,
      input.userId,
      input.connectionId,
      input.jobId,
      input.runKey,
      input.draftId,
      input.requestId,
      input.fingerprint,
      at,
      at,
    );
    return { state: 'perform', id };
  }).immediate;

  const beginGitHubLaunch = db.transaction((input: BeginGitHubLaunchInput): StartedGitHubLaunch => {
    const existing = findLaunchByTarget.get(input.connectionId, input.jobId, input.runKey);
    if (existing) {
      return mapEffectRow(existing);
    }
    const id = randomUUID();
    const at = now();
    insertLaunchEffect.run(id, input.userId, input.connectionId, input.jobId, input.runKey, at, at);
    return { state: 'perform', id };
  }).immediate;

  const recoverInterrupted = db.transaction((): RecoverInterruptedJobsResult => {
    const at = now();
    const draftPublishUncertain = recoverDraftEffects.run(at).changes;
    const githubLaunchUncertain = recoverLaunchEffects.run(at).changes;
    return { draftPublishUncertain, githubLaunchUncertain };
  }).immediate;

  return {
    savePendingCompletion(input) {
      const at = now();
      upsertPendingCompletionStmt.run(
        input.connectionId,
        input.userId,
        input.jobId,
        input.runKey,
        JSON.stringify(input.runDoc),
        at,
        at,
      );
    },
    listPendingCompletions(userId) {
      return selectPendingCompletionsForUser.all(userId).map((row) => ({
        connectionId: row.connection_id,
        userId: row.user_id,
        jobId: row.job_id,
        runKey: row.run_key,
        runDoc: JSON.parse(row.run_doc_json) as JobRunYamlDocument,
        attempts: row.attempts,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
    },
    hasPendingCompletionForJob(connectionId, jobId) {
      return selectPendingCompletionForJob.get(connectionId, jobId) !== undefined;
    },
    recordPendingCompletionAttempt(connectionId, jobId, runKey) {
      incrementPendingCompletionAttemptStmt.run(now(), connectionId, jobId, runKey);
    },
    deletePendingCompletion(connectionId, jobId, runKey) {
      deletePendingCompletionStmt.run(connectionId, jobId, runKey);
    },
    beginDraftPublish,
    confirmDraftPublish(id, issueNumber, issueUrl) {
      const confirmedAt = now();
      confirmDraftEffect.run(issueNumber, issueUrl, confirmedAt, id);
      return confirmedAt;
    },
    failDraftPublish(id, code) {
      failDraftEffect.run(code, now(), id);
    },
    uncertainDraftPublish(id, code) {
      uncertainDraftEffect.run(code, now(), id);
    },
    beginGitHubLaunch,
    confirmGitHubLaunch(id, issueNumber, issueUrl) {
      const confirmedAt = now();
      confirmLaunchEffect.run(issueNumber, issueUrl, confirmedAt, id);
      return confirmedAt;
    },
    failGitHubLaunch(id, code) {
      failLaunchEffect.run(code, now(), id);
    },
    uncertainGitHubLaunch(id, code) {
      uncertainLaunchEffect.run(code, now(), id);
    },
    recoverInterrupted,
  };
}
