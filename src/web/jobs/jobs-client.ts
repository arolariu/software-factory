import { context, type Context } from '@opentelemetry/api';
import type { ArtifactBranchStatus } from '../../shared/artifacts.js';
import { tracedFetch } from '../telemetry/fetch.js';
import type {
  ArtifactBranchDriftResponse,
  CreateJobRequest,
  DeleteJobRequest,
  DeleteJobResponse,
  JobDto,
  JobExecutionDto,
  JobsListResponse,
  JobsSyncResponse,
  SaveJobVersionRequest,
  SetJobStatusRequest,
  UpdateJobContractRequest,
} from '../../shared/api/job-schemas.js';

export class JobsApiError extends Error {
  readonly code: string;
  readonly title: string;
  readonly status: number;

  constructor(code: string, title: string, status: number) {
    super(title || code || `Request failed (${status})`);
    this.name = 'JobsApiError';
    this.code = code;
    this.title = title;
    this.status = status;
  }

  static async from(response: Response): Promise<JobsApiError> {
    const body = await response.json().catch(() => undefined) as { code?: unknown; title?: unknown } | undefined;
    const code = typeof body?.code === 'string' ? body.code : '';
    const title = typeof body?.title === 'string' ? body.title : '';
    return new JobsApiError(code, title, response.status);
  }
}

function newRequestId(): string {
  return crypto.randomUUID();
}

async function fetchCsrfToken(signal?: AbortSignal, traceContext?: Context): Promise<string> {
  const parentCtx = traceContext ?? context.active();
  const response = await tracedFetch('/api/auth/csrf', signal ? { signal } : undefined, parentCtx);
  if (!response.ok) throw await JobsApiError.from(response);
  const body = await response.json() as { csrfToken: string };
  return body.csrfToken;
}

async function readJson<T>(url: string, signal?: AbortSignal, traceContext?: Context): Promise<T> {
  const parentCtx = traceContext ?? context.active();
  const response = await tracedFetch(url, signal ? { signal } : undefined, parentCtx);
  if (!response.ok) throw await JobsApiError.from(response);
  return await response.json() as T;
}

async function mutateJson<T>(
  url: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  body?: object,
  signal?: AbortSignal,
  traceContext?: Context,
): Promise<T> {
  const parentCtx = traceContext ?? context.active();
  const csrfToken = await fetchCsrfToken(signal, parentCtx);
  const headers: Record<string, string> = { 'X-CSRF-Token': csrfToken };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await tracedFetch(url, {
    method,
    headers,
    ...(signal ? { signal } : {}),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, parentCtx);
  if (!response.ok) throw await JobsApiError.from(response);
  return await response.json() as T;
}

const connPath = (connectionId: string) => `/api/connections/${encodeURIComponent(connectionId)}`;
const jobPath = (connectionId: string, jobId: string) => `${connPath(connectionId)}/jobs/${encodeURIComponent(jobId)}`;

export function listJobs(signal?: AbortSignal, traceContext?: Context): Promise<JobsListResponse> {
  return readJson<JobsListResponse>('/api/jobs', signal, traceContext);
}

export function syncJobs(
  connectionId?: string,
  signal?: AbortSignal,
  traceContext?: Context,
): Promise<JobsSyncResponse> {
  return mutateJson<JobsSyncResponse>(
    '/api/jobs/sync',
    'POST',
    connectionId ? { connectionId } : {},
    signal,
    traceContext,
  );
}

export type CreateJobInput = Omit<CreateJobRequest, 'requestId'>;
export function createJob(connectionId: string, input: CreateJobInput, signal?: AbortSignal): Promise<JobDto> {
  return mutateJson<JobDto>(`${connPath(connectionId)}/jobs`, 'POST', { ...input, requestId: newRequestId() }, signal);
}

export type UpdateJobContractInput = Omit<UpdateJobContractRequest, 'requestId'>;
export function updateJobContract(
  connectionId: string,
  jobId: string,
  input: UpdateJobContractInput,
  signal?: AbortSignal,
): Promise<JobDto> {
  return mutateJson<JobDto>(
    `${jobPath(connectionId, jobId)}/contract`,
    'PATCH',
    { ...input, requestId: newRequestId() },
    signal,
  );
}

export type SaveJobVersionInput = Omit<SaveJobVersionRequest, 'requestId'>;
export function saveJobVersion(
  connectionId: string,
  jobId: string,
  input: SaveJobVersionInput,
  signal?: AbortSignal,
): Promise<JobDto> {
  return mutateJson<JobDto>(
    `${jobPath(connectionId, jobId)}/versions`,
    'POST',
    { ...input, requestId: newRequestId() },
    signal,
  );
}

export type SetJobStatusInput = Omit<SetJobStatusRequest, 'requestId'>;
export function setJobStatus(
  connectionId: string,
  jobId: string,
  input: SetJobStatusInput,
  signal?: AbortSignal,
): Promise<JobDto> {
  return mutateJson<JobDto>(
    `${jobPath(connectionId, jobId)}/status`,
    'POST',
    { ...input, requestId: newRequestId() },
    signal,
  );
}

export type DeleteJobInput = Omit<DeleteJobRequest, 'requestId'>;
export function deleteJob(
  connectionId: string,
  jobId: string,
  input: DeleteJobInput,
  signal?: AbortSignal,
): Promise<DeleteJobResponse> {
  return mutateJson<DeleteJobResponse>(
    jobPath(connectionId, jobId),
    'DELETE',
    { ...input, requestId: newRequestId() },
    signal,
  );
}

export function triggerJobRun(
  connectionId: string,
  jobId: string,
  signal?: AbortSignal,
): Promise<JobExecutionDto> {
  return mutateJson<JobExecutionDto>(
    `${jobPath(connectionId, jobId)}/run`,
    'POST',
    { requestId: newRequestId() },
    signal,
  );
}

export function publishJobDraft(
  connectionId: string,
  jobId: string,
  runKey: string,
  draftId: string,
  signal?: AbortSignal,
): Promise<JobDto> {
  return mutateJson<JobDto>(
    `${jobPath(connectionId, jobId)}/runs/${encodeURIComponent(runKey)}/drafts/${encodeURIComponent(draftId)}/publish`,
    'POST',
    { requestId: newRequestId() },
    signal,
  );
}

export function discardJobDraft(
  connectionId: string,
  jobId: string,
  runKey: string,
  draftId: string,
  signal?: AbortSignal,
): Promise<JobDto> {
  return mutateJson<JobDto>(
    `${jobPath(connectionId, jobId)}/runs/${encodeURIComponent(runKey)}/drafts/${encodeURIComponent(draftId)}/discard`,
    'POST',
    { requestId: newRequestId() },
    signal,
  );
}

export interface GetBranchDriftOptions {
  offset?: number;
  limit?: number;
  signal?: AbortSignal;
}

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
  );
}

