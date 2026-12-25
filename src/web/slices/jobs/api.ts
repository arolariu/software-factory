import { context, type Context } from '@opentelemetry/api';
import type {
  ArtifactBranchDriftResponse,
  ArtifactBranchStatus,
} from '../../../shared/slices/artifacts/schemas.js';
import { RUN_KEY_PATTERN } from '../../../shared/slices/jobs/constants.js';
import type {
  CreateJobRequest,
  DeleteJobRequest,
  DeleteJobResponse,
  JobDto,
  JobExecutionDto,
  JobsListResponse,
  JobsSyncRequest,
  JobsSyncResponse,
  SaveJobVersionRequest,
  SetJobStatusRequest,
  UpdateJobContractRequest,
} from '../../../shared/slices/jobs/schemas.js';
import { trackAction } from '../../shell/telemetry/actions.js';
import { tracedFetch } from '../../shell/telemetry/fetch.js';
import { JOBS_ERROR_MESSAGES } from './constants.js';

/** Structured RFC 9457 error raised by `jobs` HTTP client helpers. */
export class JobsApiError extends Error {
  readonly code: string;
  readonly title: string;
  readonly status: number;
  readonly effectUncertain: boolean;

  constructor(code: string, title: string, status: number, effectUncertain = false) {
    super(title || code || `Request failed (${status})`);
    this.name = 'JobsApiError';
    this.code = code;
    this.title = title;
    this.status = status;
    this.effectUncertain = effectUncertain;
  }

  /** Parses an HTTP error `Response` into a {@link JobsApiError}. */
  static async from(response: Response): Promise<JobsApiError> {
    const body = (await response.json().catch(() => undefined)) as
      | { code?: unknown; title?: unknown }
      | undefined;
    const code = typeof body?.code === 'string' ? body.code : '';
    const title = typeof body?.title === 'string' ? body.title : '';
    return new JobsApiError(code, title, response.status, response.headers.get('X-Effect-State') === 'uncertain');
  }
}

function newRequestId(): string {
  return crypto.randomUUID();
}

async function fetchCsrfToken(signal?: AbortSignal, traceContext?: Context): Promise<string> {
  const parentCtx = traceContext ?? context.active();
  const response = await tracedFetch('/api/auth/csrf', signal ? { signal } : undefined, parentCtx);
  if (!response.ok) throw await JobsApiError.from(response);
  const body = (await response.json()) as { csrfToken: string };
  return body.csrfToken;
}

async function readJson<T>(url: string, signal?: AbortSignal, traceContext?: Context): Promise<T> {
  const parentCtx = traceContext ?? context.active();
  const response = await tracedFetch(url, signal ? { signal } : undefined, parentCtx);
  if (!response.ok) throw await JobsApiError.from(response);
  return (await response.json()) as T;
}

async function mutateJson<T>(
  url: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  body?: object,
  signal?: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: () => void,
  checkedHead?: string,
): Promise<T> {
  const parentCtx = traceContext ?? context.active();
  const csrfToken = await fetchCsrfToken(signal, parentCtx);
  beforeDispatch?.();
  const headers: Record<string, string> = { 'X-CSRF-Token': csrfToken };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (checkedHead !== undefined) headers['If-Match'] = `"${checkedHead}"`;
  const response = await tracedFetch(
    url,
    {
      method,
      headers,
      ...(signal ? { signal } : {}),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    },
    parentCtx,
  );
  if (!response.ok) throw await JobsApiError.from(response);
  return (await response.json()) as T;
}

const connPath = (connectionId: string) => `/api/connections/${encodeURIComponent(connectionId)}`;
const jobPath = (connectionId: string, jobId: string) => `${connPath(connectionId)}/jobs/${encodeURIComponent(jobId)}`;

/** Fetches the current scheduled jobs snapshot (`GET /api/jobs`). */
export function listJobs(signal?: AbortSignal, traceContext?: Context): Promise<JobsListResponse> {
  return readJson<JobsListResponse>('/api/jobs', signal, traceContext);
}

