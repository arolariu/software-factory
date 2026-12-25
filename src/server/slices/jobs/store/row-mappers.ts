import type {
  ExecutionOutcome,
  JobRuntime,
  JobStatus,
  OutputPolicy,
  ReasoningEffort,
} from '../../../../shared/slices/jobs/constants.js';
import type {
  JobContractDocument,
  JobRunDraft,
  JobRunExternalRef,
  JobRunInputSnapshot,
  JobRunYamlDocument,
  JobVersionYamlDocument,
  JobYamlDocument,
} from '../../../../shared/slices/jobs/yaml-schema.js';
import type { HydratedJobVersion, JobBranchSyncRecord, JobTrigger } from '../types.js';

/** Job files hold ISO text, and the database holds milliseconds. */
export function toIso(at: number): string;
export function toIso(at: number | null): string | null;
export function toIso(at: number | null): string | null {
  return at === null ? null : new Date(at).toISOString();
}

export const toMs = (iso: string | null | undefined): number | null => iso == null ? null : Date.parse(iso);

export type BranchSyncRow = {
  connection_id: string;
  user_id: string;
  synced_head_sha: string | null;
  last_synced_at: number | null;
  sync_error_code: string | null;
};

type ContractRow = {
  cron: string;
  timezone: string;
  target_branch: string;
  model: string;
  reasoning_effort: ReasoningEffort;
  runtime: JobRuntime;
  output_policy: OutputPolicy;
};

export type JobRecordRow = ContractRow & {
  connection_id: string;
  user_id: string;
  job_id: string;
  blob_sha: string;
  name: string;
  description: string;
  status: JobStatus;
  current_version: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  last_schedule_error_code: string | null;
  last_schedule_error_at: number | null;
};

export type JobVersionRow = ContractRow & {
  connection_id: string;
  job_id: string;
  version: number;
  blob_sha: string;
  saved_at: number;
  note: string;
  instructions: string;
};

export type JobRunRow = {
  connection_id: string;
  job_id: string;
  run_key: string;
  blob_sha: string;
  run_number: number;
  trigger: JobTrigger;
  scheduled_slot: number | null;
  version: number;
  claimed_by_instance_id: string;
  lease_expires_at: number;
  started_at: number;
  finished_at: number | null;
  duration_sec: number;
  runtime: JobRuntime;
  model: string;
  reasoning_effort: ReasoningEffort;
  output_policy: OutputPolicy;
  credits: number | null;
  outcome: ExecutionOutcome;
  summary: string;
  error_detail: string | null;
  ref_issue_number: number | null;
  ref_issue_url: string | null;
  ref_task_id: string | null;
  ref_task_url: string | null;
  ref_pull_number: number | null;
  ref_pull_url: string | null;
  input_target_branch: string | null;
  input_instructions_digest: string | null;
  input_context_summary: string | null;
  input_context_digest: string | null;
  report_markdown: string | null;
  report_truncated: 0 | 1 | null;
};

export const toBranchSync = (row: BranchSyncRow): JobBranchSyncRecord => ({
  connectionId: row.connection_id,
  userId: row.user_id,
  syncedHeadSha: row.synced_head_sha,
  lastSyncedAt: row.last_synced_at,
  syncErrorCode: row.sync_error_code,
});

// The order of these fields is also their order in the job files.
export const toContract = (row: ContractRow): JobContractDocument => ({
  cron: row.cron,
  timezone: row.timezone,
  targetBranch: row.target_branch,
  model: row.model,
  reasoningEffort: row.reasoning_effort,
  runtime: row.runtime,
  // The file format allows no skills and no MCP servers.
  skills: [],
  mcpServers: [],
  outputPolicy: row.output_policy,
});

export const toJobVersion = (row: JobVersionRow): HydratedJobVersion => ({
  connectionId: row.connection_id,
  jobId: row.job_id,
  version: row.version,
  blobSha: row.blob_sha,
  savedAt: toIso(row.saved_at),
  note: row.note,
  contractSnapshot: toContract(row),
  instructions: row.instructions,
});

export const toJobYamlDocument = (row: JobRecordRow): JobYamlDocument => ({
  schemaVersion: 1,
  kind: 'software-factory-job',
  id: row.job_id,
  name: row.name,
  description: row.description,
  status: row.status,
  currentVersion: row.current_version,
  createdAt: toIso(row.created_at),
  updatedAt: toIso(row.updated_at),
  deletedAt: toIso(row.deleted_at),
  contract: toContract(row),
});

export const toJobVersionYamlDocument = (row: JobVersionRow): JobVersionYamlDocument => ({
  schemaVersion: 1,
  kind: 'software-factory-job-version',
  jobId: row.job_id,
  version: row.version,
  savedAt: toIso(row.saved_at),
  note: row.note,
  contractSnapshot: toContract(row),
  instructions: row.instructions,
});

function toExternalRef(row: JobRunRow): JobRunExternalRef | null {
  const ref = {
    issueNumber: row.ref_issue_number,
    issueUrl: row.ref_issue_url,
    taskId: row.ref_task_id,
    taskUrl: row.ref_task_url,
    pullNumber: row.ref_pull_number,
    pullUrl: row.ref_pull_url,
  };
  return Object.values(ref).some((value) => value !== null) ? ref : null;
}

/** The table keeps all four values or none. */
const toInputSnapshot = (row: JobRunRow): JobRunInputSnapshot | null => row.input_target_branch === null ? null : {
  targetBranch: row.input_target_branch,
  instructionsDigest: row.input_instructions_digest!,
  contextSummary: row.input_context_summary!,
  contextDigest: row.input_context_digest!,
};

export const toRunFields = (row: JobRunRow, drafts: JobRunDraft[]): Omit<JobRunYamlDocument, 'schemaVersion' | 'kind'> => ({
  jobId: row.job_id,
  runKey: row.run_key,
  runNumber: row.run_number,
  trigger: row.trigger,
  scheduledSlot: toIso(row.scheduled_slot),
  version: row.version,
  claimedByInstanceId: row.claimed_by_instance_id,
  leaseExpiresAt: toIso(row.lease_expires_at),
  startedAt: toIso(row.started_at),
  finishedAt: toIso(row.finished_at),
  durationSec: row.duration_sec,
  runtime: row.runtime,
  model: row.model,
  reasoningEffort: row.reasoning_effort,
  outputPolicy: row.output_policy,
  credits: row.credits,
  outcome: row.outcome,
  summary: row.summary,
  errorDetail: row.error_detail,
  externalRef: toExternalRef(row),
  inputSnapshot: toInputSnapshot(row),
  output: row.report_markdown === null ? null : { reportMarkdown: row.report_markdown, truncated: row.report_truncated === 1 },
  drafts,
});
