import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactBranchDriftResponse, ArtifactBranchStatus } from '../../../shared/slices/artifacts/schemas.js';
import type {
  JobDto,
  JobExecutionDto,
  JobsListResponse,
  JobsSyncResponse,
} from '../../../shared/slices/jobs/schemas.js';
import {
  acknowledgeBranchDrift,
  createJob,
  deleteJob,
  discardJobDraft,
  formatJobsError,
  getBranchDrift,
  initializeBranch,
  JobsApiError,
  listJobs,
  loadDriftPages,
  publishJobDraft,
  recheckBranch,
  saveJobVersion,
  setJobStatus,
  syncJobs,
  triggerJobRun,
  updateJobContract,
} from './api.js';

const driftPage = (offset: number, patch: Partial<ArtifactBranchDriftResponse> = {}): ArtifactBranchDriftResponse => ({
  baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), valid: true, totalFiles: 3, offset, limit: 1, hasMore: offset < 2,
  truncated: false, omittedCount: 0,
  files: [{ path: `jobs/${offset}.yaml`, status: 'modified', patch: null, valid: true, validationError: null }], ...patch,
});

it.each([[false, ['jobs/0.yaml', 'jobs/1.yaml']], [true, ['jobs/0.yaml', 'jobs/1.yaml', 'jobs/2.yaml']]] as const)(
  'appends drift files in order (all: %s)', async (all, paths) => {
    vi.stubGlobal('fetch', async (url: string) => Response.json(driftPage(Number(new URL(url, location.href).searchParams.get('offset')))));
    const loaded = await loadDriftPages('conn-1', driftPage(0), all, new AbortController().signal);
    expect(loaded.files.map(({ path }) => path)).toEqual(paths);
    expect(loaded.hasMore).toBe(!all);
  });

it.each([
  ['the provider switches to a head-only listing', { headOnly: true as const }],
  ['the branch moved', { headSha: 'c'.repeat(40) }],
  ['a file repeats', { files: driftPage(0).files }],
  ['a page is empty', { files: [] }],
])('refuses to extend a drift review when %s', async (_, patch) => {
  vi.stubGlobal('fetch', async () => Response.json(driftPage(1, patch)));
  await expect(loadDriftPages('conn-1', driftPage(0), false, new AbortController().signal)).rejects.toMatchObject({ code: 'DRIFT_CHANGED' });
});

it('rejects a successful comparison after a head-only first page with the same total', async () => {
  const first = driftPage(0, { headOnly: true, truncated: true });
  vi.stubGlobal('fetch', async () => Response.json(driftPage(1)));
  await expect(loadDriftPages('conn-1', first, false, new AbortController().signal)).rejects.toMatchObject({ code: 'DRIFT_CHANGED' });
});

const sampleContract = {
  cron: '30 7 * * 1-5',
  timezone: 'UTC',
  targetBranch: 'main',
  model: 'claude-sonnet-4.6',
  reasoningEffort: 'medium' as const,
  runtime: 'factory_managed' as const,
  skills: [],
  mcpServers: [],
  outputPolicy: 'draft_issues' as const,
};

const sampleJob: JobDto = {
  id: 'ci-triage',
  connectionId: 'conn-1',
  repositoryId: 'repo-1',
  targetRepo: 'org/repo-a',
  name: 'ci-triage',
  description: 'Triage CI failures',
  status: 'active',
  currentVersion: 1,
  createdAt: '2026-12-09T07:00:00Z',
  updatedAt: '2026-12-09T07:00:00Z',
  contract: sampleContract,
  versions: [{
    version: 1,
    savedAt: '2026-12-09T07:00:00Z',
    note: 'Initial',
    contractSnapshot: sampleContract,
    instructions: '# Triage',
  }],
  executions: [],
};

const sampleExecution: JobExecutionDto = {
  runKey: 'manual-20261210T100000Z-abcdef',
  number: 1,
  trigger: 'manual',
  scheduledSlot: null,
  version: 1,
  claimedByInstanceId: 'inst-1',
  leaseExpiresAt: '2026-12-10T10:45:00Z',
  startedAt: '2026-12-10T10:00:00Z',
  finishedAt: null,
  durationSec: 0,
  runtime: 'factory_managed',
  model: 'claude-sonnet-4.6',
  reasoningEffort: 'medium',
  outputPolicy: 'draft_issues',
  credits: null,
  outcome: 'running',
  summary: 'Running…',
  errorDetail: null,
  externalRef: null,
  inputSnapshot: null,
  output: null,
  drafts: [],
};

