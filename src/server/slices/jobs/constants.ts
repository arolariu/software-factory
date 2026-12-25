import type { ApiFailure } from '../../core/http/problems.js';
import type { AgentTaskState } from '../runs/types.js';

/** Route path for `GET /api/jobs`. */
export const JOBS_LIST_ROUTE_PATH = '/api/jobs';

/** Route path for `POST /api/jobs/sync`. */
export const JOBS_SYNC_ROUTE_PATH = '/api/jobs/sync';

/** Route path for `POST /api/connections/:id/jobs`. */
export const CONNECTION_JOBS_ROUTE_PATH = '/api/connections/:id/jobs';

/** Route path for `DELETE /api/connections/:id/jobs/:jobId`. */
export const JOB_DETAIL_ROUTE_PATH = '/api/connections/:id/jobs/:jobId';

/** Route path for `PATCH /api/connections/:id/jobs/:jobId/contract`. */
export const JOB_CONTRACT_ROUTE_PATH = '/api/connections/:id/jobs/:jobId/contract';

/** Route path for `POST /api/connections/:id/jobs/:jobId/versions`. */
export const JOB_VERSIONS_ROUTE_PATH = '/api/connections/:id/jobs/:jobId/versions';

/** Route path for `POST /api/connections/:id/jobs/:jobId/status`. */
export const JOB_STATUS_ROUTE_PATH = '/api/connections/:id/jobs/:jobId/status';

/** Route path for `POST /api/connections/:id/jobs/:jobId/run`. */
export const JOB_RUN_ROUTE_PATH = '/api/connections/:id/jobs/:jobId/run';

/** Route path for `POST /api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/publish`. */
export const JOB_DRAFT_PUBLISH_ROUTE_PATH =
  '/api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/publish';

/** Route path for `POST /api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/discard`. */
export const JOB_DRAFT_DISCARD_ROUTE_PATH =
  '/api/connections/:id/jobs/:jobId/runs/:runKey/drafts/:draftId/discard';

/** MIME type recorded for YAML artifacts committed onto the orphan artifact branch. */
export const YAML_MIME_TYPE = 'application/x-yaml';

/** SQL condition for a row of `job_runs` with drafts to settle. A text search, because parsing each run's drafts would cost more. */
export const OPEN_DRAFTS_SQL = `(drafts_json LIKE '%"status":"pending"%' OR drafts_json LIKE '%"status":"publishing"%')`;

/** Number of recent executions hydrated per job alongside any active/unresolved-draft runs. */
export const LATEST_RUNS_LIMIT = 20;

/** Maximum in-memory idempotency entries retained for CRUD and manual `runNow` mutations. */
export const MAX_IDEMPOTENCY_ENTRIES = 512;

/** Maximum in-memory idempotency entries retained for `discardDraft` mutations. */
export const MAX_DISCARD_IDEMPOTENCY_ENTRIES = 512;

/** Maximum requestId suffix retries when replaying confirmed draft publications onto the artifact branch. */
export const MAX_REPLAY_CONFLICT_RETRIES = 4;

/** Lease duration in milliseconds (`10m`) for cross-instance `publishing` draft claims. */
export const DRAFT_PUBLISH_LEASE_MS = 10 * 60_000;

/** Clock-skew lookback window in milliseconds (`5m`) when searching GitHub issues by reconciliation marker. */
export const MARKER_DISCOVERY_WINDOW_MS = 300_000;

/** Definite GitHub issue-creation refusal codes during draft publication that release the publish claim. */
export const DEFINITE_DRAFT_CREATE_REFUSALS: ReadonlySet<ApiFailure['code']> = new Set<ApiFailure['code']>([
  'INVALID_REQUEST',
  'ACCESS_DENIED',
  'ACCESS_UNVERIFIED',
  'AUTH_REQUIRED',
  'NOT_FOUND',
  'CAPABILITY_UNAVAILABLE',
  'RATE_LIMITED',
]);

/** Default scheduler catch-up window in milliseconds (`10m`) for due cron slots. */
export const DEFAULT_CATCH_UP_WINDOW_MS = 10 * 60_000;

/** Default execution lease duration in milliseconds (`45m`) written on claimed job runs. */
export const DEFAULT_LEASE_DURATION_MS = 45 * 60_000;

/** Default maximum concurrent local `factory_managed` job executions (`2`). */
export const DEFAULT_MAX_CONCURRENT_LOCAL_RUNS = 2;

/** Default idle artifact-branch sync interval in milliseconds (`5m`) for connections without active jobs. */
export const DEFAULT_IDLE_SYNC_INTERVAL_MS = 5 * 60_000;

/** Maximum retained OpenTelemetry span contexts linking `github_managed` launch and poll spans. */
export const MAX_GITHUB_RUN_SPAN_CONTEXTS = 1_000;

/** Consecutive poll failures after lease expiry (`3`) before marking an unreconcilable GitHub run failed. */
export const MAX_EXPIRED_POLL_FAILURES = 3;

/** Error detail recorded when the Factory process restarts mid-execution of a local `factory_managed` job. */
export const RESTART_ERROR_DETAIL = 'Factory server restarted while job was running.';

