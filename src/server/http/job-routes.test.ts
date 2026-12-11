import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import type { ApiDto } from '../../shared/api/schemas.js';
import type { JobsPort, PortalModules } from './portal-modules.js';
import { ApiFailure, sendProblem } from './problems.js';
import { registerPortalRoutes } from './routes.js';

const origin = 'https://factory.example';
const cookie = 'factory_session=session-one';
const authHeaders = { cookie };
const writeHeaders = { cookie, origin, 'x-csrf-token': 'test-token' };
const requester = { id: 'user-one' };

const timestamp = '2026-12-10T09:00:00Z';
const shaA = 'a'.repeat(40);
const shaB = 'b'.repeat(40);

const validContract: ApiDto<'job'>['contract'] = {
  cron: '0 9 * * 1-5',
  timezone: 'UTC',
  targetBranch: 'main',
  model: 'claude-sonnet-4.5',
  reasoningEffort: 'medium',
  runtime: 'factory_managed',
  skills: [],
  mcpServers: [],
  outputPolicy: 'draft_issues',
};

const validExecution: ApiDto<'jobExecution'> = {
  runKey: 'sched-20261210T0900Z',
  number: 1,
  trigger: 'schedule',
  scheduledSlot: timestamp,
  version: 1,
  claimedByInstanceId: 'instance-1',
  leaseExpiresAt: '2026-12-10T09:15:00Z',
  startedAt: timestamp,
  finishedAt: '2026-12-10T09:01:00Z',
  durationSec: 60,
  runtime: 'factory_managed',
  model: 'claude-sonnet-4.5',
  reasoningEffort: 'medium',
  outputPolicy: 'draft_issues',
  credits: 1.5,
  outcome: 'needs_decision',
  summary: 'Found one issue to draft.',
  errorDetail: null,
  externalRef: null,
  inputSnapshot: {
    targetBranch: 'main',
    instructionsDigest: 'deadbeef01',
    contextSummary: 'Repository docs snapshot',
    contextDigest: 'cafebabe02',
  },
  output: {
    reportMarkdown: '# Report\nAll checked.',
    truncated: false,
  },
  drafts: [
    {
      id: 'draft-1',
      kind: 'issue',
      title: 'Fix flaky check',
      summary: 'A check failed intermittently.',
      body: 'Details of the flaky check.',
      labels: ['bug'],
      status: 'pending',
      publishedAt: null,
      publishedUrl: null,
      publishedNumber: null,
    },
  ],
};

const validJob: ApiDto<'job'> = {
  id: 'nightly-audit',
  connectionId: 'conn-1',
  repositoryId: 'repo-1',
  targetRepo: 'octo/repo',
  name: 'Nightly Audit',
  description: 'Audits repository health every weekday.',
  status: 'active',
  currentVersion: 1,
  createdAt: timestamp,
  updatedAt: timestamp,
  contract: validContract,
  versions: [
    {
      version: 1,
      savedAt: timestamp,
      note: 'Initial version',
      contractSnapshot: validContract,
      instructions: 'Inspect open issues and summarize risks.',
    },
  ],
  executions: [validExecution],
};

const validRepositoryStatus: ApiDto<'jobRepositoryStatus'> = {
  connectionId: 'conn-1',
  repositoryId: 'repo-1',
  name: 'octo/repo',
  provider: 'github',
  host: 'github.com',
  artifactBranch: {
    connectionId: 'conn-1',
    branchName: 'software-factory-artifacts-owner',
    ownerAlias: 'owner',
    state: 'ready',
    reasonCode: null,
    rootCommitSha: shaA,
    lastFactoryCommitSha: shaB,
    observedHeadSha: shaB,
    lastVerifiedAt: timestamp,
  },
  syncedHeadSha: shaB,
  lastSyncedAt: timestamp,
  syncErrorCode: null,
};

const validJobsList: ApiDto<'jobsList'> = {
  items: [validJob],
  repositories: [validRepositoryStatus],
};

const validJobsSync: ApiDto<'jobsSyncResponse'> = {
  items: [validJob],
  repositories: [validRepositoryStatus],
  syncedCount: 1,
};