const sampleBranchStatus: ArtifactBranchStatus = {
  connectionId: 'conn-1',
  branchName: 'software-factory-artifacts-owner',
  ownerAlias: 'owner',
  state: 'ready',
  reasonCode: null,
  rootCommitSha: 'a'.repeat(40),
  lastFactoryCommitSha: 'b'.repeat(40),
  observedHeadSha: 'b'.repeat(40),
  lastVerifiedAt: '2026-12-10T09:00:00Z',
};

const sampleDrift: ArtifactBranchDriftResponse = {
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  files: [{
    path: 'jobs/ci-triage/job.yaml',
    status: 'modified',
    patch: '-status: active\n+status: paused',
    valid: true,
    validationError: null,
  }],
  valid: true,
  totalFiles: 1,
  offset: 0,
  limit: 50,
  hasMore: false,
  truncated: false,
  omittedCount: 0,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const spy = vi.fn((input: string | URL | Request, init?: RequestInit) => handler(String(input), init));
  vi.stubGlobal('fetch', spy);
  return spy;
}

describe('jobs-client', () => {
  it('reads jobs and branch drift via GET without CSRF, forwarding offset and limit query params', async () => {
    const listBody: JobsListResponse = { items: [sampleJob], repositories: [] };
    const spy = stubFetch((url) => {
      if (url === '/api/jobs') return Response.json(listBody);
      if (url.startsWith('/api/connections/conn%2F1/artifacts/branch/drift')) return Response.json(sampleDrift);
      return new Response(null, { status: 404 });
    });

    const ac = new AbortController();
    expect(await listJobs(ac.signal)).toEqual(listBody);
    expect(await getBranchDrift('conn/1')).toEqual(sampleDrift);
    expect(await getBranchDrift('conn/1', { signal: ac.signal })).toEqual(sampleDrift);
    expect(await getBranchDrift('conn/1', { offset: 25, limit: 10, signal: ac.signal })).toEqual(sampleDrift);
    expect(await getBranchDrift('conn/1', { offset: 0 })).toEqual(sampleDrift);
    expect(spy.mock.calls.map(([url]) => url)).toEqual([
      '/api/jobs',
      '/api/connections/conn%2F1/artifacts/branch/drift',
      '/api/connections/conn%2F1/artifacts/branch/drift',
      '/api/connections/conn%2F1/artifacts/branch/drift?offset=25&limit=10',
      '/api/connections/conn%2F1/artifacts/branch/drift?offset=0',
    ]);
  });

  it('sends CSRF headers, expected methods/paths, and unique requestIds on all job mutations', async () => {
    const requests: Array<{ url: string; method: string; csrf: string | null; body: Record<string, unknown> | null }> = [];
    const syncBody: JobsSyncResponse = { items: [sampleJob], repositories: [], syncedCount: 1 };

    stubFetch((url, init) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-tok-1' });
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
      requests.push({ url, method: init?.method ?? 'GET', csrf: headers.get('X-CSRF-Token'), body });

      if (url === '/api/jobs/sync') return Response.json(syncBody);
      if (url.endsWith('/run')) return Response.json(sampleExecution, { status: 202 });
      if (init?.method === 'DELETE') return Response.json({ deleted: true });
      if (url.includes('/artifacts/branch/')) return Response.json(sampleBranchStatus);
      return Response.json(sampleJob, { status: init?.method === 'POST' ? 201 : 200 });
    });

    const ac = new AbortController();
    await syncJobs();
    await syncJobs('conn-1', ac.signal);
    await createJob('conn-1', {
      name: 'ci-triage',
      description: 'Triage CI',
      contract: sampleContract,
      instructions: '# Triage',
      versionNote: 'Initial',
    });
    await updateJobContract('conn-1', 'ci-triage', {
      expectedUpdatedAt: sampleJob.updatedAt,
      contract: sampleContract,
    });
    await saveJobVersion('conn-1', 'ci-triage', {
      expectedVersion: 1,
      note: 'Updated',
      instructions: '# Triage v2',
    });
    await setJobStatus('conn-1', 'ci-triage', {
      expectedUpdatedAt: sampleJob.updatedAt,
      status: 'paused',
    });
    await deleteJob('conn-1', 'ci-triage', {
      expectedUpdatedAt: sampleJob.updatedAt,
    });
    await triggerJobRun('conn-1', 'ci-triage');
    await triggerJobRun('conn-1', 'ci-triage');
    await publishJobDraft('conn-1', 'ci-triage', sampleExecution.runKey, 'draft-1');
    await discardJobDraft('conn-1', 'ci-triage', sampleExecution.runKey, 'draft-1');
    await initializeBranch('conn-1');
    await recheckBranch('conn-1');
    await acknowledgeBranchDrift('conn-1', 'd'.repeat(40));

    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'POST /api/jobs/sync',
      'POST /api/jobs/sync',
      'POST /api/connections/conn-1/jobs',
      'PATCH /api/connections/conn-1/jobs/ci-triage/contract',
      'POST /api/connections/conn-1/jobs/ci-triage/versions',
      'POST /api/connections/conn-1/jobs/ci-triage/status',
      'DELETE /api/connections/conn-1/jobs/ci-triage',
      'POST /api/connections/conn-1/jobs/ci-triage/run',
      'POST /api/connections/conn-1/jobs/ci-triage/run',
      `POST /api/connections/conn-1/jobs/ci-triage/runs/${sampleExecution.runKey}/drafts/draft-1/publish`,
      `POST /api/connections/conn-1/jobs/ci-triage/runs/${sampleExecution.runKey}/drafts/draft-1/discard`,
      'POST /api/connections/conn-1/artifacts/branch/initialize',
      'POST /api/connections/conn-1/artifacts/branch/recheck',
      'POST /api/connections/conn-1/artifacts/branch/acknowledge-drift',
    ]);

    for (const req of requests) {
      expect(req.csrf).toBe('csrf-tok-1');
    }

    expect(requests[0]!.body).toEqual({});
    expect(requests[1]!.body).toEqual({ connectionId: 'conn-1' });

    // Every job mutation sends a unique non-empty requestId.
    const requestIds = requests.slice(2, 11).map((r) => r.body?.['requestId']);
    for (const reqId of requestIds) {
      expect(typeof reqId).toBe('string');
      expect((reqId as string).length).toBeGreaterThan(0);
    }
    expect(new Set(requestIds).size).toBe(requestIds.length);

    // Artifact branch endpoints send empty body (no unexpected properties).
    expect(requests[11]!.body).toBeNull();
    expect(requests[12]!.body).toBeNull();
    expect(requests[13]!.body).toBeNull();
  });

  it('surfaces structured problem { code, title } on errors and formats known problem codes', async () => {
    stubFetch(() => Response.json(
      { type: 'about:blank', title: 'Job has changed', status: 409, code: 'JOB_CHANGED' },
      { status: 409, headers: { 'content-type': 'application/problem+json' } },
    ));

    await expect(listJobs()).rejects.toMatchObject({
      name: 'JobsApiError',
      code: 'JOB_CHANGED',
      title: 'Job has changed',
      status: 409,
    });

    stubFetch(() => new Response('plain error', { status: 503 }));
    await expect(listJobs()).rejects.toMatchObject({
      code: '',
      title: '',
      status: 503,
    });

    stubFetch((url) => {
      if (url === '/api/auth/csrf') return Response.json({ code: 'AUTH_REQUIRED', title: 'Sign-in required' }, { status: 401 });
      return Response.json({});
    });
    await expect(syncJobs()).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      title: 'Sign-in required',
      status: 401,
    });

    expect(formatJobsError(new JobsApiError('JOB_CHANGED', 'Job has changed', 409), 'fallback')).toContain('Sync');
    expect(formatJobsError(new JobsApiError('JOB_NAME_TAKEN', 'Job name is taken', 409), 'fallback')).toContain('already exists');
    expect(formatJobsError(new JobsApiError('JOB_RUN_ALREADY_ACTIVE', 'Active', 409), 'fallback')).toContain('already active');
    expect(formatJobsError(new JobsApiError('JOB_DRAFT_ALREADY_RESOLVED', 'Resolved', 409), 'fallback')).toContain('already resolved');
    expect(formatJobsError(new JobsApiError('JOB_INVALID_YAML', 'Invalid YAML', 422), 'fallback')).toContain('YAML');
    expect(formatJobsError(new JobsApiError('ARTIFACT_BRANCH_DRIFTED', 'Drifted', 409), 'fallback')).toContain('drift');
    expect(formatJobsError(new JobsApiError('ARTIFACT_BRANCH_NEEDS_RECOVERY', 'Needs recovery', 409), 'fallback')).toContain('recovery');
    expect(formatJobsError(new JobsApiError('CAPABILITY_UNAVAILABLE', 'Unavailable', 409), 'fallback')).toContain('runtime');
    expect(formatJobsError(new JobsApiError('REQUEST_ID_REUSED', 'Reused', 409), 'fallback')).toContain('already processed');
    expect(formatJobsError(new JobsApiError('OTHER', 'Custom title', 500), 'fallback')).toBe('Custom title');
    expect(formatJobsError(new JobsApiError('ONLY_CODE', '', 500), 'fallback')).toBe('ONLY_CODE');
    expect(formatJobsError(new JobsApiError('', '', 500), 'fallback')).toBe('fallback');
    expect(formatJobsError(new Error('boom'), 'fallback')).toBe('fallback');
  });
});