/** Triggers artifact-branch job synchronization (`POST /api/jobs/sync`). */
export function syncJobs(
  connectionId?: string,
  signal?: AbortSignal,
  traceContext?: Context,
  pendingCreates?: JobsSyncRequest['pendingCreates'],
): Promise<JobsSyncResponse> {
  return mutateJson<JobsSyncResponse>(
    '/api/jobs/sync',
    'POST',
    { ...(connectionId && { connectionId }), ...(pendingCreates?.length && { pendingCreates }) },
    signal,
    traceContext,
  );
}

/** Creation details before the owner submits the request. */
export type CreateJobInput = Omit<CreateJobRequest, 'requestId'>;

/** Creates a new scheduled job on `connectionId` (`POST /api/connections/:id/jobs`). */
export function createJob(
  connectionId: string,
  input: CreateJobInput & { requestId?: string },
  signal?: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: () => void,
  checkedHead?: string,
): Promise<JobDto> {
  return mutateJson<JobDto>(
    `${connPath(connectionId)}/jobs`,
    'POST',
    { ...input, requestId: input.requestId ?? newRequestId() },
    signal,
    traceContext,
    beforeDispatch,
    checkedHead,
  );
}

/** Input payload for {@link updateJobContract} (`requestId` generated automatically). */
type UpdateJobContractInput = Omit<UpdateJobContractRequest, 'requestId'>;

/** Updates a job's execution contract (`PATCH /api/connections/:id/jobs/:jobId/contract`). */
export function updateJobContract(
  connectionId: string,
  jobId: string,
  input: UpdateJobContractInput,
  signal?: AbortSignal,
  traceContext?: Context,
): Promise<JobDto> {
  return mutateJson<JobDto>(
    `${jobPath(connectionId, jobId)}/contract`,
    'PATCH',
    { ...input, requestId: newRequestId() },
    signal,
    traceContext,
  );
}

/** Input payload for {@link saveJobVersion} (`requestId` generated automatically). */
type SaveJobVersionInput = Omit<SaveJobVersionRequest, 'requestId'>;

/** Saves a new immutable instruction version (`POST /api/connections/:id/jobs/:jobId/versions`). */
export function saveJobVersion(
  connectionId: string,
  jobId: string,
  input: SaveJobVersionInput,
  signal?: AbortSignal,
  traceContext?: Context,
): Promise<JobDto> {
  return mutateJson<JobDto>(
    `${jobPath(connectionId, jobId)}/versions`,
    'POST',
    { ...input, requestId: newRequestId() },
    signal,
    traceContext,
  );
}

/** Input payload for {@link setJobStatus} (`requestId` generated automatically). */
type SetJobStatusInput = Omit<SetJobStatusRequest, 'requestId'>;

/** Pauses or resumes a scheduled job (`POST /api/connections/:id/jobs/:jobId/status`). */
export function setJobStatus(
  connectionId: string,
  jobId: string,
  input: SetJobStatusInput,
  signal?: AbortSignal,
  traceContext?: Context,
): Promise<JobDto> {
  return mutateJson<JobDto>(
    `${jobPath(connectionId, jobId)}/status`,
    'POST',
    { ...input, requestId: newRequestId() },
    signal,
    traceContext,
  );
}

/** Input payload for {@link deleteJob} (`requestId` generated automatically). */
type DeleteJobInput = Omit<DeleteJobRequest, 'requestId'>;

/** Tombstones a scheduled job (`DELETE /api/connections/:id/jobs/:jobId`). */
export function deleteJob(
  connectionId: string,
  jobId: string,
  input: DeleteJobInput,
  signal?: AbortSignal,
  traceContext?: Context,
): Promise<DeleteJobResponse> {
  return mutateJson<DeleteJobResponse>(
    jobPath(connectionId, jobId),
    'DELETE',
    { ...input, requestId: newRequestId() },
    signal,
    traceContext,
  );
}

const runKey = new RegExp(RUN_KEY_PATTERN);