const validDriftResponse: ApiDto<'artifactBranchDrift'> = {
  baseSha: shaA,
  headSha: shaB,
  files: [
    {
      path: 'jobs/nightly-audit/job.yaml',
      status: 'modified',
      patch: '@@ -1,1 +1,1 @@\n-status: active\n+status: invalid',
      valid: false,
      validationError: 'Invalid job.yaml document schema.',
    },
  ],
  valid: false,
  totalFiles: 1,
  offset: 0,
  limit: 50,
  hasMore: false,
  truncated: false,
  omittedCount: 0,
};

const createJobPayload: ApiDto<'createJob'> = {
  requestId: 'req-create-1',
  name: 'Nightly Audit',
  description: 'Audits repository health.',
  contract: validContract,
  instructions: 'Inspect open issues and summarize risks.',
  versionNote: 'Initial version',
};

const updateContractPayload: ApiDto<'updateJobContract'> = {
  requestId: 'req-contract-1',
  expectedUpdatedAt: timestamp,
  contract: validContract,
};

const saveVersionPayload: ApiDto<'saveJobVersion'> = {
  requestId: 'req-version-1',
  expectedVersion: 1,
  note: 'Tighten checks',
  instructions: 'Inspect open issues and prioritize regressions.',
};

const setStatusPayload: ApiDto<'setJobStatus'> = {
  requestId: 'req-status-1',
  expectedUpdatedAt: timestamp,
  status: 'paused',
};

const deleteJobPayload: ApiDto<'deleteJob'> = {
  requestId: 'req-delete-1',
  expectedUpdatedAt: timestamp,
};

const triggerRunPayload: ApiDto<'triggerJobRun'> = {
  requestId: 'req-run-1',
};

const resolveDraftPayload: ApiDto<'resolveJobDraft'> = {
  requestId: 'req-draft-1',
};

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

function createJobsPortMocks() {
  return {
    list: vi.fn((): ApiDto<'jobsList'> => validJobsList),
    sync: vi.fn((): ApiDto<'jobsSyncResponse'> => validJobsSync),
    create: vi.fn((): ApiDto<'job'> => validJob),
    updateContract: vi.fn((): ApiDto<'job'> => validJob),
    saveVersion: vi.fn((): ApiDto<'job'> => ({ ...validJob, currentVersion: 2 })),
    setStatus: vi.fn((): ApiDto<'job'> => ({ ...validJob, status: 'paused' })),
    delete: vi.fn((): ApiDto<'deleteJobResponse'> => ({ deleted: true })),
    runNow: vi.fn((): ApiDto<'jobExecution'> => validExecution),
    publishDraft: vi.fn((): ApiDto<'job'> => validJob),
    discardDraft: vi.fn((): ApiDto<'job'> => validJob),
  } satisfies { [K in keyof JobsPort]: ReturnType<typeof vi.fn> };
}