/** Error detail recorded when a job run's execution lease expires without completion. */
export const LEASE_EXPIRED_ERROR_DETAIL = 'Execution lease expired before completion.';

/** Error detail recorded when an expired `github_managed` job run repeatedly fails status reconciliation. */
export const POLL_RECOVERY_ERROR_DETAIL = 'Unable to reconcile GitHub Copilot task outcome after lease expiry.';

/** Definite refusal codes when launching a `github_managed` job that immediately fail the claimed run. */
export const DEFINITE_GITHUB_LAUNCH_REFUSALS: ReadonlySet<ApiFailure['code']> = new Set<ApiFailure['code']>([
  'CAPABILITY_UNAVAILABLE',
  'ACCESS_DENIED',
  'NOT_FOUND',
  'INVALID_REQUEST',
  'AUTH_REQUIRED',
  'COPILOT_REAUTH_REQUIRED',
  'GRANT_REAUTH_REQUIRED',
]);

/** Definite refusal codes when polling an expired `github_managed` job run that fail immediately. */
export const DEFINITE_POLL_FAILURE_CODES: ReadonlySet<ApiFailure['code']> = new Set<ApiFailure['code']>([
  'NOT_FOUND',
  'ACCESS_DENIED',
  'AUTH_REQUIRED',
  'COPILOT_REAUTH_REQUIRED',
  'GRANT_REAUTH_REQUIRED',
  'CAPABILITY_UNAVAILABLE',
]);

/** Default overall timeout in milliseconds (`5m`) for a `factory_managed` job execution. */
export const DEFAULT_EXECUTION_TIMEOUT_MS = 5 * 60_000;

/** Default Copilot SDK startup timeout in milliseconds (`20s`) for a `factory_managed` job execution. */
export const DEFAULT_START_TIMEOUT_MS = 20_000;

/** Lookback window in milliseconds (`7d`) when collecting recent failed GitHub Actions workflow runs. */
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;

/** Maximum open pull requests included in a `factory_managed` repository snapshot (`20`). */
export const MAX_OPEN_PRS = 20;

/** Maximum open issues included in a `factory_managed` repository snapshot (`20`). */
export const MAX_OPEN_ISSUES = 20;

/** Maximum failed workflow runs included in a `factory_managed` repository snapshot (`15`). */
export const MAX_FAILED_WORKFLOWS = 15;

/** Maximum recent commits included in a `factory_managed` repository snapshot (`15`). */
export const MAX_RECENT_COMMITS = 15;

/** Maximum UTF-8 bytes (`16 KiB`) of repository documentation excerpts included in a job prompt. */
export const MAX_DOCS_BYTES = 16_384;

/** Maximum characters (`500`) retained in a `factory_managed` run summary. */
export const MAX_SUMMARY_CHARS = 500;

/** Maximum characters (`200`) retained in a staged draft title. */
export const MAX_DRAFT_TITLE_CHARS = 200;

/** Maximum characters (`400`) retained in a staged draft summary. */
export const MAX_DRAFT_SUMMARY_CHARS = 400;

/** Maximum verified repository labels (`5`) attached to a staged draft. */
export const MAX_DRAFT_LABELS = 5;

/** Safe serialized `runs/<runKey>.yaml` byte budget (`120,000`) enforced before YAML serialization. */
export const RUN_YAML_SAFE_BUDGET_BYTES = 120_000;

/** Minimum per-draft body byte floor (`512`) used when trimming drafts to fit the run YAML budget. */
export const MIN_DRAFT_BODY_BYTES = 512;

/** Nano-AIU units per single AI credit (`1e9`). */
export const NANO_UNITS_PER_CREDIT = 1e9;

/** Suffix appended to a run summary when secret-like patterns were redacted from model output. */
export const REDACTION_NOTE = ' (Sensitive token-like patterns were redacted.)';

/** Suffix appended to a run summary when output was trimmed to fit the run YAML size ceiling. */
export const TRUNCATION_NOTE = ' (Output truncated to fit run size limit.)';

/** Canonical GitHub.com REST API origin used for `github_managed` scheduled job operations. */
export const GITHUB_API_ORIGIN = 'https://api.github.com';

/** GitHub REST API version header used when querying `/agents/repos/:owner/:repo/tasks`. */
export const AGENT_TASKS_API_VERSION = '2026-03-10';

/** Terminal failure states for GitHub Copilot agent tasks. */
export const FAILED_GITHUB_TASK_STATES: ReadonlySet<AgentTaskState> = new Set<AgentTaskState>([
  'failed',
  'timed_out',
  'cancelled',
]);

/** Definite GitHub issue-creation refusal codes during `github_managed` launch. */
export const DEFINITE_GITHUB_ISSUE_CREATE_REFUSALS: ReadonlySet<ApiFailure['code']> = new Set<ApiFailure['code']>([
  'INVALID_REQUEST',
  'ACCESS_DENIED',
  'AUTH_REQUIRED',
  'NOT_FOUND',
  'CAPABILITY_UNAVAILABLE',
]);