/** Reuse the original request ID when the owner confirms an uncertain manual trigger. */
export async function triggerJobRun(
  connectionId: string,
  jobId: string,
  signal?: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: () => void,
  requestId = newRequestId(),
): Promise<JobExecutionDto> {
  const execution = await mutateJson<JobExecutionDto>(
    `${jobPath(connectionId, jobId)}/run`,
    'POST',
    { requestId },
    signal,
    traceContext,
    beforeDispatch,
  );
  if (execution?.trigger !== 'manual' || !runKey.test(execution.runKey) || !execution.runKey.startsWith('manual-')) {
    throw new TypeError('The manual job execution was not confirmed.');
  }
  return execution;
}

/** Publishes a staged draft from `runKey` to GitHub (`POST .../drafts/:draftId/publish`). */
export function publishJobDraft(
  connectionId: string,
  jobId: string,
  runKey: string,
  draftId: string,
  signal?: AbortSignal,
  traceContext?: Context,
): Promise<JobDto> {
  return mutateJson<JobDto>(
    `${jobPath(connectionId, jobId)}/runs/${encodeURIComponent(runKey)}/drafts/${encodeURIComponent(draftId)}/publish`,
    'POST',
    { requestId: newRequestId() },
    signal,
    traceContext,
  );
}

/** Discards a staged draft from `runKey` (`POST .../drafts/:draftId/discard`). */
export function discardJobDraft(
  connectionId: string,
  jobId: string,
  runKey: string,
  draftId: string,
  signal?: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: () => void,
): Promise<JobDto> {
  return mutateJson<JobDto>(
    `${jobPath(connectionId, jobId)}/runs/${encodeURIComponent(runKey)}/drafts/${encodeURIComponent(draftId)}/discard`,
    'POST',
    { requestId: newRequestId() },
    signal,
    traceContext,
    beforeDispatch,
  );
}

/** Pagination and cancellation options for {@link getBranchDrift}. */
interface GetBranchDriftOptions {
  offset?: number;
  limit?: number;
  signal?: AbortSignal;
  traceContext?: Context;
}

/** Reads paginated artifact-branch `jobs/` drift diffs (`GET /api/connections/:id/artifacts/branch/drift`). */
export function getBranchDrift(
  connectionId: string,
  options?: GetBranchDriftOptions,
): Promise<ArtifactBranchDriftResponse> {
  const params = new URLSearchParams();
  if (options?.offset !== undefined) params.set('offset', String(options.offset));
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  const query = params.toString();
  return readJson<ArtifactBranchDriftResponse>(
    `${connPath(connectionId)}/artifacts/branch/drift${query ? `?${query}` : ''}`,
    options?.signal,
    options?.traceContext,
  );
}

/** Initializes the connection's orphan artifact branch (`POST .../artifacts/branch/initialize`). */
export function initializeBranch(
  connectionId: string,
  signal?: AbortSignal,
  traceContext?: Context,
): Promise<ArtifactBranchStatus> {
  return mutateJson<ArtifactBranchStatus>(
    `${connPath(connectionId)}/artifacts/branch/initialize`,
    'POST',
    undefined,
    signal,
    traceContext,
  );
}

/** Re-inspects the connection's artifact branch (`POST .../artifacts/branch/recheck`). */
export function recheckBranch(
  connectionId: string,
  signal?: AbortSignal,
  traceContext?: Context,
): Promise<ArtifactBranchStatus> {
  return mutateJson<ArtifactBranchStatus>(
    `${connPath(connectionId)}/artifacts/branch/recheck`,
    'POST',
    undefined,
    signal,
    traceContext,
  );
}

/** Acknowledges validated external commits on the artifact branch (`POST .../artifacts/branch/acknowledge-drift`). */
export function acknowledgeBranchDrift(
  connectionId: string,
  reviewedHead: string,
  signal?: AbortSignal,
  traceContext?: Context,
): Promise<ArtifactBranchStatus> {
  return mutateJson<ArtifactBranchStatus>(
    `${connPath(connectionId)}/artifacts/branch/acknowledge-drift`,
    'POST',
    undefined,
    signal,
    traceContext,
    undefined,
    reviewedHead,
  );
}

