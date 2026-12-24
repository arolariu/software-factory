import type SQLite from 'better-sqlite3';
import type { EndedJobRun, JobDesktopReads, WaitingJob } from './types.js';

// The table's format. ISO times sort in order only if all of them have milliseconds.
const stored = (time: string | number) => new Date(time).toISOString();

/** Builds the reads behind the desktop app's tray, badge and notifications. */
export function createJobDesktopReads(db: SQLite.Database, now: () => number): JobDesktopReads {
  // `JobStore.instanceId` writes an ID if this computer has none yet.
  const claimedHere = 'r.claimed_by_instance_id = (SELECT instance_id FROM job_instance_meta WHERE id = 1)';

  // A run is `needs_decision` exactly while it has drafts to settle. Going by the drafts alone would parse every one
  // ever made, each time.
  const waiting = db.prepare<[string], WaitingJob>(
    `SELECT j.connection_id AS connectionId, j.job_id AS jobId, j.name, count(*) AS drafts,
        max(r.run_number) AS runNumber, min(coalesce(r.finished_at, r.started_at)) AS since
      FROM job_records j JOIN job_runs r ON r.connection_id = j.connection_id AND r.job_id = j.job_id
        JOIN json_each(r.drafts_json) d
      WHERE j.user_id = ? AND j.status <> 'deleted' AND r.outcome = 'needs_decision'
        AND json_extract(d.value, '$.status') IN ('pending', 'publishing')
      GROUP BY j.connection_id, j.job_id`,
  );
  // A run turns `succeeded` once the owner has settled its drafts, but it ended when it asked for that. `CROSS JOIN` makes
  // SQLite go through the jobs and find their runs by key. Otherwise it reads every run there is.
  const ended = db.prepare<[string, string], EndedJobRun>(
    `SELECT j.connection_id AS connectionId, j.job_id AS jobId, j.name, r.run_key AS runKey,
        CASE r.outcome WHEN 'failed' THEN 'failed' ELSE 'finished' END AS outcome, r.finished_at AS endedAt
      FROM job_records j CROSS JOIN job_runs r ON r.connection_id = j.connection_id AND r.job_id = j.job_id
      WHERE j.user_id = ? AND j.status <> 'deleted' AND r.finished_at >= ? AND ${claimedHere}
        AND (r.outcome = 'failed' OR (r.outcome = 'succeeded' AND r.drafts_json = '[]'))
      ORDER BY r.finished_at, r.run_number`,
  );
  // `running` can outlast the work. If the app quits during a run and can't reach the branch afterwards, only the claim
  // ends. A finished run has its result in `job_pending_completions` until the branch takes it.
  const local = db.prepare<[string], number>(
    `SELECT count(*) FROM job_runs r
      WHERE r.outcome = 'running' AND r.runtime = 'factory_managed' AND r.lease_expires_at > ? AND ${claimedHere}
        AND NOT EXISTS (SELECT 1 FROM job_pending_completions p
          WHERE p.connection_id = r.connection_id AND p.job_id = r.job_id AND p.run_key = r.run_key)`,
  ).pluck();

  return {
    waiting: ({ id }) => waiting.all(id),
    endedSince: ({ id }, iso) => ended.all(id, stored(iso)),
    localSessions: () => local.get(stored(now()))!,
  };
}
