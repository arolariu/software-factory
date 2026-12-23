import type SQLite from 'better-sqlite3';
import type { JobStore } from '../types.js';
import {
  createExecutionsEffectsQueries,
  jobDraftPublishFingerprint,
} from './executions-effects-queries.js';
import { createJobsProjectionQueries } from './jobs-queries.js';

export { jobDraftPublishFingerprint };
export type {
  BeginDraftPublishInput,
  BeginGitHubLaunchInput,
  HydratedJobRecord,
  HydratedJobRun,
  HydratedJobVersion,
  JobBranchSyncRecord,
  JobConnectionProjectionSnapshot,
  JobPendingCompletion,
  JobScheduleProblem,
  JobStore,
  JobTrigger,
  PruneMissingPathsResult,
  RecoverInterruptedJobsResult,
  SavePendingCompletionInput,
  SetJobBranchSyncInput,
  StartedDraftPublish,
  StartedGitHubLaunch,
  StartedJobEffect,
} from '../types.js';

/**
 * Creates the composed SQLite `JobStore` uniting projection queries (`job_instance_meta`,
 * `job_branch_sync`, `job_records`, `job_versions`, `job_runs`) with pending-completion and
 * external-effect ledgers (`job_pending_completions`, `job_draft_publish_effects`, `job_github_launch_effects`).
 */
export function createJobStore(db: SQLite.Database, now: () => number = Date.now): JobStore {
  const projection = createJobsProjectionQueries(db, now);
  const effects = createExecutionsEffectsQueries(db, now);
  return {
    ...projection,
    ...effects,
  };
}