/** Maps a {@link JobsApiError} or unknown failure to a user-facing banner message. */
export function formatJobsError(error: unknown, fallback: string): string {
  if (error instanceof JobsApiError) {
    return JOBS_ERROR_MESSAGES[error.code] ?? (error.title || error.code || fallback);
  }
  return fallback;
}

/** Runs `ui.action.job.sync` and returns the synced jobs snapshot. */
export function runSyncJobsAction(signal: AbortSignal, pendingCreates: JobsSyncRequest['pendingCreates']): Promise<JobsSyncResponse> {
  return trackAction('ui.action.job.sync', { 'ui.component': 'JobsPage' }, (ctx) => syncJobs(undefined, signal, ctx, pendingCreates));
}

/** Runs `ui.action.job.edit` to persist an updated execution contract. */
export function runUpdateContractAction(
  job: JobDto,
  submitted: JobDto['contract'],
): Promise<JobDto> {
  return trackAction(
    'ui.action.job.edit',
    { 'ui.component': 'JobsPage', 'connection.id': job.connectionId, 'job.id': job.id, 'job.runtime': submitted.runtime },
    (ctx) =>
      updateJobContract(
        job.connectionId,
        job.id,
        {
          expectedUpdatedAt: job.updatedAt,
          contract: {
            ...submitted,
            targetBranch: submitted.targetBranch.trim() || 'main',
          },
        },
        undefined,
        ctx,
      ),
  );
}

/** Runs `ui.action.job.edit_instructions` to save a new immutable instruction version. */
export function runSaveVersionAction(
  job: JobDto,
  latestVersion: number,
  note: string,
  instructions: string,
): Promise<JobDto> {
  return trackAction(
    'ui.action.job.edit_instructions',
    { 'ui.component': 'JobsPage', 'connection.id': job.connectionId, 'job.id': job.id },
    (ctx) => saveJobVersion(job.connectionId, job.id, { expectedVersion: latestVersion, note, instructions }, undefined, ctx),
  );
}

/** Runs `ui.action.job.toggle` to pause or resume a scheduled job. */
export function runToggleJobAction(job: JobDto, nextStatus: 'active' | 'paused'): Promise<JobDto> {
  return trackAction(
    'ui.action.job.toggle',
    { 'ui.component': 'JobsPage', 'connection.id': job.connectionId, 'job.id': job.id, 'operation.name': nextStatus },
    (ctx) => setJobStatus(job.connectionId, job.id, { expectedUpdatedAt: job.updatedAt, status: nextStatus }, undefined, ctx),
  );
}

/** Runs `ui.action.job.run_now` to trigger an immediate manual execution. */
export function runTriggerJobAction(job: JobDto, requestId: string, signal: AbortSignal, beforeDispatch: () => void): Promise<JobExecutionDto> {
  return trackAction(
    'ui.action.job.run_now',
    { 'ui.component': 'JobsPage', 'connection.id': job.connectionId, 'job.id': job.id, 'job.runtime': job.contract.runtime },
    (ctx) => triggerJobRun(job.connectionId, job.id, signal, ctx, beforeDispatch, requestId),
  );
}

/** Runs `ui.action.job.draft_publish` or `ui.action.job.draft_discard` against a specific execution's draft. */
export function runResolveDraftAction(
  job: JobDto,
  runKey: string,
  draftId: string,
  resolution: 'published' | 'discarded',
  beforeDispatch?: () => void,
): Promise<JobDto> {
  const name = resolution === 'published' ? 'ui.action.job.draft_publish' : 'ui.action.job.draft_discard';
  return trackAction(
    name,
    { 'ui.component': 'JobsPage', 'connection.id': job.connectionId, 'job.id': job.id, 'draft.id': draftId },
    (ctx) =>
      resolution === 'published'
        ? publishJobDraft(job.connectionId, job.id, runKey, draftId, undefined, ctx)
        : discardJobDraft(job.connectionId, job.id, runKey, draftId, undefined, ctx, beforeDispatch),
  );
}