export function initializeBranch(
  connectionId: string,
  signal?: AbortSignal,
): Promise<ArtifactBranchStatus> {
  return mutateJson<ArtifactBranchStatus>(`${connPath(connectionId)}/artifacts/branch/initialize`, 'POST', undefined, signal);
}

export function recheckBranch(
  connectionId: string,
  signal?: AbortSignal,
): Promise<ArtifactBranchStatus> {
  return mutateJson<ArtifactBranchStatus>(`${connPath(connectionId)}/artifacts/branch/recheck`, 'POST', undefined, signal);
}

export function acknowledgeBranchDrift(
  connectionId: string,
  signal?: AbortSignal,
): Promise<ArtifactBranchStatus> {
  return mutateJson<ArtifactBranchStatus>(
    `${connPath(connectionId)}/artifacts/branch/acknowledge-drift`,
    'POST',
    undefined,
    signal,
  );
}

const errorMessages: Record<string, string> = {
  JOB_CHANGED: 'This job was updated elsewhere. Click Sync to load the latest version before retrying.',
  JOB_NAME_TAKEN: 'A job with this name already exists on this repository. Choose a distinct name.',
  JOB_RUN_ALREADY_ACTIVE: 'A run is already active for this job.',
  JOB_DRAFT_ALREADY_RESOLVED: 'This draft was already resolved. Sync to load the latest state.',
  JOB_INVALID_YAML: 'A job YAML file on the artifact branch is invalid.',
  ARTIFACT_BRANCH_DRIFTED: 'The repository artifact branch has unreviewed drift. Review drift before making changes.',
  ARTIFACT_BRANCH_NEEDS_RECOVERY: 'The repository artifact branch needs recovery. Recheck the branch before continuing.',
  CAPABILITY_UNAVAILABLE: 'This runtime or output policy is unavailable. Check preconditions (BYOC needs a connected runner; Factory-managed supports Report only or Draft issues; GitHub-managed supports Draft PR on github.com).',
  REQUEST_ID_REUSED: 'This request was already processed. Please try again.',
};

export function formatJobsError(error: unknown, fallback: string): string {
  if (error instanceof JobsApiError) {
    return errorMessages[error.code] ?? (error.title || error.code || fallback);
  }
  return fallback;
}
