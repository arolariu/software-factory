import type SQLite from 'better-sqlite3';
import { OPEN_DRAFT_STATUSES_SQL } from './constants.js';
import { toIso } from './store/row-mappers.js';
import type { EndedJobRun, JobDesktopReads, WaitingJob } from './types.js';

/** Builds the reads behind the desktop app's tray, badge and notifications. */
export function createJobDesktopReads(db: SQLite.Database, now: () => number): JobDesktopReads {
  // `JobStore.instanceId` writes an ID if this computer has none yet.
  const claimedHere = 'r.claimed_by_instance_id = (SELECT instance_id FROM job_instance_meta WHERE id = 1)';

  // Goes by the drafts and not by the outcome, like the portal's list.
  const waiting = db.prepare<[string], Omit<WaitingJob, 'since'> & { since: number }>(
    `SELECT j.connection_id AS connectionId, j.job_id AS jobId, j.name, count(*) AS drafts,
        max(r.run_number) AS runNumber, min(coalesce(r.finished_at, r.started_at)) AS since
      FROM job_records j JOIN job_runs r ON r.connection_id = j.connection_id AND r.job_id = j.job_id
        JOIN job_run_drafts d ON d.connection_id = r.connection_id AND d.job_id = r.job_id AND d.run_key = r.run_key
      WHERE j.user_id = ? AND j.status <> 'deleted' AND d.status IN ${OPEN_DRAFT_STATUSES_SQL}
      GROUP BY j.connection_id, j.job_id`,
  );
  // A run turns `succeeded` once the owner has settled its drafts, but it ended when it asked for that. `CROSS JOIN` makes
  // SQLite go through the jobs and find their runs by key. Otherwise it reads every run there is.
  const ended = db.prepare<[string, number], Omit<EndedJobRun, 'endedAt'> & { endedAt: number }>(
    `SELECT j.connection_id AS connectionId, j.job_id AS jobId, j.name, r.run_key AS runKey,
        CASE r.outcome WHEN 'failed' THEN 'failed' ELSE 'finished' END AS outcome, r.finished_at AS endedAt
      FROM job_records j CROSS JOIN job_runs r ON r.connection_id = j.connection_id AND r.job_id = j.job_id
      WHERE j.user_id = ? AND j.status <> 'deleted' AND r.finished_at >= ?
        AND (r.outcome = 'failed' OR (r.outcome = 'succeeded' AND NOT EXISTS (SELECT 1 FROM job_run_drafts d
          WHERE d.connection_id = r.connection_id AND d.job_id = r.job_id AND d.run_key = r.run_key)))
      ORDER BY r.finished_at, r.run_number`,
  );
  // `running` can outlast the work. If the app quits during a run and can't reach the branch afterwards, only the claim
  // ends. A finished run has its result in `job_pending_completions` until the branch takes it.
  const local = db.prepare<[number], number>(
    `SELECT count(*) FROM job_runs r
      WHERE r.outcome = 'running' AND r.runtime = 'factory_managed' AND r.lease_expires_at > ? AND ${claimedHere}
        AND NOT EXISTS (SELECT 1 FROM job_pending_completions p
          WHERE p.connection_id = r.connection_id AND p.job_id = r.job_id AND p.run_key = r.run_key)`,
  ).pluck();

  return {
    waiting: ({ id }) => waiting.all(id).map((job) => ({ ...job, since: toIso(job.since) })),
    endedSince: ({ id }, iso) => ended.all(id, Date.parse(iso)).map((run) => ({ ...run, endedAt: toIso(run.endedAt) })),
    localSessions: () => local.get(now())!,
  };
}