/** Runs `ui.action.job.delete` to remove a scheduled job. */
export function runDeleteJobAction(job: JobDto): Promise<DeleteJobResponse> {
  return trackAction(
    'ui.action.job.delete',
    { 'ui.component': 'JobsPage', 'connection.id': job.connectionId, 'job.id': job.id },
    (ctx) => deleteJob(job.connectionId, job.id, { expectedUpdatedAt: job.updatedAt }, undefined, ctx),
  );
}

/** Runs `ui.action.job.create` to create a blank or template-cloned job. */
export function runCreateJobAction(
  connectionId: string,
  input: CreateJobRequest,
  signal: AbortSignal,
  beforeDispatch: () => void,
  operationName?: string,
  checkedHead?: string,
): Promise<JobDto> {
  return trackAction(
    'ui.action.job.create',
    {
      'ui.component': 'JobsPage',
      'connection.id': connectionId,
      'job.runtime': input.contract.runtime,
      ...(operationName ? { 'operation.name': operationName } : {}),
    },
    (ctx) => createJob(connectionId, input, signal, ctx, beforeDispatch, checkedHead),
  );
}

/** Runs `ui.action.artifact_branch.initialize` or `recheck` and refreshes/syncs jobs under the same span. */
export function runBranchMutationAction(
  connectionId: string,
  action: 'initialize' | 'recheck',
): Promise<{ branch: ArtifactBranchStatus; synced?: JobsSyncResponse; listed?: JobsListResponse }> {
  return trackAction(
    `ui.action.artifact_branch.${action}`,
    { 'ui.component': 'JobsPage', 'connection.id': connectionId },
    async (ctx) => {
      const branch = action === 'initialize'
        ? await initializeBranch(connectionId, undefined, ctx)
        : await recheckBranch(connectionId, undefined, ctx);
      if (branch.state === 'ready') {
        return { branch, synced: await syncJobs(connectionId, undefined, ctx) };
      }
      return { branch, listed: await listJobs(undefined, ctx) };
    },
  );
}

/** Runs `ui.action.artifact_branch.review_drift` to load drift diffs. */
export function runReviewDriftAction(connectionId: string): Promise<ArtifactBranchDriftResponse> {
  return trackAction(
    'ui.action.artifact_branch.review_drift',
    { 'ui.component': 'JobsPage', 'connection.id': connectionId },
    (ctx) => getBranchDrift(connectionId, { traceContext: ctx }),
  );
}

/** Append only contiguous pages of the same comparison. Loading evidence never accepts it. */
export async function loadDriftPages(connectionId: string, first: ArtifactBranchDriftResponse, all: boolean, signal: AbortSignal) {
  let current = first;
  const paths = new Set(first.files.map((file) => file.path));
  while (current.hasMore) {
    const offset = current.files.length;
    const page = await getBranchDrift(connectionId, { offset, signal });
    signal.throwIfAborted();
    if (page.baseSha !== first.baseSha || page.headSha !== first.headSha || page.reviewUrl !== first.reviewUrl ||
      page.totalFiles !== first.totalFiles || page.headOnly !== first.headOnly ||
      page.offset !== offset || !page.files.length || offset + page.files.length > first.totalFiles ||
      new Set(page.files.map((file) => file.path)).size !== page.files.length ||
      page.files.some((file) => paths.has(file.path))) {
      throw new JobsApiError('DRIFT_CHANGED', 'The comparison changed. Close and reopen drift review.', 409);
    }
    for (const file of page.files) paths.add(file.path);
    current = { ...page, valid: current.valid && page.valid, files: [...current.files, ...page.files] };
    if (!all) break;
  }
  return current;
}

/** Runs `ui.action.artifact_branch.acknowledge_drift` and syncs jobs under the same span. */
export function runAcknowledgeDriftAction(connectionId: string, reviewedHead: string): Promise<JobsSyncResponse> {
  return trackAction(
    'ui.action.artifact_branch.acknowledge_drift',
    { 'ui.component': 'JobsPage', 'connection.id': connectionId },
    async (ctx) => {
      await acknowledgeBranchDrift(connectionId, reviewedHead, undefined, ctx);
      return syncJobs(connectionId, undefined, ctx);
    },
  );
}