function createModules(overrides?: {
  jobs?: JobsPort | undefined;
  getArtifactBranchDrift?: PortalModules['repositories']['getArtifactBranchDrift'];
  acknowledgeArtifactBranchDrift?: PortalModules['repositories']['acknowledgeArtifactBranchDrift'];
}): PortalModules {
  const issue = {
    key: '42',
    title: 'Sample',
    url: 'https://github.com/octo/repo/issues/42',
    state: 'open' as const,
    author: null,
    createdAt: timestamp,
    assignees: [],
    revision: 'head-1',
    taskId: null,
    linkedPr: null,
    launch: { available: false as const, reasonCode: 'UNVERIFIED' },
  };

  return {
    identity: {
      resolveRequester: vi.fn((sessionId: string) => (sessionId === 'session-one' ? requester : null)),
      csrf: vi.fn(() => ({ csrfToken: 'test-token' })),
      verifyCsrf: vi.fn((sessionId: string, token: string) => sessionId === 'session-one' && token === 'test-token'),
      githubHosts: vi.fn(() => []),
      me: vi.fn(() => ({ user: { id: requester.id, displayName: 'Owner', avatarUrl: null }, accounts: [] })),
      beginAuthorization: vi.fn(() => ({ authorizationUrl: 'https://github.com/login/oauth/authorize?state=s' })),
      completeAuthorization: vi.fn(() => ({ redirectTo: '/settings' })),
      logout: vi.fn(() => undefined),
      copilotAccounts: vi.fn(() => ({ items: [], defaultAccountId: null })),
      setDefaultCopilotAccount: vi.fn(() => undefined),
    },
    repositories: {
      connections: vi.fn(() => ({ items: [] })),
      checkAccess: vi.fn(() => ({ items: [] })),
      issues: vi.fn(() => ({ freshness: 'not_synced' as const, items: null, nextCursor: null, fetchedAt: null })),
      issue: vi.fn(() => ({
        issue,
        description: { format: 'text' as const, content: '' },
        edit: { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' },
        fields: [],
        related: [],
        comments: { items: [], nextCursor: null },
      })),
      pullRequests: vi.fn(() => ({ freshness: 'unavailable' as const, items: null, nextCursor: null, fetchedAt: null })),
      closeIssue: vi.fn(() => ({ issue: { ...issue, state: 'closed' as const } })),
      ...(overrides?.getArtifactBranchDrift !== undefined && {
        getArtifactBranchDrift: overrides.getArtifactBranchDrift,
      }),
      ...(overrides?.acknowledgeArtifactBranchDrift !== undefined && {
        acknowledgeArtifactBranchDrift: overrides.acknowledgeArtifactBranchDrift,
      }),
    },
    tasks: {
      tasks: vi.fn(() => ({ items: [], nextCursor: null })),
      activeSessions: vi.fn(() => ({ repositories: [], unchecked: [], sessions: [] })),
      unlinkedSessions: vi.fn(() => ({ availability: { available: true as const }, items: [], nextCursor: null })),
      task: vi.fn(() => { throw new ApiFailure('NOT_FOUND'); }),
      activity: vi.fn(() => ({ availability: { available: true as const }, items: [], nextCursor: null })),
      options: vi.fn(() => ({
        copilotAccountId: null,
        launch: issue.launch,
        featureBranch: issue.launch,
        models: { availability: issue.launch, items: [] },
      })),
      statistics: vi.fn(() => ({
        activeTasks: 0,
        completed: 0,
        stopped: 0,
        failed: 0,
        draftPrs: 0,
        credits: { measured: null, unmeasuredTasks: 0 },
        repositories: [],
        unchecked: [],
        weekly: [],
      })),
      start: vi.fn(() => ({ taskId: 'task-1', state: 'queued' as const })),
    },
    operations: {
      read: vi.fn(() => ({ id: 'op-1', kind: 'sync_connection' as const, state: 'completed' as const, problemCode: null })),
      authorizeEffect: vi.fn(() => undefined),
      sync: vi.fn(() => ({ operationId: 'op-1' })),
      input: vi.fn(() => ({ operationId: 'op-1' })),
      archive: vi.fn(() => ({ operationId: 'op-1' })),
      remove: vi.fn(() => ({ operationId: 'op-1' })),
    },
    ...(overrides?.jobs !== undefined && { jobs: overrides.jobs }),
  };
}

async function createServer(modules: PortalModules): Promise<FastifyInstance> {
  app = Fastify({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    frameworkErrors: sendProblem,
  });
  registerPortalRoutes(app, { modules, publicOrigin: origin });
  await app.ready();
  return app;
}

async function injectNoStore(server: FastifyInstance, options: InjectOptions) {
  const response = await server.inject(options);
  expect(response.headers['cache-control'], `${options.method ?? 'GET'} ${String(options.url)}`).toBe('no-store');
  return response;
}

it('requires authentication, CSRF, and origin verification and disables HEAD on GET routes', async () => {
  const jobs = createJobsPortMocks();
  const getArtifactBranchDrift = vi.fn((): ApiDto<'artifactBranchDrift'> => validDriftResponse);
  const server = await createServer(createModules({ jobs, getArtifactBranchDrift }));

  // Unauthenticated GETs return 401 AUTH_REQUIRED with no-store.
  for (const url of ['/api/jobs', '/api/connections/conn-1/artifacts/branch/drift']) {
    const res = await injectNoStore(server, { method: 'GET', url });
    expect(res.statusCode, url).toBe(401);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });

    const head = await server.inject({ method: 'HEAD', url, headers: authHeaders });
    expect(head.statusCode, `HEAD ${url}`).toBe(404);
  }

  // All 9 mutations enforce auth (401) and CSRF + Origin (403).
  const mutations: Array<{ method: 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: object }> = [
    { method: 'POST', url: '/api/jobs/sync', payload: {} },
    { method: 'POST', url: '/api/connections/conn-1/jobs', payload: createJobPayload },
    { method: 'PATCH', url: '/api/connections/conn-1/jobs/nightly-audit/contract', payload: updateContractPayload },
    { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/versions', payload: saveVersionPayload },
    { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/status', payload: setStatusPayload },
    { method: 'DELETE', url: '/api/connections/conn-1/jobs/nightly-audit', payload: deleteJobPayload },
    { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/run', payload: triggerRunPayload },
    {
      method: 'POST',
      url: '/api/connections/conn-1/jobs/nightly-audit/runs/sched-20261210T0900Z/drafts/draft-1/publish',
      payload: resolveDraftPayload,
    },
    {
      method: 'POST',
      url: '/api/connections/conn-1/jobs/nightly-audit/runs/sched-20261210T0900Z/drafts/draft-1/discard',
      payload: resolveDraftPayload,
    },
  ];

  for (const mutation of mutations) {
    const unauth = await injectNoStore(server, mutation);
    expect(unauth.statusCode, `unauth ${mutation.method} ${mutation.url}`).toBe(401);
    expect(unauth.json()).toMatchObject({ code: 'AUTH_REQUIRED' });

    const noCsrf = await injectNoStore(server, { ...mutation, headers: authHeaders });
    expect(noCsrf.statusCode, `noCsrf ${mutation.method} ${mutation.url}`).toBe(403);
    expect(noCsrf.json()).toMatchObject({ code: 'CSRF_INVALID' });

    const badOrigin = await injectNoStore(server, {
      ...mutation,
      headers: { ...writeHeaders, origin: 'https://evil.example' },
    });
    expect(badOrigin.statusCode, `badOrigin ${mutation.method} ${mutation.url}`).toBe(403);
    expect(badOrigin.json()).toMatchObject({ code: 'CSRF_INVALID' });
  }

  for (const fn of Object.values(jobs)) expect(fn).not.toHaveBeenCalled();
  expect(getArtifactBranchDrift).not.toHaveBeenCalled();
});

it('dispatches all 10 job routes with exact status codes and validated responses', async () => {
  const jobs = createJobsPortMocks();
  const server = await createServer(createModules({ jobs }));

  const list = await injectNoStore(server, { method: 'GET', url: '/api/jobs', headers: authHeaders });
  expect(list.statusCode).toBe(200);
  expect(list.json()).toEqual(validJobsList);
  expect(jobs.list).toHaveBeenCalledExactlyOnceWith(requester);

  const syncOmitted = await injectNoStore(server, {
    method: 'POST',
    url: '/api/jobs/sync',
    headers: writeHeaders,
  });
  expect(syncOmitted.statusCode).toBe(200);
  expect(syncOmitted.json()).toEqual(validJobsSync);
  expect(jobs.sync).toHaveBeenCalledWith(requester, {});

  const syncScoped = await injectNoStore(server, {
    method: 'POST',
    url: '/api/jobs/sync',
    headers: writeHeaders,
    payload: { connectionId: 'conn-1' },
  });
  expect(syncScoped.statusCode).toBe(200);
  expect(jobs.sync).toHaveBeenLastCalledWith(requester, { connectionId: 'conn-1' });

  const created = await injectNoStore(server, {
    method: 'POST',
    url: '/api/connections/conn-1/jobs',
    headers: writeHeaders,
    payload: createJobPayload,
  });
  expect(created.statusCode).toBe(201);
  expect(created.json()).toEqual(validJob);
  expect(jobs.create).toHaveBeenCalledExactlyOnceWith(requester, 'conn-1', createJobPayload);

  const contract = await injectNoStore(server, {
    method: 'PATCH',
    url: '/api/connections/conn-1/jobs/nightly-audit/contract',
    headers: writeHeaders,
    payload: updateContractPayload,
  });
  expect(contract.statusCode).toBe(200);
  expect(contract.json()).toEqual(validJob);
  expect(jobs.updateContract).toHaveBeenCalledExactlyOnceWith(
    requester,
    'conn-1',
    'nightly-audit',
    updateContractPayload,
  );

  const version = await injectNoStore(server, {
    method: 'POST',
    url: '/api/connections/conn-1/jobs/nightly-audit/versions',
    headers: writeHeaders,
    payload: saveVersionPayload,
  });
  expect(version.statusCode).toBe(201);
  expect(version.json()).toEqual({ ...validJob, currentVersion: 2 });
  expect(jobs.saveVersion).toHaveBeenCalledExactlyOnceWith(
    requester,
    'conn-1',
    'nightly-audit',
    saveVersionPayload,
  );

  const status = await injectNoStore(server, {
    method: 'POST',
    url: '/api/connections/conn-1/jobs/nightly-audit/status',
    headers: writeHeaders,
    payload: setStatusPayload,
  });
  expect(status.statusCode).toBe(200);
  expect(status.json()).toEqual({ ...validJob, status: 'paused' });
  expect(jobs.setStatus).toHaveBeenCalledExactlyOnceWith(
    requester,
    'conn-1',
    'nightly-audit',
    setStatusPayload,
  );

  const deleted = await injectNoStore(server, {
    method: 'DELETE',
    url: '/api/connections/conn-1/jobs/nightly-audit',
    headers: writeHeaders,
    payload: deleteJobPayload,
  });
  expect(deleted.statusCode).toBe(200);
  expect(deleted.json()).toEqual({ deleted: true });
  expect(jobs.delete).toHaveBeenCalledExactlyOnceWith(
    requester,
    'conn-1',
    'nightly-audit',
    deleteJobPayload,
  );

  const run = await injectNoStore(server, {
    method: 'POST',
    url: '/api/connections/conn-1/jobs/nightly-audit/run',
    headers: writeHeaders,
    payload: triggerRunPayload,
  });
  expect(run.statusCode).toBe(202);
  expect(run.json()).toEqual(validExecution);
  expect(jobs.runNow).toHaveBeenCalledExactlyOnceWith(
    requester,
    'conn-1',
    'nightly-audit',
    triggerRunPayload,
  );

  const published = await injectNoStore(server, {
    method: 'POST',
    url: '/api/connections/conn-1/jobs/nightly-audit/runs/sched-20261210T0900Z/drafts/draft-1/publish',
    headers: writeHeaders,
    payload: resolveDraftPayload,
  });
  expect(published.statusCode).toBe(200);
  expect(published.json()).toEqual(validJob);
  expect(jobs.publishDraft).toHaveBeenCalledExactlyOnceWith(
    requester,
    'conn-1',
    'nightly-audit',
    'sched-20261210T0900Z',
    'draft-1',
    resolveDraftPayload,
  );

  const discarded = await injectNoStore(server, {
    method: 'POST',
    url: '/api/connections/conn-1/jobs/nightly-audit/runs/manual-20261210T090000Z-abcdef12/drafts/draft_2/discard',
    headers: writeHeaders,
    payload: resolveDraftPayload,
  });
  expect(discarded.statusCode).toBe(200);
  expect(discarded.json()).toEqual(validJob);
  expect(jobs.discardDraft).toHaveBeenCalledExactlyOnceWith(
    requester,
    'conn-1',
    'nightly-audit',
    'manual-20261210T090000Z-abcdef12',
    'draft_2',
    resolveDraftPayload,
  );
});

it('strictly rejects invalid path params, unexpected query params, unknown properties, and oversized bodies', async () => {
  const jobs = createJobsPortMocks();
  const getArtifactBranchDrift = vi.fn((): ApiDto<'artifactBranchDrift'> => validDriftResponse);
  const server = await createServer(createModules({ jobs, getArtifactBranchDrift }));

  const invalidRequests: InjectOptions[] = [
    // Unexpected or out-of-range query params
    { method: 'GET', url: '/api/jobs?extra=1', headers: authHeaders },
    { method: 'GET', url: '/api/connections/conn-1/artifacts/branch/drift?extra=1', headers: authHeaders },
    { method: 'GET', url: '/api/connections/conn-1/artifacts/branch/drift?offset=-1', headers: authHeaders },
    { method: 'GET', url: '/api/connections/conn-1/artifacts/branch/drift?offset=01', headers: authHeaders },
    { method: 'GET', url: '/api/connections/conn-1/artifacts/branch/drift?limit=0', headers: authHeaders },
    { method: 'GET', url: '/api/connections/conn-1/artifacts/branch/drift?limit=51', headers: authHeaders },
    { method: 'POST', url: '/api/jobs/sync?extra=1', headers: writeHeaders, payload: {} },
    // Invalid path parameters
    { method: 'GET', url: '/api/connections/-bad/artifacts/branch/drift', headers: authHeaders },
    { method: 'POST', url: '/api/connections/-bad/jobs', headers: writeHeaders, payload: createJobPayload },
    { method: 'PATCH', url: '/api/connections/conn-1/jobs/Invalid_Job/contract', headers: writeHeaders, payload: updateContractPayload },
    { method: 'POST', url: '/api/connections/conn-1/jobs/-leading/versions', headers: writeHeaders, payload: saveVersionPayload },
    { method: 'POST', url: '/api/connections/conn-1/jobs/trailing-/status', headers: writeHeaders, payload: setStatusPayload },
    { method: 'DELETE', url: '/api/connections/conn-1/jobs/UPPER/'.slice(0, -1), headers: writeHeaders, payload: deleteJobPayload },
    { method: 'POST', url: '/api/connections/conn-1/jobs/bad!id/run', headers: writeHeaders, payload: triggerRunPayload },
    {
      method: 'POST',
      url: '/api/connections/conn-1/jobs/nightly-audit/runs/not-a-run-key/drafts/draft-1/publish',
      headers: writeHeaders,
      payload: resolveDraftPayload,
    },
    {
      method: 'POST',
      url: '/api/connections/conn-1/jobs/nightly-audit/runs/sched-20261210T0900Z/drafts/-bad-draft/discard',
      headers: writeHeaders,
      payload: resolveDraftPayload,
    },
    // Unknown body properties on every mutation
    { method: 'POST', url: '/api/jobs/sync', headers: writeHeaders, payload: { extra: true } },
    { method: 'POST', url: '/api/connections/conn-1/jobs', headers: writeHeaders, payload: { ...createJobPayload, extra: true } },
    { method: 'PATCH', url: '/api/connections/conn-1/jobs/nightly-audit/contract', headers: writeHeaders, payload: { ...updateContractPayload, extra: true } },
    { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/versions', headers: writeHeaders, payload: { ...saveVersionPayload, extra: true } },
    { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/status', headers: writeHeaders, payload: { ...setStatusPayload, extra: true } },
    { method: 'DELETE', url: '/api/connections/conn-1/jobs/nightly-audit', headers: writeHeaders, payload: { ...deleteJobPayload, extra: true } },
    { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/run', headers: writeHeaders, payload: { ...triggerRunPayload, extra: true } },
    {
      method: 'POST',
      url: '/api/connections/conn-1/jobs/nightly-audit/runs/sched-20261210T0900Z/drafts/draft-1/publish',
      headers: writeHeaders,
      payload: { ...resolveDraftPayload, extra: true },
    },
    {
      method: 'POST',
      url: '/api/connections/conn-1/jobs/nightly-audit/runs/sched-20261210T0900Z/drafts/draft-1/discard',
      headers: writeHeaders,
      payload: { ...resolveDraftPayload, extra: true },
    },
    // Oversized body (> 256 KiB)
    {
      method: 'POST',
      url: '/api/connections/conn-1/jobs',
      headers: writeHeaders,
      payload: { ...createJobPayload, instructions: 'x'.repeat(300 * 1024) },
    },
  ];

  for (const req of invalidRequests) {
    const res = await injectNoStore(server, req);
    expect(res.statusCode, `${req.method} ${String(req.url)}`).toBe(400);
    expect(res.json()).toMatchObject({ status: 400, code: 'INVALID_REQUEST' });
  }

  for (const fn of Object.values(jobs)) expect(fn).not.toHaveBeenCalled();
  expect(getArtifactBranchDrift).not.toHaveBeenCalled();
});

it('rejects malformed port responses with 500 INTERNAL_ERROR', async () => {
  const jobs = createJobsPortMocks();
  jobs.list.mockReturnValueOnce({ items: [{ bad: true }], repositories: [] } as unknown as ApiDto<'jobsList'>);
  jobs.runNow.mockReturnValueOnce({ runKey: 'invalid' } as unknown as ApiDto<'jobExecution'>);
  const getArtifactBranchDrift = vi.fn(() => ({ baseSha: 'not-a-sha', headSha: null, files: [], valid: true }) as unknown as ApiDto<'artifactBranchDrift'>);
  const server = await createServer(createModules({ jobs, getArtifactBranchDrift }));

  const badList = await injectNoStore(server, { method: 'GET', url: '/api/jobs', headers: authHeaders });
  expect(badList.statusCode).toBe(500);
  expect(badList.json()).toMatchObject({ status: 500, code: 'INTERNAL_ERROR' });

  const badRun = await injectNoStore(server, {
    method: 'POST',
    url: '/api/connections/conn-1/jobs/nightly-audit/run',
    headers: writeHeaders,
    payload: triggerRunPayload,
  });
  expect(badRun.statusCode).toBe(500);
  expect(badRun.json()).toMatchObject({ status: 500, code: 'INTERNAL_ERROR' });

  const badDrift = await injectNoStore(server, {
    method: 'GET',
    url: '/api/connections/conn-1/artifacts/branch/drift',
    headers: authHeaders,
  });
  expect(badDrift.statusCode).toBe(500);
  expect(badDrift.json()).toMatchObject({ status: 500, code: 'INTERNAL_ERROR' });
});

it('serves drift diff with invalid jobs/*.yaml and rejects acknowledge-drift with 422 JOB_INVALID_YAML (Review Focus #5)', async () => {
  const getArtifactBranchDrift = vi.fn((): ApiDto<'artifactBranchDrift'> => validDriftResponse);
  const acknowledgeArtifactBranchDrift = vi.fn(() => {
    throw new ApiFailure('JOB_INVALID_YAML');
  });
  const server = await createServer(createModules({
    getArtifactBranchDrift,
    acknowledgeArtifactBranchDrift,
  }));

  const drift = await injectNoStore(server, {
    method: 'GET',
    url: '/api/connections/conn-1/artifacts/branch/drift',
    headers: authHeaders,
  });
  expect(drift.statusCode).toBe(200);
  expect(drift.json()).toEqual(validDriftResponse);
  expect(drift.json().valid).toBe(false);
  expect(drift.json().files).toHaveLength(1);
  expect(getArtifactBranchDrift).toHaveBeenCalledExactlyOnceWith(requester, 'conn-1');

  const ack = await injectNoStore(server, {
    method: 'POST',
    url: '/api/connections/conn-1/artifacts/branch/acknowledge-drift',
    headers: writeHeaders,
  });
  expect(ack.statusCode).toBe(422);
  expect(ack.headers['content-type']).toContain('application/problem+json');
  expect(ack.json()).toMatchObject({ status: 422, code: 'JOB_INVALID_YAML' });
  expect(acknowledgeArtifactBranchDrift).toHaveBeenCalledExactlyOnceWith(requester, 'conn-1');
});

it('forwards pagination query params (offset and limit) to getArtifactBranchDrift', async () => {
  const pagedDrift: ApiDto<'artifactBranchDrift'> = {
    ...validDriftResponse,
    totalFiles: 55,
    offset: 50,
    limit: 25,
    hasMore: false,
    truncated: false,
    omittedCount: 0,
  };
  const getArtifactBranchDrift = vi.fn((): ApiDto<'artifactBranchDrift'> => pagedDrift);
  const server = await createServer(createModules({ getArtifactBranchDrift }));

  const res = await injectNoStore(server, {
    method: 'GET',
    url: '/api/connections/conn-1/artifacts/branch/drift?offset=50&limit=25',
    headers: authHeaders,
  });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual(pagedDrift);
  expect(getArtifactBranchDrift).toHaveBeenCalledExactlyOnceWith(requester, 'conn-1', { offset: 50, limit: 25 });
});

it('maps job and artifact branch ApiFailure codes to their exact HTTP status codes', async () => {
  const jobs = createJobsPortMocks();
  const server = await createServer(createModules({ jobs }));

  const cases: Array<{
    code: ApiFailure['code'];
    status: number;
    setup: () => void;
    req: InjectOptions;
  }> = [
    {
      code: 'JOB_NAME_TAKEN',
      status: 409,
      setup: () => jobs.create.mockImplementationOnce(() => { throw new ApiFailure('JOB_NAME_TAKEN'); }),
      req: { method: 'POST', url: '/api/connections/conn-1/jobs', headers: writeHeaders, payload: createJobPayload },
    },
    {
      code: 'JOB_CHANGED',
      status: 409,
      setup: () => jobs.updateContract.mockImplementationOnce(() => { throw new ApiFailure('JOB_CHANGED'); }),
      req: { method: 'PATCH', url: '/api/connections/conn-1/jobs/nightly-audit/contract', headers: writeHeaders, payload: updateContractPayload },
    },
    {
      code: 'JOB_RUN_ALREADY_ACTIVE',
      status: 409,
      setup: () => jobs.runNow.mockImplementationOnce(() => { throw new ApiFailure('JOB_RUN_ALREADY_ACTIVE'); }),
      req: { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/run', headers: writeHeaders, payload: triggerRunPayload },
    },
    {
      code: 'JOB_DRAFT_ALREADY_RESOLVED',
      status: 409,
      setup: () => jobs.publishDraft.mockImplementationOnce(() => { throw new ApiFailure('JOB_DRAFT_ALREADY_RESOLVED'); }),
      req: {
        method: 'POST',
        url: '/api/connections/conn-1/jobs/nightly-audit/runs/sched-20261210T0900Z/drafts/draft-1/publish',
        headers: writeHeaders,
        payload: resolveDraftPayload,
      },
    },
    {
      code: 'CAPABILITY_UNAVAILABLE',
      status: 409,
      setup: () => jobs.runNow.mockImplementationOnce(() => { throw new ApiFailure('CAPABILITY_UNAVAILABLE'); }),
      req: { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/run', headers: writeHeaders, payload: triggerRunPayload },
    },
    {
      code: 'ARTIFACT_BRANCH_DRIFTED',
      status: 409,
      setup: () => jobs.saveVersion.mockImplementationOnce(() => { throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED'); }),
      req: { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/versions', headers: writeHeaders, payload: saveVersionPayload },
    },
    {
      code: 'JOB_INVALID_YAML',
      status: 422,
      setup: () => jobs.create.mockImplementationOnce(() => { throw new ApiFailure('JOB_INVALID_YAML'); }),
      req: { method: 'POST', url: '/api/connections/conn-1/jobs', headers: writeHeaders, payload: createJobPayload },
    },
    {
      code: 'NOT_FOUND',
      status: 404,
      setup: () => jobs.delete.mockImplementationOnce(() => { throw new ApiFailure('NOT_FOUND'); }),
      req: { method: 'DELETE', url: '/api/connections/conn-1/jobs/nightly-audit', headers: writeHeaders, payload: deleteJobPayload },
    },
  ];

  for (const testCase of cases) {
    testCase.setup();
    const res = await injectNoStore(server, testCase.req);
    expect(res.statusCode, testCase.code).toBe(testCase.status);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ status: testCase.status, code: testCase.code });
  }
});

it('returns 409 CAPABILITY_UNAVAILABLE when portal.modules.jobs or getArtifactBranchDrift is absent', async () => {
  const server = await createServer(createModules({ jobs: undefined, getArtifactBranchDrift: undefined }));

  const endpoints: InjectOptions[] = [
    { method: 'GET', url: '/api/jobs', headers: authHeaders },
    { method: 'POST', url: '/api/jobs/sync', headers: writeHeaders, payload: {} },
    { method: 'POST', url: '/api/connections/conn-1/jobs', headers: writeHeaders, payload: createJobPayload },
    { method: 'PATCH', url: '/api/connections/conn-1/jobs/nightly-audit/contract', headers: writeHeaders, payload: updateContractPayload },
    { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/versions', headers: writeHeaders, payload: saveVersionPayload },
    { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/status', headers: writeHeaders, payload: setStatusPayload },
    { method: 'DELETE', url: '/api/connections/conn-1/jobs/nightly-audit', headers: writeHeaders, payload: deleteJobPayload },
    { method: 'POST', url: '/api/connections/conn-1/jobs/nightly-audit/run', headers: writeHeaders, payload: triggerRunPayload },
    {
      method: 'POST',
      url: '/api/connections/conn-1/jobs/nightly-audit/runs/sched-20261210T0900Z/drafts/draft-1/publish',
      headers: writeHeaders,
      payload: resolveDraftPayload,
    },
    {
      method: 'POST',
      url: '/api/connections/conn-1/jobs/nightly-audit/runs/sched-20261210T0900Z/drafts/draft-1/discard',
      headers: writeHeaders,
      payload: resolveDraftPayload,
    },
    { method: 'GET', url: '/api/connections/conn-1/artifacts/branch/drift', headers: authHeaders },
  ];

  for (const endpoint of endpoints) {
    const res = await injectNoStore(server, endpoint);
    expect(res.statusCode, `${endpoint.method} ${String(endpoint.url)}`).toBe(409);
    expect(res.json()).toMatchObject({ status: 409, code: 'CAPABILITY_UNAVAILABLE' });
  }
});
