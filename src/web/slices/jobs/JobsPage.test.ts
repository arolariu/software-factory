import { mount, tick, unmount } from 'svelte';
import { SvelteURL } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { BrowserIngestRecord, TelemetryConfigResponse } from '../../../shared/core/telemetry-schemas.js';
import type { ArtifactBranchDriftResponse } from '../../../shared/slices/artifacts/schemas.js';
import type {
  JobDto,
  JobExecutionDto,
  JobRepositoryStatusDto,
  JobsListResponse,
  JobsSyncRequest,
  JobsSyncResponse,
} from '../../../shared/slices/jobs/schemas.js';
import { listJobs } from './api.js';
import { loadFactoryCatalogs } from './model.js';
import { getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import JobsPage from './JobsPage.svelte';
import Portal from '../../routes/Portal.test-helper.svelte';
import { createDrafts, shellContext } from '../../shell/context.js';
import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
import ShellBanners from '../../shell/layout/ShellBanners.svelte';
import { createShellPulse } from '../../shell/shell-pulse.svelte.js';
import '../../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;
const props = { read: listJobs };

function makeRepo(overrides: Partial<JobRepositoryStatusDto> = {}): JobRepositoryStatusDto {
  return {
    connectionId: 'conn-1',
    repositoryId: 'repo-1',
    name: 'org/repo-a',
    provider: 'github',
    host: 'github.com',
    artifactBranch: {
      connectionId: 'conn-1',
      branchName: 'software-factory-artifacts-owner',
      ownerAlias: 'owner',
      state: 'ready',
      reasonCode: null,
      rootCommitSha: 'a'.repeat(40),
      lastFactoryCommitSha: 'b'.repeat(40),
      observedHeadSha: 'b'.repeat(40),
      lastVerifiedAt: '2026-12-10T09:00:00Z',
    },
    syncedHeadSha: 'b'.repeat(40),
    lastSyncedAt: '2026-12-10T09:00:00Z',
    syncErrorCode: null,
    ...overrides,
  };
}

function makeExecution(overrides: Partial<JobExecutionDto> = {}): JobExecutionDto {
  return {
    runKey: 'manual-20261209T073000Z-abcdef',
    number: 1,
    trigger: 'manual',
    scheduledSlot: null,
    version: 1,
    claimedByInstanceId: 'inst-1',
    leaseExpiresAt: '2026-12-09T08:15:00Z',
    startedAt: '2026-12-09T07:30:00Z',
    finishedAt: '2026-12-09T07:31:34Z',
    durationSec: 94,
    runtime: 'factory_managed',
    model: 'claude-sonnet-4.6',
    reasoningEffort: 'medium',
    outputPolicy: 'draft_issues',
    credits: 1.5,
    outcome: 'succeeded',
    summary: 'Completed successfully.',
    errorDetail: null,
    externalRef: null,
    inputSnapshot: null,
    output: null,
    drafts: [],
    ...overrides,
  };
}

function makeSeededJobs(): JobDto[] {
  const ciContract = {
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
  const digestContract = {
    cron: '0 8 * * *',
    timezone: 'UTC',
    targetBranch: 'main',
    model: '',
    reasoningEffort: 'low' as const,
    runtime: 'factory_managed' as const,
    skills: [],
    mcpServers: [],
    outputPolicy: 'report_only' as const,
  };
  return [
    {
      id: 'ci-triage',
      connectionId: 'conn-1',
      repositoryId: 'repo-1',
      targetRepo: 'org/repo-a',
      name: 'ci-triage',
      description: 'Inspect CI failures and stage draft issues.',
      status: 'active',
      currentVersion: 2,
      createdAt: '2026-12-01T07:00:00Z',
      updatedAt: '2026-12-08T07:00:00Z',
      contract: ciContract,
      versions: [
        {
          version: 1,
          savedAt: '2026-12-01T07:00:00Z',
          note: 'Initial',
          contractSnapshot: ciContract,
          instructions: '# Triage\n\nCheck workflows.',
        },
        {
          version: 2,
          savedAt: '2026-12-08T07:00:00Z',
          note: 'Added repro',
          contractSnapshot: ciContract,
          instructions: '# Triage\n\nCheck workflows.\nInclude repro command.',
        },
      ],
      executions: [
        makeExecution({
          runKey: 'sched-20261208T0730Z',
          number: 1,
          trigger: 'schedule',
          scheduledSlot: '2026-12-08T07:30:00Z',
          startedAt: '2026-12-08T07:30:00Z',
          durationSec: 18,
          credits: 0,
          version: 1,
          outcome: 'failed',
          summary: 'Runner offline.',
          errorDetail: 'Runner heartbeat missed.',
        }),
        makeExecution({
          runKey: 'sched-20261209T0730Z',
          number: 2,
          trigger: 'schedule',
          scheduledSlot: '2026-12-09T07:30:00Z',
          startedAt: '2026-12-09T07:30:00Z',
          durationSec: 94,
          credits: 1.5,
          version: 2,
          outcome: 'needs_decision',
          summary: 'Staged 2 draft work items.',
          inputSnapshot: {
            targetBranch: 'main',
            instructionsDigest: '1234567890abcdef',
            contextSummary: '12 open PRs, 3 failed workflow runs on main',
            contextDigest: 'fedcba0987654321',
          },
          externalRef: {
            issueNumber: 88,
            issueUrl: 'https://github.com/org/repo-a/issues/88',
            taskId: 'task-1',
            taskUrl: 'https://github.com/org/repo-a/tasks/task-1',
            pullNumber: 91,
            pullUrl: 'https://github.com/org/repo-a/pull/91',
          },
          output: {
            reportMarkdown: '### Failure Summary\n\nFound **2** flakes.<script>alert(1)</script>',
            truncated: true,
          },
          drafts: [
            {
              id: 'draft-1',
              kind: 'issue',
              title: 'Timeout in e2e suite',
              summary: 'Fails on main.',
              body: 'Full body 1',
              labels: ['ci'],
              status: 'pending',
              publishedAt: null,
              publishedUrl: null,
              publishedNumber: null,
            },
            {
              id: 'draft-2',
              kind: 'pr',
              title: 'Timer leak in worker',
              summary: 'Observed twice.',
              body: 'Full body 2',
              labels: [],
              status: 'pending',
              publishedAt: null,
              publishedUrl: null,
              publishedNumber: null,
            },
          ],
        }),
      ],
    },
    {
      id: 'pr-digest',
      connectionId: 'conn-1',
      repositoryId: 'repo-1',
      targetRepo: 'org/repo-a',
      name: 'pr-digest',
      description: 'Daily open PR digest.',
      status: 'paused',
      currentVersion: 1,
      createdAt: '2026-12-05T08:00:00Z',
      updatedAt: '2026-12-05T08:00:00Z',
      contract: digestContract,
      versions: [{
        version: 1,
        savedAt: '2026-12-05T08:00:00Z',
        note: 'Initial',
        contractSnapshot: digestContract,
        instructions: '# Digest',
      }],
      executions: [],
    },
  ];
}

interface MockServerState {
  jobs: JobDto[];
  repositories: JobRepositoryStatusDto[];
  pendingSave?: Promise<void>;
  pendingRun?: Promise<void>;
  pendingCsrf?: Promise<void>;
  nextList?: Promise<Response>;
  driftByConn?: Record<string, ArtifactBranchDriftResponse>;
  onGetDrift?: (connId: string, offset: number, limit: number | null) => ArtifactBranchDriftResponse;
  nextError?: { pathMatch: string; method?: string; status: number; code: string; title: string } | undefined;
  onSync?: (body: Record<string, unknown> | null) => JobsSyncResponse;
  onBranchAction?: (
    connId: string,
    action: 'initialize' | 'recheck' | 'acknowledge-drift',
  ) => NonNullable<JobRepositoryStatusDto['artifactBranch']>;
  onRun?: (connId: string, jobId: string) => JobExecutionDto;
}

function installMockApi(state: MockServerState) {
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
  const writes: string[] = [];
  const spy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'GET' && !url.endsWith('/catalog')) writes.push(`${method} ${url}`);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
    calls.push({ method, url, body });

    if (url === '/api/auth/csrf') {
      if (state.pendingCsrf) await state.pendingCsrf;
      return Response.json({ csrfToken: 'csrf-tok' });
    }
    if (url === '/api/copilot/accounts') {
      return Response.json({ defaultAccountId: 'acc-1', items: [{ id: 'acc-1', state: 'connected' }] });
    }
    if (url.includes('/catalog')) {
      return Response.json({
        models: [
          { id: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6', policy: 'enabled', reasoning: ['low', 'medium', 'high'], defaultReasoning: 'medium' },
          { id: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', policy: 'enabled', reasoning: ['low'], defaultReasoning: 'low' },
        ],
        quota: null,
        credits: null,
      });
    }

    if (state.pendingSave && method === 'POST' && url.endsWith('/jobs')) await state.pendingSave;
    if (state.nextError && url.includes(state.nextError.pathMatch) && (!state.nextError.method || state.nextError.method === method)) {
      const err = state.nextError;
      state.nextError = undefined;
      return Response.json({ type: 'about:blank', status: err.status, code: err.code, title: err.title }, { status: err.status });
    }

    if (url === '/api/jobs' && method === 'GET') {
      if (state.nextList) {
        const next = state.nextList;
        delete state.nextList;
        return next;
      }
      const res: JobsListResponse = { items: state.jobs, repositories: state.repositories };
      return Response.json(res);
    }

    if (url === '/api/jobs/sync' && method === 'POST') {
      if (state.onSync) return Response.json(state.onSync(body));
      const checks = (body as JobsSyncRequest | null)?.pendingCreates;
      const repositories = state.repositories.map((repo): JobRepositoryStatusDto => {
        const check = checks?.find((item) => item.connectionId === repo.connectionId);
        return check ? { ...repo, creationCheck: { requestId: check.requestId, status: 'retryable' } } : repo;
      });
      const res: JobsSyncResponse = { items: state.jobs, repositories, syncedCount: state.repositories.length };
      return Response.json(res);
    }

    const createMatch = /^\/api\/connections\/([^/]+)\/jobs$/.exec(url);
    if (createMatch && method === 'POST' && body) {
      const connId = decodeURIComponent(createMatch[1]!);
      const repo = state.repositories.find((r) => r.connectionId === connId);
      const now = '2026-12-10T10:00:00Z';
      const contract = body['contract'] as JobDto['contract'];
      const name = String(body['name']);
      const created: JobDto = {
        id: name,
        connectionId: connId,
        repositoryId: repo?.repositoryId ?? 'repo-1',
        targetRepo: repo?.name ?? 'org/repo-a',
        name,
        description: String(body['description'] ?? ''),
        status: 'active',
        currentVersion: 1,
        createdAt: now,
        updatedAt: now,
        contract,
        versions: [{
          version: 1,
          savedAt: now,
          note: String(body['versionNote'] ?? 'Initial version'),
          contractSnapshot: contract,
          instructions: String(body['instructions']),
        }],
        executions: [],
      };
      state.jobs = [created, ...state.jobs];
      return Response.json(created, { status: 201 });
    }

    const contractMatch = /^\/api\/connections\/([^/]+)\/jobs\/([^/]+)\/contract$/.exec(url);
    if (contractMatch && method === 'PATCH' && body) {
      await state.pendingSave;
      const connId = decodeURIComponent(contractMatch[1]!);
      const jobId = decodeURIComponent(contractMatch[2]!);
      const existing = state.jobs.find((j) => j.connectionId === connId && j.id === jobId)!;
      const updated: JobDto = {
        ...existing,
        updatedAt: '2026-12-10T10:05:00Z',
        contract: body['contract'] as JobDto['contract'],
      };
      state.jobs = state.jobs.map((j) => (j.connectionId === connId && j.id === jobId ? updated : j));
      return Response.json(updated);
    }

    const versionMatch = /^\/api\/connections\/([^/]+)\/jobs\/([^/]+)\/versions$/.exec(url);
    if (versionMatch && method === 'POST' && body) {
      await state.pendingSave;
      const connId = decodeURIComponent(versionMatch[1]!);
      const jobId = decodeURIComponent(versionMatch[2]!);
      const existing = state.jobs.find((j) => j.connectionId === connId && j.id === jobId)!;
      const nextVersion = existing.currentVersion + 1;
      const updated: JobDto = {
        ...existing,
        currentVersion: nextVersion,
        updatedAt: '2026-12-10T10:06:00Z',
        versions: [
          ...existing.versions,
          {
            version: nextVersion,
            savedAt: '2026-12-10T10:06:00Z',
            note: String(body['note'] ?? ''),
            contractSnapshot: existing.contract,
            instructions: String(body['instructions']),
          },
        ],
      };
      state.jobs = state.jobs.map((j) => (j.connectionId === connId && j.id === jobId ? updated : j));
      return Response.json(updated, { status: 201 });
    }

    const statusMatch = /^\/api\/connections\/([^/]+)\/jobs\/([^/]+)\/status$/.exec(url);
    if (statusMatch && method === 'POST' && body) {
      const connId = decodeURIComponent(statusMatch[1]!);
      const jobId = decodeURIComponent(statusMatch[2]!);
      const existing = state.jobs.find((j) => j.connectionId === connId && j.id === jobId)!;
      const updated: JobDto = {
        ...existing,
        status: body['status'] as JobDto['status'],
        updatedAt: '2026-12-10T10:07:00Z',
      };
      state.jobs = state.jobs.map((j) => (j.connectionId === connId && j.id === jobId ? updated : j));
      return Response.json(updated);
    }

    const deleteMatch = /^\/api\/connections\/([^/]+)\/jobs\/([^/]+)$/.exec(url);
    if (deleteMatch && method === 'DELETE') {
      const connId = decodeURIComponent(deleteMatch[1]!);
      const jobId = decodeURIComponent(deleteMatch[2]!);
      state.jobs = state.jobs.filter((j) => !(j.connectionId === connId && j.id === jobId));
      return Response.json({ deleted: true });
    }

    const runMatch = /^\/api\/connections\/([^/]+)\/jobs\/([^/]+)\/run$/.exec(url);
    if (runMatch && method === 'POST') {
      const connId = decodeURIComponent(runMatch[1]!);
      const jobId = decodeURIComponent(runMatch[2]!);
      const existing = state.jobs.find((j) => j.connectionId === connId && j.id === jobId)!;
      const run = state.onRun
        ? state.onRun(connId, jobId)
        : makeExecution({
          runKey: 'manual-20261210T101000Z-112233',
          number: existing.executions.length + 1,
          version: existing.currentVersion,
          outcome: 'running',
          durationSec: 0,
          credits: null,
          finishedAt: null,
          summary: 'Job execution started.',
        });
      state.jobs = state.jobs.map((j) => (j.connectionId === connId && j.id === jobId ? { ...j, executions: [...j.executions, run] } : j));
      await state.pendingRun;
      return Response.json(run, { status: 202 });
    }

    const draftMatch = /^\/api\/connections\/([^/]+)\/jobs\/([^/]+)\/runs\/([^/]+)\/drafts\/([^/]+)\/(publish|discard)$/.exec(url);
    if (draftMatch && method === 'POST') {
      const connId = decodeURIComponent(draftMatch[1]!);
      const jobId = decodeURIComponent(draftMatch[2]!);
      const runKey = decodeURIComponent(draftMatch[3]!);
      const draftId = decodeURIComponent(draftMatch[4]!);
      const action = draftMatch[5]!;
      const existing = state.jobs.find((j) => j.connectionId === connId && j.id === jobId)!;
      const updated: JobDto = {
        ...existing,
        executions: existing.executions.map((run) => {
          if (run.runKey !== runKey) return run;
          const nextDrafts = run.drafts.map((d) => {
            if (d.id !== draftId) return d;
            return action === 'publish'
              ? {
                ...d,
                status: 'published' as const,
                publishedAt: '2026-12-10T10:12:00Z',
                publishedUrl: 'https://github.com/org/repo-a/issues/142',
                publishedNumber: 142,
              }
              : { ...d, status: 'discarded' as const };
          });
          const pending = nextDrafts.some((d) => d.status === 'pending');
          return {
            ...run,
            drafts: nextDrafts,
            outcome: pending ? 'needs_decision' : 'succeeded',
          };
        }),
      };
      state.jobs = state.jobs.map((j) => (j.connectionId === connId && j.id === jobId ? updated : j));
      return Response.json(updated);
    }

    const driftMatch = /^\/api\/connections\/([^/]+)\/artifacts\/branch\/drift(?:\?(.*))?$/.exec(url);
    if (driftMatch && method === 'GET') {
      const connId = decodeURIComponent(driftMatch[1]!);
      const params = new URLSearchParams(driftMatch[2] ?? '');
      const offset = params.has('offset') ? Number(params.get('offset')) : 0;
      const limit = params.has('limit') ? Number(params.get('limit')) : null;
      if (state.onGetDrift) return Response.json(state.onGetDrift(connId, offset, limit));
      return Response.json(state.driftByConn?.[connId] ?? {
        baseSha: null,
        headSha: null,
        files: [],
        valid: true,
        totalFiles: 0,
        offset: 0,
        limit: 50,
        hasMore: false,
        truncated: false,
        omittedCount: 0,
      });
    }

    const branchActionMatch = /^\/api\/connections\/([^/]+)\/artifacts\/branch\/(initialize|recheck|acknowledge-drift)$/.exec(url);
    if (branchActionMatch && method === 'POST') {
      const connId = decodeURIComponent(branchActionMatch[1]!);
      const action = branchActionMatch[2] as 'initialize' | 'recheck' | 'acknowledge-drift';
      const nextBranch = state.onBranchAction
        ? state.onBranchAction(connId, action)
        : makeRepo({ connectionId: connId }).artifactBranch!;
      state.repositories = state.repositories.map((r) => (r.connectionId === connId ? { ...r, artifactBranch: nextBranch } : r));
      return Response.json(nextBranch);
    }

    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', spy);
  return { spy, calls, writes };
}

beforeEach(async () => {
  await page.viewport(1440, 900);
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  target.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('loads persisted jobs from GET /api/jobs without localStorage, supports Sync, and guides initialization when no branch is ready', async () => {
  const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
  const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

  const uninitializedRepo = makeRepo({
    connectionId: 'conn-init',
    name: 'org/uninit-repo',
    artifactBranch: null,
  });
  const syncedJob: JobDto = {
    ...makeSeededJobs()[1]!,
    id: 'remote-job',
    connectionId: 'conn-init',
    targetRepo: 'org/uninit-repo',
    name: 'remote-job',
    status: 'active',
  };
  const state: MockServerState = {
    jobs: [],
    repositories: [uninitializedRepo],
    onSync: (body) => {
      if (!body?.['connectionId']) {
        state.jobs = [syncedJob];
      }
      return { items: state.jobs, repositories: state.repositories, syncedCount: 1 };
    },
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'Jobs', level: 1 })).toBeVisible();
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();
  expect(calls.some((c) => c.method === 'GET' && c.url === '/api/jobs')).toBe(true);
  expect(getItemSpy).not.toHaveBeenCalled();
  expect(setItemSpy).not.toHaveBeenCalled();

  // Opening New job when no repo branch is ready shows inline Initialize artifact branch guidance and disables Create job.
  await page.getByRole('button', { name: 'Browse starter templates' }).click();
  await expect.element(page.getByText(/A connected GitHub repository with a ready artifact branch is required/i)).toBeVisible();
  await page.getByRole('button', { name: 'Initialize artifact branch' }).nth(1).click();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/connections/conn-init/artifacts/branch/initialize')).toBe(true);
  await expect.element(page.getByRole('button', { name: 'Create job from template' })).toBeEnabled();
  await page.getByRole('tab', { name: /My Jobs/ }).click();

  // Open blank job form, cancel via button and Escape, then trigger Sync (both error and success).
  await page.getByRole('button', { name: 'Create blank job' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'New blank job' }).click();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await expect.element(page.getByText('Select a scheduled job or start from a template')).toBeVisible();

  state.nextError = { pathMatch: '/api/jobs/sync', method: 'POST', status: 502, code: 'PROVIDER_ERROR', title: 'Provider failed' };
  await page.getByRole('button', { name: 'Sync' }).click();
  await expect.element(page.getByText('Provider failed')).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss' }).first().click();

  await page.getByRole('button', { name: 'Sync' }).click();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/jobs/sync')).toBe(true);
  await expect.element(page.getByRole('heading', { name: 'remote-job', level: 2 })).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss' }).click();
});

it('protects instructions typed before a new job has a name, including when switching the register', async () => {
  const { writes } = installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  let unsafe: () => boolean | string = () => false;
  const confirm = vi.fn().mockResolvedValue(false);
  const context = shellContext({ confirm, guardLeave: (check) => { unsafe = check; return () => { unsafe = () => false; }; } });
  app = mount(JobsPage, { target, props, context });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  const instructions = page.getByLabelText(/Session instructions \(Markdown/);
  await instructions.fill('Pending instructions');
  expect(unsafe()).toBe(true);
  const recipe = page.getByRole('button', { name: 'Nightly CI Failure Triage' });
  await recipe.click();
  expect(writes).toEqual([]);
  await expect.element(instructions).toHaveValue('Pending instructions');
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ cancelLabel: 'Keep editing', confirmLabel: 'Replace edits' }));
  const templates = page.getByRole('tab', { name: /Starter Templates/ });
  await templates.click();
  await expect.element(instructions).toHaveValue('Pending instructions');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  await expect.element(instructions).toHaveValue('Pending instructions');
  expect(confirm).toHaveBeenCalledTimes(3);
  confirm.mockResolvedValue(true);
  await recipe.click();
  await expect.element(instructions).toHaveDisplayValue(/^# Nightly CI Failure Triage/);
  expect(writes).toEqual([]);
  await templates.click();
  await expect.element(templates).toHaveAttribute('aria-selected', 'true');
  expect(unsafe()).toBe(false);
});

it('opens on the job in the address, and forgets the address once another job is chosen', async () => {
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  history.replaceState(null, '', '/jobs?job=conn-1%3Apr-digest');
  try {
    app = mount(JobsPage, { target, props, context: shellContext({}) });
    await expect.element(page.getByRole('heading', { name: 'pr-digest' })).toBeVisible();
    await page.getByRole('button', { name: /ci-triage/ }).click();
    await expect.element(page.getByRole('heading', { name: 'ci-triage' })).toBeVisible();
    expect(location.pathname + location.search).toBe('/jobs');
    await unmount(app);
    // The job is gone, so the first one takes its place.
    history.replaceState(null, '', '/jobs?job=conn-1%3Agone');
    app = mount(JobsPage, { target, props, context: shellContext({}) });
    await expect.element(page.getByRole('heading', { name: 'ci-triage' })).toBeVisible();
  } finally {
    history.replaceState(null, '', '/');
  }
});

it('follows Back and Forward to another job in the address', async () => {
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  const url = new SvelteURL('/jobs?job=conn-1%3Apr-digest', location.origin);
  app = mount(JobsPage, { target, props, context: shellContext({ url }) });
  await expect.element(page.getByRole('heading', { name: 'pr-digest' })).toBeVisible();
  url.searchParams.set('job', 'conn-1:ci-triage');
  await expect.element(page.getByRole('heading', { name: 'ci-triage' })).toBeVisible();
  // Without a job in it, the address asks for nothing.
  url.search = '';
  await expect.element(page.getByRole('heading', { name: 'ci-triage' })).toBeVisible();
});

it('shows the job that Back and Forward ask for in place of the templates or a new job', async () => {
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  const url = new SvelteURL('/jobs?job=conn-1%3Apr-digest', location.origin);
  app = mount(JobsPage, { target, props, context: shellContext({ url }) });
  const heading = (name: string) => page.getByRole('heading', { name, exact: true });
  const templates = page.getByRole('tab', { name: /Starter Templates/ });
  await expect.element(heading('pr-digest')).toBeVisible();
  await templates.click();
  await expect.element(heading('pr-digest')).not.toBeInTheDocument();
  // Another part of the address changes nothing.
  url.searchParams.set('repo', 'r1');
  await tick();
  await expect.element(templates).toHaveAttribute('aria-selected', 'true');
  url.searchParams.set('job', 'conn-1:ci-triage');
  await expect.element(heading('ci-triage')).toBeVisible();
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await expect.element(heading('ci-triage')).not.toBeInTheDocument();
  url.searchParams.set('job', 'conn-1:pr-digest');
  await expect.element(heading('pr-digest')).toBeVisible();
  // One that's gone by now asks for nothing.
  url.searchParams.set('job', 'conn-1:gone');
  await tick();
  await expect.element(heading('pr-digest')).toBeVisible();
});

it('shares the repeated-hour preview with the header and pairs both offsets with local time', async () => {
  vi.setSystemTime(new Date('2026-11-01T04:59Z'));
  const job = makeSeededJobs()[0]!;
  job.contract = { ...job.contract, cron: '*/30 1 * * *', timezone: 'America/New_York' };
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const first = 'Sun Nov 1 01:00 New_York (UTC-04:00)';
  const header = page.getByText(/Next fire:/);
  await expect.element(header).toMatchTextContent(`Next fire: ${first}`);
  const next = page.getByRole('list', { name: 'Next scheduled times' });
  const times = next.getByRole('listitem').elements().map((row) => row.querySelector('time')!);
  expect(times.map((time) => time.dateTime)).toEqual([
    '2026-11-01T05:00:00.000Z', '2026-11-01T05:30:00.000Z', '2026-11-01T06:00:00.000Z',
  ]);
  expect(times[0]?.textContent).toMatch(/01:00.*GMT-4/);
  expect(times[2]?.textContent).toMatch(/01:00.*GMT-5/);
  vi.setSystemTime(new Date('2026-11-03T00:00Z'));
  await page.getByRole('searchbox', { name: 'Find timezone' }).fill('York');
  await expect.element(header).toMatchTextContent(`Next fire: ${first}`);
  expect(next.element().querySelector('time')?.dateTime).toBe('2026-11-01T05:00:00.000Z');
  await expect.element(page.getByText(/\+MON/)).toBeVisible();
  await page.getByLabelText('Schedule & timezone').fill('0 9 1 * +MON');
  await expect.element(page.getByRole('button', { name: 'Save contract' })).toBeEnabled();
  await page.getByLabelText('Schedule & timezone').fill('@weekly');
  await expect.element(page.getByRole('button', { name: 'Save contract' })).toBeDisabled();
  await expect.element(page.getByText(/Check cron syntax/)).toBeVisible();
});

it('shows a valid leap day outside the window without reporting a syntax error', async () => {
  vi.setSystemTime(new Date('2026-04-01T00:00Z'));
  const job = makeSeededJobs()[0]!;
  job.contract = { ...job.contract, cron: '0 9 29 2 *', timezone: 'UTC' };
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByText('No scheduled times in the preview window.', { exact: true })).toBeVisible();
  await expect.element(page.getByText(/Check cron syntax/)).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await expect.element(page.getByText(/\+MON/)).toBeVisible();
});

it('identifies an unsupported job timezone without blaming valid cron and lets the owner correct it', async () => {
  const job = makeSeededJobs()[0]!;
  job.contract = { ...job.contract, timezone: 'Mars/Olympus' };
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByText(/Check timezone/)).toBeVisible();
  await expect.element(page.getByText(/Choose a valid timezone/)).toBeVisible();
  await page.getByLabelText('Schedule & timezone').fill('0 8 * * *');
  const save = page.getByRole('button', { name: 'Save contract' });
  await expect.element(save).toBeDisabled();
  expect(page.getByText('Invalid cron').query()).toBeNull();
  await page.getByLabelText('Timezone', { exact: true }).selectOptions('UTC');
  await expect.element(save).toBeEnabled();
  await expect.element(page.getByText(/Next fire:/)).toBeVisible();
});

it('shows an unavailable comparison rather than a blank instruction diff', async () => {
  const job = makeSeededJobs()[0]!;
  job.versions[0]!.instructions = 'x\n'.repeat(2001);
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: /Diff v1 → v2/ }).click();
  await expect.element(page.getByRole('region', { name: 'Instruction line diff' }))
    .toHaveTextContent('Too large to compare');
});

it('filters the run ledger independently from the pinned output and keeps zero different from missing cost', async () => {
  const job = makeSeededJobs()[0]!;
  job.executions.push(makeExecution({ number: 3, credits: null, model: '', runKey: 'manual-3' }));
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const tab = page.getByRole('tab', { name: /Instructions/ });
  await expect.element(tab).toBeVisible();
  (tab.element() as HTMLElement).focus();
  await userEvent.keyboard('{End}');
  const ledger = page.getByRole('region', { name: 'Execution ledger' });
  const row = (number: number) => ledger.getByRole('button', { name: new RegExp(`Execution #${number}`) });
  await expect.element(row(3)).toMatchTextContent('unmeasured');
  await ledger.getByRole('button', { name: 'Pending' }).click();
  await expect.element(row(3)).not.toBeInTheDocument();
  await expect.element(row(2)).toMatchTextContent('1.5 cr');
  await row(2).click();
  await ledger.getByRole('button', { name: 'Failed', exact: true }).click();
  await expect.element(row(2)).not.toBeInTheDocument();
  await expect.element(row(1)).toMatchTextContent('0 cr');
  const pinned = page.getByRole('region', { name: 'Pinned output' });
  await expect.element(pinned.getByText('Execution #2')).toBeVisible();
  await ledger.getByRole('button', { name: 'All', exact: true }).click();
  await expect.element(row(2)).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('tab', { name: 'Last Run', exact: true }).click();
  await expect.element(page.getByRole('region', { name: 'Latest execution' })).toMatchTextContent('Auto · unmeasured');
});

it('keeps pinned evidence independent of the latest job and draft', async () => {
  await page.viewport(1440, 900);
  const job = makeSeededJobs()[0]!;
  job.executions = [
    { ...job.executions[1]!, number: 28 },
    makeExecution({ number: 42, runKey: 'manual-42', summary: 'Newest result', credits: null }),
  ];
  const { calls } = installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const instructions = page.getByLabelText('Session instructions in Markdown');
  await instructions.fill('Uncommitted instructions');
  const register = page.getByRole('separator', { name: 'Job register width' });
  const contract = page.getByRole('separator', { name: 'Execution contract width' });
  const output = page.getByRole('separator', { name: 'Output height' });
  for (const divider of [register, contract, output]) {
    const width = Number(divider.element().getAttribute('aria-valuenow'));
    const edge = divider.element().getBoundingClientRect();
    (divider.element() as HTMLElement).focus();
    await userEvent.keyboard(divider === output ? '{ArrowUp}' : '{ArrowRight}');
    await expect.element(divider).toHaveAttribute('aria-valuenow', String(width + 8));
    const resized = divider.element().getBoundingClientRect();
    expect(divider === output ? edge.top - resized.top : resized.left - edge.left,
      divider.element().getAttribute('aria-label')!).toBeCloseTo(8, 0);
  }
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await expect.element(instructions).toHaveValue('Uncommitted instructions');
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  await page.getByRole('button', { name: /Execution #28/ }).click();
  const pinned = page.getByRole('region', { name: 'Pinned output' });
  await expect.element(pinned.getByText('Execution #28')).toBeVisible();
  await page.getByRole('tab', { name: 'Last Run', exact: true }).click();
  const last = page.getByRole('region', { name: 'Latest execution' });
  await expect.element(last.getByText('Execution #42')).toBeVisible();
  await pinned.getByRole('button', { name: 'Compare with latest' }).click();
  const compare = pinned.getByRole('region', { name: 'Execution comparison' });
  expect(compare.element().textContent).toMatch(/Execution #28.*v2.*main.*Execution #42.*v1.*unmeasured/s);
  expect(compare.element().textContent).toContain('truncated');
  expect(compare.element().querySelector('script')).toBeNull();
  expect(compare.element().querySelectorAll('button')).toHaveLength(0);
  job.executions[1]!.summary = 'Later status';
  job.executions.push(makeExecution({ number: 43, runKey: 'manual-43' }));
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(last.getByText('Execution #43')).toBeVisible();
  expect(compare.element().textContent).toContain('Execution #42');
  expect(compare.element().textContent).toContain('Newest result');
  expect(compare.element().textContent).not.toMatch(/Execution #43|Later status/);
  await pinned.getByRole('button', { name: 'Update comparison' }).click();
  expect(compare.element().textContent).toMatch(/Execution #28.*Execution #43/s);
  expect(compare.element().textContent).not.toContain('Execution #42');
  await expect.element(pinned.getByText('Pinned #28')).toBeVisible();
  expect(page.getByRole('separator').elements()).toHaveLength(3);
  await pinned.getByRole('button', { name: 'Publish to GitHub' }).first().click();
  expect(calls.filter((c) => c.url.includes('/drafts/draft-1/publish')).map((c) => c.url)).toEqual([
    expect.stringContaining(job.executions[0]!.runKey),
  ]);
  await page.getByRole('tab', { name: /Instructions/ }).click();
  await expect.element(instructions).toHaveValue('Uncommitted instructions');
  await pinned.getByRole('button', { name: 'Follow latest' }).click();
  await expect.element(compare).not.toBeInTheDocument();
  await expect.element(pinned.getByText('Execution #43')).toBeVisible();
  await page.viewport(1080, 720);
  target.style.width = '838px';
  target.style.marginTop = '57px';
  await expect.poll(() => pinned.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(720);
  await page.viewport(616, 720);
  target.style.width = '600px';
  await expect.element(register).not.toBeInTheDocument();
  await expect.element(contract).not.toBeInTheDocument();
  await expect.element(pinned.getByText('Execution #43')).toBeVisible();
  await expect.element(instructions).toHaveValue('Uncommitted instructions');
});

it.each([
  ['', 'Output unavailable'],
  ['row\n'.repeat(2_001), 'Output too large'],
  ['x'.repeat(65_537), 'Output too large'],
])('explains unavailable or oversized evidence without changing the job pin (%#)', async (output, reason) => {
  const job = makeSeededJobs()[0]!;
  job.executions = [makeExecution({ number: 1, summary: 'Previous check' }),
    makeExecution({ number: 2, runKey: 'second', summary: '', output: { reportMarkdown: output, truncated: false } })];
  const { writes } = installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  await page.getByRole('button', { name: /Execution #1,/ }).click();
  await page.getByRole('button', { name: 'Compare with latest' }).click();
  const compare = page.getByRole('region', { name: 'Execution comparison' });
  await expect.element(compare).toMatchTextContent(reason);
  await page.getByRole('button', { name: 'Close comparison' }).click();
  await expect.element(compare).not.toBeInTheDocument();
  await expect.element(page.getByText('Pinned #1')).toBeVisible();
  expect(writes).toEqual([]);
});

it('does not overlap polls or retain compared output when the job repository becomes unavailable', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const job = makeSeededJobs()[0]!;
  job.executions[1]!.outcome = 'running';
  const state: MockServerState = { jobs: [job], repositories: [makeRepo()] };
  const { calls } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  await page.getByRole('button', { name: /Execution #1,/ }).click();
  await page.getByRole('button', { name: 'Compare with latest' }).click();
  const delayed = Promise.withResolvers<Response>();
  state.nextList = delayed.promise;
  const reads = () => calls.filter(({ url }) => url === '/api/jobs').length;
  const initial = reads();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(reads()).toBe(initial + 1);
  delayed.resolve(new Response(null, { status: 503 }));
  await expect.element(page.getByRole('region', { name: 'Execution comparison' })).not.toBeInTheDocument();
  state.repositories = [];
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(page.getByRole('button', { name: 'Compare with latest' })).not.toBeInTheDocument();
  await expect.element(page.getByText('Pinned #1')).toBeVisible();
});

it('keeps output controls on refresh but resets them for the same job and execution number in another repository', async () => {
  const job = makeSeededJobs()[1]!;
  job.executions = [makeExecution({ summary: 'Initial report.' })];
  const repo = makeRepo({ connectionId: 'conn-2', repositoryId: 'repo-2', name: 'org/repo-b' });
  const other = {
    ...job, connectionId: repo.connectionId, repositoryId: repo.repositoryId, targetRepo: repo.name,
    executions: [makeExecution({ summary: 'Separate result.' })],
  };
  installMockApi({ jobs: [job, other], repositories: [makeRepo(), repo] });
  app = mount(JobsPage, { target, props });
  const pinned = page.getByRole('region', { name: 'Pinned output' });
  const search = pinned.getByRole('searchbox', { name: 'Search output' });
  const follow = pinned.getByRole('button', { name: 'Auto-follow' });
  await search.fill('report');
  await follow.click();
  job.updatedAt = '2026-12-15T10:00:00Z';
  job.executions[0]!.summary = 'Updated report.';
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(pinned).toMatchTextContent('Updated report.');
  await expect.element(search).toHaveValue('report');
  await expect.element(follow).toHaveAttribute('aria-pressed', 'true');

  await page.getByRole('button', { name: /pr-digest.*org\/repo-b/ }).click();
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-b');
  await expect.element(search).toHaveValue('');
  await expect.element(follow).toHaveAttribute('aria-pressed', 'false');
  await expect.element(pinned.getByText('Separate result.')).toBeVisible();
});

it('rechecks a staged discard when the selected draft changes during CSRF', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const jobs = makeSeededJobs();
  jobs[1]!.executions.push(makeExecution({ outcome: 'running' }));
  const state: MockServerState = { jobs, repositories: [makeRepo()] };
  const { calls, writes } = installMockApi(state);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: async () => true }) });
  const discard = page.getByRole('button', { name: 'Discard', exact: true }).first();
  await expect.element(discard).toBeEnabled();
  const csrf = Promise.withResolvers<void>();
  state.pendingCsrf = csrf.promise;
  const baseline = calls.length;
  await discard.click();
  await vi.waitFor(() => expect(calls.slice(baseline).some(({ url }) => url === '/api/auth/csrf')).toBe(true));
  jobs[0]!.executions[1]!.drafts[0]!.title = 'Changed draft';
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(page.getByText('Changed draft', { exact: true })).toBeVisible();
  csrf.resolve();
  await expect.element(discard).toBeEnabled();
  expect(writes).toEqual([]);
  expect(target.textContent).not.toContain('Draft discarded.');
});

it('rejects delayed discard across identical jobs but retains the reviewed pinned execution on refresh', async () => {
  const job = makeSeededJobs()[0]!;
  job.executions = [{ ...job.executions[1]!, number: 28, runKey: 'manual-28' }, makeExecution({ number: 42, runKey: 'manual-42' })];
  const other = { ...structuredClone(job), connectionId: 'conn-2', repositoryId: 'repo-2', targetRepo: 'org/repo-b' };
  const { writes } = installMockApi({ jobs: [job, other], repositories: [makeRepo(), makeRepo({
    connectionId: other.connectionId, repositoryId: other.repositoryId, name: other.targetRepo,
  })] });
  const stale = Promise.withResolvers<boolean>(), current = Promise.withResolvers<boolean>();
  const ask = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValueOnce(false).mockReturnValueOnce(current.promise);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const discard = page.getByRole('button', { name: 'Discard', exact: true }).first();
  const pin = async () => {
    await page.getByRole('tab', { name: 'Last job runs' }).click();
    await page.getByRole('button', { name: /Execution #28/ }).click();
  };
  await pin();
  const comparison = page.getByRole('region', { name: 'Execution comparison' });
  await page.getByRole('button', { name: 'Compare with latest' }).click();
  await expect.element(comparison).toBeVisible();
  await discard.click();
  expect(ask).toHaveBeenCalledOnce();
  expect(ask.mock.calls[0]![0].message).toMatch(/Timeout in e2e suite.*org\/repo-a.*#28/s);
  await page.getByRole('button', { name: /ci-triage.*org\/repo-b/ }).click();
  await pin();
  await expect.element(comparison).not.toBeInTheDocument();
  stale.resolve(true);
  await new Promise(requestAnimationFrame);
  await discard.click();
  expect(writes).toEqual([]);
  await discard.click();
  other.executions.push(makeExecution({ number: 43, runKey: 'manual-43' }));
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(page.getByText(/Synced 2 repositories from GitHub/)).toBeVisible();
  await expect.element(page.getByText('Pinned #28')).toBeVisible();
  writes.length = 0;
  current.resolve(true);
  await expect.poll(() => writes).toEqual(['POST /api/connections/conn-2/jobs/ci-triage/runs/manual-28/drafts/draft-1/discard']);
});

it('renders Run Output (sanitized markdown, contextSummary, externalRef links) and resolves drafts via backend APIs', async () => {
  const seeded = makeSeededJobs();
  seeded[0]!.executions.push(makeExecution({
    runKey: 'sched-20261210T0730Z',
    number: 3,
    trigger: 'schedule',
    scheduledSlot: '2026-12-10T07:30:00Z',
    startedAt: '2026-12-10T07:30:00Z',
    durationSec: 45,
    credits: 0.5,
    version: 2,
    outcome: 'succeeded',
    summary: 'Clean report.',
    output: {
      reportMarkdown: '### Clean\n\nAll workflows passed.',
      truncated: false,
    },
    drafts: [],
  }));
  const state: MockServerState = {
    jobs: seeded,
    repositories: [makeRepo()],
  };
  const { calls } = installMockApi(state);

  const confirm = vi.fn().mockResolvedValue(true);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm }) });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();

  // Inspect Execution #1 (failed)
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  await page.getByRole('button', { name: /Execution #1/ }).click();
  await expect.element(page.getByText(/Runner offline/i)).toBeVisible();
  await expect.element(page.getByText(/Runner heartbeat missed/i)).toBeVisible();

  // Inspect Execution #3 (report-only, non-truncated markdown, no drafts)
  await page.getByRole('button', { name: /Execution #3/ }).click();
  await expect.element(page.getByText('All workflows passed.')).toBeVisible();
  const output = page.getByRole('searchbox', { name: 'Search output' });
  await output.fill('clean report');
  expect(target.querySelector('.report mark')?.textContent).toBe('Clean report');
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  await page.getByRole('button', { name: 'Copy output' }).click();
  expect(write).toHaveBeenLastCalledWith('Clean report.\n\n### Clean\n\nAll workflows passed.');

  // Inspect Execution #2 (needs_decision) with markdown report, contextSummary, externalRef, and drafts
  await page.getByRole('button', { name: /Execution #2/ }).click();
  await expect.element(page.getByText('Failure Summary')).toBeVisible();
  await output.fill('flakes');
  expect(target.querySelector('.report mark')?.textContent).toBe('flakes');
  await page.getByRole('button', { name: 'Copy output' }).click();
  expect(write.mock.calls.at(-1)?.[0]).toContain('Failure Summary');
  write.mockRestore();
  await output.fill('');
  await page.getByRole('button', { name: 'Auto-follow' }).click();
  await expect.element(page.getByRole('button', { name: 'Auto-follow' })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByText(/12 open PRs, 3 failed workflow runs on main/)).toBeVisible();
  await expect.element(page.getByRole('link', { name: /PR #91/ })).toBeVisible();
  await expect.element(page.getByRole('link', { name: /Issue #88/ })).toBeVisible();
  await expect.element(page.getByText(/truncated/i)).toBeVisible();
  // Ensure script tag from reportMarkdown was stripped by DOMPurify
  expect(target.querySelector('script')).toBeNull();

  // Publish draft-1 and discard draft-2 via backend endpoints
  await page.getByRole('button', { name: 'Publish to GitHub' }).first().click();
  expect(calls.some((c) => c.method === 'POST' && c.url.includes('/drafts/draft-1/publish'))).toBe(true);
  await expect.element(page.getByRole('link', { name: /Issue #142/ })).toBeVisible();
  expect(confirm).not.toHaveBeenCalled();

  await page.getByRole('button', { name: 'Discard' }).first().click();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ tone: 'danger', cancelLabel: 'Keep draft' }));
  expect(calls.some((c) => c.method === 'POST' && c.url.includes('/drafts/draft-2/discard'))).toBe(true);
  await expect.element(page.getByText('Draft discarded.')).toBeVisible();
});

it('keeps targetRepo read-only, saves contract via PATCH, versions via POST, pauses, filters, creates, and deletes jobs', async () => {
  const state: MockServerState = {
    jobs: makeSeededJobs(),
    repositories: [makeRepo()],
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();

  // targetRepo is read-only (displayed as text, not an editable select)
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-a');

  // Edit contract fields and save via PATCH .../contract
  await page.getByRole('button', { name: 'Weekdays 09:00' }).click();
  await expect.element(page.getByLabelText('Schedule & timezone')).toHaveValue('0 9 * * 1-5');
  await page.getByRole('searchbox', { name: 'Find timezone' }).fill('Bucharest');
  await page.getByLabelText('Timezone').selectOptions('Europe/Bucharest');
  const next = page.getByRole('list', { name: 'Next scheduled times' });
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const rows = next.getByRole('listitem').elements();
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    const times = [...row.querySelectorAll('time')];
    expect(times).toHaveLength(local === 'Europe/Bucharest' ? 1 : 2);
    expect(new Set(times.map((time) => time.dateTime)).size).toBe(1);
    expect(times[0]?.textContent).toMatch(/09:00.*GMT\+[23]/);
  }
  expect(next.element().textContent).toContain('Europe/Bucharest');
  expect(next.element().textContent).toContain(local);
  await expect.element(page.getByLabelText('Timezone')).toHaveValue('Europe/Bucharest');
  await page.getByLabelText('Model & reasoning effort').selectOptions('claude-haiku-4.5');
  await page.getByLabelText('Target branch').fill('release');
  await page.getByRole('button', { name: 'Daily 08:00' }).click();
  await page.getByRole('button', { name: 'High' }).click();
  await page.getByRole('group', { name: 'Execution runtime' }).getByRole('button', { name: 'GitHub' }).click();
  await expect.element(page.getByText(/You choose which issues to publish/)).toBeVisible();
  await page.getByRole('button', { name: 'Draft PR', exact: true }).click();
  await expect.element(page.getByText(/GitHub-managed creates a tracking issue with your instructions/)).toBeVisible();
  await page.getByRole('button', { name: 'Save contract' }).click();

  const patchCall = calls.find((c) => c.method === 'PATCH' && c.url === '/api/connections/conn-1/jobs/ci-triage/contract');
  expect(patchCall).toBeDefined();
  expect(patchCall?.body?.['expectedUpdatedAt']).toBe('2026-12-08T07:00:00Z');
  expect((patchCall?.body?.['contract'] as Record<string, unknown>)?.['targetBranch']).toBe('release');
  await expect.element(page.getByText('Saved execution contract for ci-triage.')).toBeVisible();

  // Revert contract, switch to Factory runtime, and surface JOB_CHANGED conflict notice cleanly
  await page.getByRole('button', { name: 'Low' }).click();
  await page.getByRole('button', { name: 'Revert' }).click();
  await expect.element(page.getByText('Reverted unsaved contract changes.')).toBeVisible();

  await page.getByRole('button', { name: 'Factory', exact: true }).click();
  state.nextError = { pathMatch: '/contract', method: 'PATCH', status: 409, code: 'JOB_CHANGED', title: 'Job has changed' };
  await page.getByRole('button', { name: 'Save contract' }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  await expect.element(page.getByText(/Click Sync to load the latest version/i)).toBeVisible();

  // Edit instructions, discard temp edit, save as v3 via POST .../versions, and inspect diff
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await expect.element(page.getByText(/Viewing historical version v1/i)).toBeVisible();
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  const editor = page.getByLabelText('Session instructions in Markdown');
  await editor.fill('# Temp');
  await page.getByRole('button', { name: 'Discard edits' }).click();
  await editor.fill('# Updated CI Triage\n\nCheck release workflows.');
  await page.getByLabelText('Version change note').fill('');
  await editor.click();
  await userEvent.keyboard('{Control>}s{/Control}');
  const verCall = calls.find((c) => c.method === 'POST' && c.url === '/api/connections/conn-1/jobs/ci-triage/versions');
  expect(verCall?.body?.['expectedVersion']).toBe(2);
  await expect.element(page.getByText('Saved ci-triage instructions as v3.')).toBeVisible();

  await editor.fill('# Updated CI Triage\n\nCheck release workflows.\n\nAdd retry note.');
  await page.getByLabelText('Version change note').fill('Add retry note');
  await page.getByRole('button', { name: 'Save as v4' }).click();
  await expect.element(page.getByText('Saved ci-triage instructions as v4.')).toBeVisible();

  await page.getByRole('tab', { name: /Diff v3 → v4/ }).click();
  await expect.element(page.getByRole('region', { name: 'Instruction line diff' })).toBeVisible();
  await page.getByLabelText('Compare against:').selectOptions('1');
  await expect.element(page.getByRole('tab', { name: /Diff v1 → v4/ })).toBeVisible();
  await page.getByRole('tab', { name: /Instructions \(v4\)/ }).click();

  // Invalid cron in contract editor shows inline error
  await page.getByLabelText('Schedule & timezone').fill('bad');
  await expect.element(page.getByText('Invalid cron')).toBeVisible();
  await page.getByRole('button', { name: 'Revert' }).click();

  // Expand / collapse studio, Escape no-op & non-Escape key, Pause / Resume via POST .../status
  await page.getByRole('button', { name: 'Expand' }).click();
  await expect.element(page.getByRole('button', { name: 'Show contract' })).toBeVisible();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await expect.element(page.getByRole('button', { name: 'Expand' })).toBeVisible();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));

  await page.getByRole('button', { name: 'Pause' }).click();
  expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/status') && c.body?.['status'] === 'paused')).toBe(true);
  await page.getByRole('button', { name: 'Resume' }).click();
  expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/status') && c.body?.['status'] === 'active')).toBe(true);

  // Filter register statuses across all modes & clear empty filter
  await page.getByLabelText('Status filter').selectOptions('decision');
  await page.getByLabelText('Status filter').selectOptions('failed');
  await page.getByLabelText('Status filter').selectOptions('paused');
  await page.getByLabelText('Status filter').selectOptions('active');
  await page.getByLabelText('Filter jobs').fill('no-such-job');
  await expect.element(page.getByText('No jobs match this filter')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();

  // Select second job (0 executions) and inspect Output tab empty state
  await page.getByRole('button', { name: /pr-digest/ }).click();
  await expect.element(page.getByRole('heading', { name: 'pr-digest', level: 2 })).toBeVisible();
  await page.getByRole('tab', { name: 'Last Run', exact: true }).click();
  await expect.element(page.getByText('No run output yet')).toBeVisible();

  // Create a new blank job with validation, duplicate check, API error, and empty branch/instructions fallback
  await page.getByRole('button', { name: 'New job' }).click();
  await page.getByLabelText('Short description').fill('Sweep security findings nightly');
  await page.getByLabelText('New job timezone').selectOptions('Europe/Bucharest');
  await page.getByLabelText('Model & reasoning effort').selectOptions('claude-haiku-4.5');
  await page.getByLabelText('New job reasoning effort').selectOptions('low');
  await page.getByLabelText('Job name').fill('!!!');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByText(/Enter a job name/i)).toBeVisible();

  await page.getByLabelText('Job name').fill('ci-triage');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByText(/already exists/i)).toBeVisible();

  await page.getByLabelText('Job name').fill('security-sweep');
  await page.getByLabelText(/Schedule \(5-field cron\)/).fill('bad cron');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();

  await page.getByRole('button', { name: 'Daily 08:00' }).click();
  await page.getByLabelText('New job target branch').fill('');
  await page.getByLabelText(/Session instructions \(Markdown · saved as v1\)/).fill('');
  await page.getByRole('button', { name: 'Factory-managed' }).click();
  await page.getByRole('button', { name: 'Report only' }).click();
  state.nextError = { pathMatch: '/jobs', method: 'POST', status: 409, code: 'JOB_NAME_TAKEN', title: 'Taken' };
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByText(/already exists on this repository/i)).toBeVisible();

  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByRole('heading', { name: 'security-sweep', level: 2 })).toBeVisible();

  // Delete via two-step confirm (Cancel, Escape, then Confirm delete)
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Delete' }).click();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/connections/conn-1/jobs/security-sweep')).toBe(true);
  await expect.element(page.getByText('Deleted job security-sweep.')).toBeVisible();

  // The dedicated Starter Templates preview has its own explicit creation actions.
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: /Weekly Dependency & CVE Audit/ }).click();
  await expect.element(page.getByRole('region', { name: 'Job inspector' }).getByText('GitHub-managed', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Daily PR & Review Digest/ }).click();
  await page.getByRole('button', { name: 'Use this template' }).click();
  await expect.element(page.getByRole('heading', { name: 'daily-pr-digest', level: 2 })).toBeVisible();
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: 'Create job from template' }).click();
  await expect.element(page.getByRole('heading', { name: 'daily-pr-digest-2', level: 2 })).toBeVisible();
});

it('keeps a historical draft and pinned execution across one slow running-job refresh', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const job = makeSeededJobs()[0]!;
  job.executions.push(makeExecution({ number: 3, outcome: 'running', finishedAt: null }));
  const { calls, spy } = installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  await page.getByRole('button', { name: /Execution #1/ }).click();
  await page.getByRole('tab', { name: 'Instructions (v2)' }).click();
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  const editor = page.getByLabelText('Session instructions in Markdown');
  const note = page.getByLabelText('Version change note');
  await editor.fill('Changes from v1');
  await note.fill('Keep my explanation');
  const catalogPosts = () => calls.filter(({ method, url }) => method === 'POST' && url.endsWith('/catalog')).length;
  expect(catalogPosts()).toBe(1);
  const poll = Promise.withResolvers<void>();
  const fetch = spy.getMockImplementation()!;
  let reads = 0;
  spy.mockImplementation(async (input, init) => {
    if (input === '/api/jobs') { reads++; await poll.promise; }
    return fetch(input, init);
  });
  await vi.advanceTimersByTimeAsync(10_000);
  job.updatedAt = '2026-12-15T10:00:00Z';
  job.currentVersion = 3;
  job.versions.push({ ...job.versions[1]!, version: 3, instructions: 'Published by a different editor' });
  poll.resolve();
  await expect.element(page.getByRole('tab', { name: 'Instructions (v3)' })).toBeVisible();
  await expect.element(page.getByRole('region', { name: 'Pinned output' }).getByText('Execution #1')).toBeVisible();
  await expect.element(page.getByText(/Viewing historical version v1/)).toBeVisible();
  await expect.element(editor).toHaveValue('Changes from v1');
  await expect.element(note).toHaveValue('Keep my explanation');
  expect(catalogPosts()).toBe(1);
  expect(reads).toBe(1);
});

it('supersedes an older running-job poll when Sync commits a newer snapshot', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const job = makeSeededJobs()[0]!;
  job.executions.push(makeExecution({ number: 3, outcome: 'running', finishedAt: null }));
  const state = { jobs: [job], repositories: [makeRepo()] };
  const { spy } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: job.name, level: 2 })).toBeVisible();
  const poll = Promise.withResolvers<Response>();
  const fetch = spy.getMockImplementation()!;
  let signal: AbortSignal | null | undefined;
  spy.mockImplementation(async (input, init) => {
    if (input !== '/api/jobs') return fetch(input, init);
    signal = init?.signal;
    return poll.promise;
  });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(signal?.aborted).toBe(false);
  const next = makeSeededJobs()[1]!;
  next.executions = [makeExecution({ outcome: 'running', finishedAt: null })];
  state.jobs = [next];
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  const heading = page.getByRole('heading', { name: 'pr-digest', level: 2 });
  await expect.element(heading).toBeVisible();
  poll.resolve(Response.json({ items: [job], repositories: state.repositories }));
  await vi.advanceTimersByTimeAsync(0);
  expect(signal?.aborted).toBe(true);
  await expect.element(heading).toBeVisible();
});

it('retires the running job and its editor if a poll loses authorization', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const job = makeSeededJobs()[0]!;
  job.executions.push(makeExecution({ number: 3, outcome: 'running', finishedAt: null }));
  const state: MockServerState = { jobs: [job], repositories: [makeRepo()] };
  const { calls } = installMockApi(state);
  const context = shellContext({});
  app = mount(JobsPage, { target, props, context });
  const editor = page.getByLabelText('Session instructions in Markdown');
  await editor.fill('Pending changes');
  state.nextError = { pathMatch: '/api/jobs', method: 'GET', status: 401, code: 'AUTH_REQUIRED', title: 'Signed out' };
  await vi.advanceTimersByTimeAsync(10_000);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/sign-in and repository access/);
  expect(editor.elements()).toHaveLength(0);
  expect(page.getByText('No scheduled jobs yet').elements()).toHaveLength(0);
  expect(calls.filter(({ url }) => url === '/api/jobs')).toHaveLength(2);
  await page.getByRole('button', { name: 'Retry jobs' }).click();
  await expect.element(editor).toHaveValue(job.versions[1]!.instructions);
  expect(calls.filter(({ url }) => url === '/api/jobs').map(({ method }) => method)).toEqual(['GET', 'GET', 'GET']);
});

it('run now never submits a draft or historical version', async () => {
  const job = makeSeededJobs()[0]!;
  job.contract = { ...job.contract, runtime: 'github_managed', outputPolicy: 'draft_pr', skills: [], mcpServers: [] };
  const { writes } = installMockApi({ jobs: [job], repositories: [makeRepo()] });
  const ask = vi.fn<(_request: ConfirmRequest) => Promise<boolean>>().mockResolvedValue(false);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const branch = page.getByLabelText('Target branch');
  const note = page.getByLabelText('Version change note');
  const editor = page.getByLabelText('Session instructions in Markdown');

  await branch.fill('local-only');
  await run.click();
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Run saved job', cancelLabel: 'Keep editing' }));
  const prompt = ask.mock.calls[0]![0];
  const copy = `${prompt.message} ${prompt.detail}`;
  for (const fact of ['ci-triage', 'org/repo-a', 'main', 'v2', 'GitHub-managed', 'Draft PR', 'tracking issue', 'Copilot']) {
    expect(copy).toContain(fact);
  }
  expect(copy).toMatch(/last observed/i);
  expect(copy).not.toMatch(/local-only/);
  await expect.element(branch).toHaveValue('local-only');
  await branch.fill('main');
  await note.fill('Local note');
  await run.click();
  expect(ask).toHaveBeenCalledTimes(2);
  await expect.element(note).toHaveValue('Local note');
  await note.fill('');
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await run.click();
  expect(ask).toHaveBeenCalledTimes(3);
  expect(ask.mock.calls[2]![0].message).toContain('v2');
  await expect.element(page.getByText(/Viewing historical version v1/)).toBeVisible();
  expect(writes).toEqual([]);

  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await editor.fill('Local edit');
  const pending = Promise.withResolvers<boolean>();
  ask.mockReturnValueOnce(pending.promise);
  await run.click();
  expect(ask).toHaveBeenCalledTimes(4);
  job.currentVersion = 3;
  job.versions.push({ ...job.versions[1]!, version: 3, contractSnapshot: job.contract });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(page.getByText(/Viewing historical version v2/)).toBeVisible();
  expect(writes.splice(0)).toEqual(['POST /api/jobs/sync']);
  pending.resolve(true);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
  expect(writes).toEqual([]);

  ask.mockResolvedValueOnce(true);
  await run.click();
  await expect.element(page.getByText('Started run #3 for ci-triage.')).toBeVisible();
  expect(ask.mock.calls[4]![0].message).toContain('v3');
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs/ci-triage/run']);
  await expect.element(editor).toHaveValue('Local edit');
  await expect.element(page.getByText(/Viewing historical version v2/)).toBeVisible();
});

it('keeps the studio open on Escape, restores focus and never transfers consent across jobs or access loss', async () => {
  const previous = location.href, title = document.title, entry = history.state;
  const access = Promise.withResolvers<Response>();
  const state: MockServerState = { jobs: makeSeededJobs().reverse(), repositories: [makeRepo()] };
  const { spy, writes } = installMockApi(state);
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/connections') return Response.json({ items: [{
      id: 'conn-1', repoId: 'repo-1', name: 'org/repo-a', repositoryUrl: 'https://github.com/org/repo-a',
      provider: 'github', host: 'github.com', accountLabel: 'owner', state: 'connected', access: 'checked',
    }] });
    if (url === '/api/access-checks') return access.promise;
    return spy(url, init);
  });
  history.replaceState(null, '', '/jobs');
  try {
    app = mount(Portal, { target });
    const btn = (name: string) => page.getByRole('button', { name, exact: true });
    const run = btn('Run now');
    const note = page.getByLabelText('Version change note');
    const prompt = page.getByRole('dialog', { name: 'Run the saved job?' });
    await btn('Expand').click();
    await note.fill('Unsaved');
    await run.click();
    await expect.element(btn('Keep editing')).toHaveFocus();
    await expect.element(prompt).toMatchTextContent(/Report only.*saves the report/s);
    await userEvent.keyboard('{Escape}');
    await expect.element(run).toHaveFocus();
    await expect.element(btn('Show contract')).toBeVisible();
    await run.click();
    await btn('Keep editing').click();
    await expect.element(run).toHaveFocus();
    await expect.element(note).toHaveValue('Unsaved');
    const competing = run.element() as HTMLButtonElement;
    await run.click();
    competing.click();
    await expect.element(prompt).toBeVisible();
    expect(writes).toEqual([]);
    for (const [width, height, zoom] of [[1440, 900, 1], [1080, 720, 1], [616, 720, 1], [390, 844, 1], [320, 640, 1], [1080, 720, 2]] as const) {
      await page.viewport(width, height);
      target.style.zoom = String(zoom);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
      expect(prompt.element().scrollWidth).toBeLessThanOrEqual(prompt.element().clientWidth);
    }
    target.style.zoom = '';
    await btn('Run saved job').click();
    await expect.element(run).toBeDisabled();
    await expect.element(page.getByRole('heading', { name: 'pr-digest' })).toHaveFocus();
    await expect.element(note).toHaveValue('Unsaved');
    expect(writes).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
    await page.getByRole('button', { name: /ci-triage/ }).click();
    await note.fill('Pending');
    const editor = note.element();
    await run.click();
    state.jobs = []; state.repositories = [];
    access.resolve(Response.json({ items: [] }));
    await expect.poll(() => editor.isConnected).toBe(false);
    await btn('Run saved job').click();
    await expect.element(prompt).not.toBeInTheDocument();
    expect(writes).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
  } finally {
    if (app) await unmount(app);
    app = undefined;
    history.replaceState(entry, '', previous);
    document.title = title;
  }
});

it('keeps polling during review and rechecks the saved contract after fetching CSRF', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const jobs = makeSeededJobs();
  const job = jobs[0]!;
  job.contract = { ...job.contract, runtime: 'factory_managed', skills: [], mcpServers: [] };
  jobs[1]!.executions.push(makeExecution({ outcome: 'running' }));
  const state: MockServerState = { jobs, repositories: [makeRepo()] };
  const { writes } = installMockApi(state);
  const prompt = Promise.withResolvers<boolean>();
  const ask = vi.fn<(_request: ConfirmRequest) => Promise<boolean>>().mockReturnValueOnce(prompt.promise).mockResolvedValue(true);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const note = page.getByLabelText('Version change note');
  const branch = page.getByLabelText('Target branch');
  await note.fill('Pending');
  await run.click();
  expect(ask.mock.calls[0]![0].detail).toMatch(/choose which issues to publish/i);
  job.updatedAt = '2026-12-10T12:00:00Z';
  job.contract.targetBranch = 'release';
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(branch).toHaveValue('release');
  prompt.resolve(true);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
  expect(writes).toEqual([]);

  const csrf = Promise.withResolvers<void>();
  state.pendingCsrf = csrf.promise;
  await run.click();
  await expect.element(run).toBeDisabled();
  job.updatedAt = '2026-12-10T13:00:00Z';
  job.contract.targetBranch = 'candidate';
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(branch).toHaveValue('candidate');
  csrf.resolve();
  await expect.element(page.getByRole('button', { name: 'Pause', exact: true })).toBeEnabled();
  expect(writes).toEqual([]);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
  await expect.element(note).toHaveValue('Pending');
});

it('requires review if an edit appears during a clean launch and never treats missing confirmation as consent', async () => {
  const state: MockServerState = { jobs: [makeSeededJobs()[1]!], repositories: [makeRepo()] };
  const { writes } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const branch = page.getByLabelText('Target branch');
  await expect.element(run).toBeEnabled();
  const pending = Promise.withResolvers<void>();
  state.pendingCsrf = pending.promise;
  await run.click();
  await branch.fill('local');
  expect(writes).toEqual([]);
  pending.resolve();
  await expect.element(page.getByRole('button', { name: 'Resume', exact: true })).toBeEnabled();
  expect(writes).toEqual([]);
  await run.click();
  await expect.element(branch).toHaveValue('local');
  expect(writes).toEqual([]);
});

it('expires a review on switching repositories even if the same job is reselected', async () => {
  const job = makeSeededJobs()[1]!;
  const other = { ...job, connectionId: 'conn-2', repositoryId: 'repo-2', targetRepo: 'org/repo-b' };
  const { writes } = installMockApi({ jobs: [job, other], repositories: [makeRepo(), makeRepo({
    connectionId: other.connectionId, repositoryId: other.repositoryId, name: other.targetRepo,
  })] });
  const pending = Promise.withResolvers<boolean>();
  const ask = vi.fn().mockReturnValue(pending.promise);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const branch = page.getByLabelText('Target branch');
  await branch.fill('local-only');
  await page.getByRole('button', { name: 'Run now', exact: true }).click();
  await page.getByRole('button', { name: /pr-digest.*org\/repo-b/ }).click();
  await expect.element(branch).toHaveValue('main');
  await page.getByRole('button', { name: /pr-digest.*org\/repo-a/ }).click();
  await expect.element(branch).toHaveValue('local-only');
  pending.resolve(true);
  await new Promise(requestAnimationFrame);
  expect(writes).toEqual([]);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
});

it('does not roll back a polled revision, completed execution or parked edits when a run response is late', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const pending = Promise.withResolvers<void>();
  const state = { jobs: makeSeededJobs(), repositories: [makeRepo()], pendingRun: pending.promise };
  state.jobs[0]!.contract = { ...state.jobs[0]!.contract, runtime: 'factory_managed', skills: [], mcpServers: [] };
  state.jobs[1]!.executions.push(makeExecution({ outcome: 'running' }));
  const { writes } = installMockApi(state);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: vi.fn().mockResolvedValue(true) }) });
  const editor = page.getByLabelText('Session instructions in Markdown');
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await editor.fill('Parked edit');
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await editor.fill('Active edit');
  await page.getByRole('button', { name: 'Run now', exact: true }).click();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs/ci-triage/run']);
  const job = state.jobs[0]!;
  job.contract.targetBranch = 'updated';
  job.updatedAt = '2026-12-10T12:00:00Z';
  job.executions[2] = { ...job.executions[2]!, outcome: 'succeeded', summary: 'Already finished.' };
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('updated');
  pending.resolve();
  await expect.element(page.getByRole('button', { name: 'Pause', exact: true })).toBeEnabled();
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('updated');
  await expect.element(page.getByText('Already finished.')).toBeVisible();
  await expect.element(editor).toHaveValue('Active edit');
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await expect.element(editor).toHaveValue('Parked edit');
});

it('requires Sync before reviewing a stale or unavailable saved job', async () => {
  const repo = makeRepo({ syncErrorCode: 'PROVIDER_ERROR' });
  const job = makeSeededJobs()[1]!;
  const { writes } = installMockApi({ jobs: [job], repositories: [repo] });
  const ask = vi.fn().mockResolvedValue(false);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await page.getByLabelText('Version change note').fill('Pending');
  await run.click();
  expect(ask).not.toHaveBeenCalled();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
  expect(writes).toEqual([]);
  repo.syncErrorCode = null;
  repo.syncedHeadSha = 'a'.repeat(40);
  await sync.click();
  await run.click();
  expect(ask).not.toHaveBeenCalled();
  repo.syncedHeadSha = repo.artifactBranch!.lastFactoryCommitSha;
  await sync.click();
  await run.click();
  expect(ask).toHaveBeenCalledOnce();
  expect(writes).toEqual(['POST /api/jobs/sync', 'POST /api/jobs/sync']);
});

it('does not review a retained definition after a conflicting save or failed Sync', async () => {
  const state: MockServerState = { jobs: makeSeededJobs(), repositories: [makeRepo()] };
  const { writes } = installMockApi(state);
  const ask = vi.fn().mockResolvedValue(false);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await page.getByLabelText('Target branch').fill('local');
  state.nextError = { pathMatch: '/contract', status: 409, code: 'JOB_CHANGED', title: 'Job changed' };
  await page.getByRole('button', { name: 'Save contract' }).click();
  await run.click();
  expect(ask).not.toHaveBeenCalled();
  await page.getByRole('button', { name: /pr-digest/ }).click();
  await run.click();
  expect(writes.filter((entry) => entry.endsWith('/run'))).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await sync.click();
  state.nextError = { pathMatch: '/jobs/sync', status: 503, code: 'PROVIDER_ERROR', title: 'Unavailable' };
  await sync.click();
  await run.click();
  expect(ask).not.toHaveBeenCalled();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
  await sync.click();
  await run.click();
  expect(ask).toHaveBeenCalledOnce();
  expect(writes.filter((entry) => entry.endsWith('/run'))).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
});

it('rejects a late poll from before dispatch and follows the new execution', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const state: MockServerState = { jobs: makeSeededJobs().reverse(), repositories: [makeRepo()] };
  state.jobs[1]!.executions.push(makeExecution({ outcome: 'running', number: 3 }));
  const { spy, writes } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  await expect.element(run).toBeEnabled();
  const before = Response.json({ items: state.jobs, repositories: state.repositories });
  const late = Promise.withResolvers<Response>();
  state.nextList = late.promise;
  await vi.advanceTimersByTimeAsync(5_000);
  const poll = spy.mock.calls.findLast(([url]) => url === '/api/jobs')?.[1]?.signal;
  await run.click();
  await expect.element(page.getByText('Started run #1 for pr-digest.')).toBeVisible();
  late.resolve(before);
  await new Promise(requestAnimationFrame);
  expect(poll?.aborted).toBe(true);
  await expect.element(run).toBeDisabled();
  state.jobs[0]!.executions[0]!.outcome = 'succeeded';
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(run).toBeEnabled();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
});

it('requires reconciliation instead of repeating an unconfirmed manual run', async () => {
  const job = makeSeededJobs()[1]!;
  const state: MockServerState = {
    jobs: [job], repositories: [makeRepo()],
    nextError: { pathMatch: '/run', method: 'POST', status: 503, code: 'PROVIDER_ERROR', title: 'Unavailable' },
  };
  const { writes } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  await run.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unknown.*Sync.*Last job runs/i);
  await run.click();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
  job.executions.push(makeExecution({ outcome: 'running' }));
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(run).toBeDisabled();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run', 'POST /api/jobs/sync']);
});

it.each([503, 409])('reconciles a lost manual run on its connection with the original ID after a %i response', async (status) => {
  const job = makeSeededJobs()[1]!;
  const other = { ...job, connectionId: 'conn-2', repositoryId: 'repo-2', targetRepo: 'org/repo-b', executions: [] };
  const repo = makeRepo();
  const state: MockServerState = {
    jobs: [job, other], repositories: [repo, makeRepo({
      connectionId: other.connectionId, repositoryId: other.repositoryId, name: other.targetRepo,
    })],
    nextError: { pathMatch: '/run', method: 'POST', status, code: status === 409 ? 'ATTACHMENT_UNCERTAIN' : 'PROVIDER_ERROR', title: 'Unavailable' },
  };
  const { writes, calls } = installMockApi(state);
  const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const context = shellContext({ confirm });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  const firstRun = 'POST /api/connections/conn-1/jobs/pr-digest/run';
  app = mount(JobsPage, { target, props, context });
  await run.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unknown.*Sync/i);
  await unmount(app);
  job.executions.push(makeExecution({ outcome: 'succeeded' }));
  app = mount(JobsPage, { target, props, context });
  await run.click();
  expect(writes).toEqual([firstRun]);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*Last job runs/i);
  await page.getByRole('button', { name: /pr-digest.*org\/repo-b/ }).click();
  await run.click();
  await expect.element(run).toBeDisabled();
  await page.getByRole('button', { name: /pr-digest.*org\/repo-a/ }).click();
  repo.syncErrorCode = 'PROVIDER_ERROR';
  await sync.click();
  await expect.element(sync).toBeEnabled();
  await unmount(app);
  repo.syncErrorCode = null;
  app = mount(JobsPage, { target, props, context });
  await run.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unknown.*Sync/i);
  await sync.click();
  await run.click();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Retry original request' }));
  expect(writes.filter((write) => write === firstRun)).toHaveLength(1);
  await run.click();
  await expect.element(page.getByText('Confirmed run #2 for pr-digest.')).toBeVisible();
  expect(writes).toEqual([firstRun, 'POST /api/connections/conn-2/jobs/pr-digest/run', 'POST /api/jobs/sync', 'POST /api/jobs/sync', firstRun]);
  const attempts = calls.filter(({ url }) => url === '/api/connections/conn-1/jobs/pr-digest/run');
  expect(attempts[0]!.body?.['requestId']).toBeTruthy();
  expect(attempts[1]!.body).toEqual(attempts[0]!.body);
});

it('does not treat unrelated execution evidence or a failed replay as a manual run receipt', async () => {
  const state: MockServerState = {
    jobs: [makeSeededJobs()[1]!], repositories: [makeRepo()],
    onRun: () => makeExecution({ trigger: 'schedule', runKey: 'sched-20261210T0730Z' }),
  };
  const { calls } = installMockApi(state);
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: async () => true }) });
  await run.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unknown.*Sync/i);
  await sync.click();
  state.nextError = { pathMatch: '/run', status: 409, code: 'JOB_RUN_ALREADY_ACTIVE', title: 'Run active' };
  await run.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/already active/i);
  state.onRun = () => makeExecution({ number: 2 });
  await sync.click();
  await run.click();
  await expect.element(page.getByText('Confirmed run #2 for pr-digest.')).toBeVisible();
  const ids = calls.filter(({ url }) => url.endsWith('/run')).map(({ body }) => body?.['requestId']);
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(1);
});

it('does not release a pending manual request on Sync before its execution is claimed', async () => {
  const job = makeSeededJobs()[1]!;
  const delayed = Promise.withResolvers<void>();
  const execution = makeExecution({ outcome: 'succeeded' });
  const state: MockServerState = {
    jobs: [job], repositories: [makeRepo()], onRun: () => execution, pendingRun: delayed.promise,
  };
  const { calls } = installMockApi(state);
  const requests = () => calls.filter(({ url }) => url.endsWith('/run')).map(({ body }) => body?.['requestId']);
  const confirm = vi.fn().mockResolvedValue(true);
  const context = shellContext({ confirm });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  app = mount(JobsPage, { target, props, context });
  await run.click();
  await expect.poll(requests).toHaveLength(1);
  await unmount(app);
  state.jobs = [job];
  app = mount(JobsPage, { target, props, context });
  await expect.element(run).toBeEnabled();
  await sync.click();
  await run.click();
  expect(requests()).toHaveLength(1);
  delayed.resolve();
  await new Promise(requestAnimationFrame);
  job.executions = [{ ...execution, runKey: 'manual-20261209T073000Z-999999' }];
  await sync.click();
  await run.click();
  expect(requests()).toHaveLength(1);
  expect(confirm).not.toHaveBeenCalled();
  job.executions = [execution];
  await sync.click();
  await run.click();
  await expect.poll(requests).toHaveLength(2);
  expect(requests()[1]).not.toBe(requests()[0]);
});

it('holds a dispatched run through a remount before owner discovery and retires it with the connection', async () => {
  const job = makeSeededJobs()[1]!;
  const response = Promise.withResolvers<void>();
  const drafts = createDrafts(() => false);
  const context = shellContext({ drafts });
  const { writes } = installMockApi({
    jobs: [job], repositories: [makeRepo()], pendingRun: response.promise,
    onRun: () => makeExecution({ outcome: 'succeeded' }),
  });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  app = mount(JobsPage, { target, props, context });
  await run.click();
  await expect.poll(() => writes.length).toBe(1);
  await unmount(app);
  app = mount(JobsPage, { target, props, context });
  await run.click();
  response.resolve();
  expect(writes).toHaveLength(1);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unknown.*Sync/i);
  await unmount(app);
  drafts.retireConnection(job.connectionId);
  app = mount(JobsPage, { target, props, context });
  await run.click();
  await expect.poll(() => writes.length).toBe(2);
});

it('triggers Run now, displays live running tile, polls GET /api/jobs every 5s until completion, and surfaces CAPABILITY_UNAVAILABLE', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const baseJob = makeSeededJobs()[1]!;
  baseJob.status = 'active';
  baseJob.executions = [makeExecution({ runKey: 'sched-20261209T0800Z', number: 1, outcome: 'succeeded', summary: 'Prior run.' })];
  const state: MockServerState = {
    jobs: [baseJob],
    repositories: [makeRepo()],
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'pr-digest', level: 2 })).toBeVisible();

  // First test CAPABILITY_UNAVAILABLE error handling on Run now
  state.nextError = { pathMatch: '/run', method: 'POST', status: 409, code: 'CAPABILITY_UNAVAILABLE', title: 'Capability unavailable' };
  await page.getByRole('button', { name: 'Run now' }).click();
  await expect.element(page.getByText(/Check the artifact branch and runtime/i)).toBeVisible();

  // Now trigger a real run
  await page.getByRole('button', { name: 'Run now' }).click();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/connections/conn-1/jobs/pr-digest/run')).toBe(true);
  await expect.element(page.getByRole('region', { name: 'Pinned output' }).getByText('Execution #2')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Run now' })).toBeDisabled();

  // Transient poll error on first tick recovers cleanly on the next 5-second tick
  state.nextError = { pathMatch: '/api/jobs', method: 'GET', status: 503, code: 'TEMPORARILY_UNAVAILABLE', title: 'Busy' };
  await vi.advanceTimersByTimeAsync(5000);

  const pollsBefore = calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length;

  // Complete the run on the backend before the next 5-second poll fires
  state.jobs = [{
    ...state.jobs[0]!,
    executions: [
      state.jobs[0]!.executions[0]!,
      {
        ...state.jobs[0]!.executions[1]!,
        outcome: 'succeeded',
        durationSec: 42,
        credits: 0.8,
        finishedAt: '2026-12-10T10:10:42Z',
        summary: 'Digest report complete.',
      },
    ],
  }];

  await vi.advanceTimersByTimeAsync(5000);
  const pollsAfter = calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length;
  expect(pollsAfter).toBe(pollsBefore + 1);
  await expect.element(page.getByText('Digest report complete.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Run now' })).toBeEnabled();

  // Polling stops once no job has a running execution
  await vi.advanceTimersByTimeAsync(10000);
  expect(calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length).toBe(pollsAfter);
  await page.getByRole('button', { name: 'Run now' }).click();
  expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/run')).length).toBe(3);
});

it('leaves Diff when deleting a job selects one with no prior version', async () => {
  const jobs = makeSeededJobs().slice(0, 2);
  installMockApi({ jobs, repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: /Diff v1/ }).click();
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await expect.element(page.getByRole('tab', { name: 'Instructions (v1)' })).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByRole('tab', { name: 'Diff' })).toBeDisabled();
});

it('loads drift diffs on Review drift and enables Acknowledge drift only when valid === true', async () => {
  const driftedRepo = makeRepo({
    connectionId: 'conn-drift',
    name: 'org/drifted-repo',
    artifactBranch: {
      connectionId: 'conn-drift',
      branchName: 'software-factory-artifacts-owner',
      ownerAlias: 'owner',
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      rootCommitSha: 'a'.repeat(40),
      lastFactoryCommitSha: 'b'.repeat(40),
      observedHeadSha: 'c'.repeat(40),
      lastVerifiedAt: '2026-12-10T09:00:00Z',
    },
  });
  const recoveryRepo = makeRepo({
    connectionId: 'conn-rec',
    name: 'org/recovery-repo',
    artifactBranch: {
      connectionId: 'conn-rec',
      branchName: null,
      ownerAlias: null,
      state: 'needs_recovery',
      reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
      rootCommitSha: null,
      lastFactoryCommitSha: null,
      observedHeadSha: null,
      lastVerifiedAt: null,
    },
  });

  const invalidDrift: ArtifactBranchDriftResponse = {
    baseSha: 'b'.repeat(40),
    headSha: 'c'.repeat(40),
    valid: false,
    totalFiles: 1,
    offset: 0,
    limit: 50,
    hasMore: false,
    truncated: false,
    omittedCount: 0,
    files: [{
      path: 'jobs/ci-triage/job.yaml',
      status: 'modified',
      patch: '-cron: "0 8 * * *"\n+cron: "invalid"',
      valid: false,
      validationError: 'Invalid cron expression: "invalid".',
    }],
  };
  const validDrift: ArtifactBranchDriftResponse = {
    baseSha: 'b'.repeat(40),
    headSha: 'd'.repeat(40),
    valid: true,
    totalFiles: 1,
    offset: 0,
    limit: 50,
    hasMore: false,
    truncated: false,
    omittedCount: 0,
    files: [{
      path: 'jobs/ci-triage/job.yaml',
      status: 'modified',
      patch: '--- a/jobs/ci-triage/job.yaml\n+++ b/jobs/ci-triage/job.yaml\n name: ci-triage\n\n-status: active\n+status: paused',
      valid: true,
      validationError: null,
    }],
  };

  const state: MockServerState = {
    jobs: [],
    repositories: [driftedRepo, recoveryRepo],
    driftByConn: { 'conn-drift': invalidDrift },
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('region', { name: 'Artifact branch status' }).getByText('org/drifted-repo')).toBeVisible();

  // Review invalid drift -> Acknowledge drift must be disabled; Escape closes drift panel
  await page.getByRole('button', { name: 'Review drift' }).click();
  expect(calls.some((c) => c.method === 'GET' && c.url === '/api/connections/conn-drift/artifacts/branch/drift')).toBe(true);
  await expect.element(page.getByText('jobs/ci-triage/job.yaml')).toBeVisible();
  await expect.element(page.getByText(/Invalid cron expression/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeDisabled();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).not.toBeInTheDocument();

  // Empty drift file list renders calm message and Close button dismisses it
  state.driftByConn!['conn-drift'] = {
    baseSha: null,
    headSha: null,
    files: [],
    valid: true,
    totalFiles: 0,
    offset: 0,
    limit: 50,
    hasMore: false,
    truncated: false,
    omittedCount: 0,
  };
  await page.getByRole('button', { name: 'Review drift' }).click();
  await expect.element(page.getByText(/No changed job files found/i)).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).click();

  state.driftByConn!['conn-drift'] = { ...validDrift, files: [{ ...validDrift.files[0]!, patch: null }] };
  await page.getByRole('button', { name: 'Review drift' }).click();
  await expect.element(page.getByText(/comparison could not be verified/)).toBeVisible();
  await expect.element(page.getByRole('checkbox', { name: /I reviewed/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeDisabled();
  await page.getByRole('button', { name: 'Close' }).click();

  // Switch to valid drift -> Acknowledge drift is enabled and calls POST .../acknowledge-drift
  state.driftByConn!['conn-drift'] = validDrift;
  state.nextError = { pathMatch: '/acknowledge-drift', method: 'POST', status: 409, code: 'ARTIFACT_BRANCH_DRIFTED', title: 'Head changed' };
  await page.getByRole('button', { name: 'Review drift' }).click();
  await page.getByRole('button', { name: 'Acknowledge drift' }).click();
  await expect.element(page.getByRole('dialog', { name: /Drift review/ })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Review drift' }).click();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeEnabled();
  await page.getByRole('button', { name: 'Acknowledge drift' }).click();
  const request = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/acknowledge-drift'));
  expect(new Headers(request?.[1]?.headers).get('If-Match')).toBe(`"${validDrift.headSha}"`);
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/connections/conn-drift/artifacts/branch/acknowledge-drift')).toBe(true);

  // Recheck on needs_recovery repo
  await page.getByRole('button', { name: 'Recheck' }).click();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/connections/conn-rec/artifacts/branch/recheck')).toBe(true);
});

it.each([401, 403])('does not present denied jobs as an empty register (%s)', async (status) => {
  const { calls } = installMockApi({
    jobs: [], repositories: [],
    nextError: { pathMatch: '/api/jobs', method: 'GET', status, code: 'ACCESS_DENIED', title: 'Access denied' },
  });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('alert')).toMatchTextContent(/sign-in and repository access/);
  expect(page.getByRole('tab', { name: 'My Jobs (0)' }).elements()).toHaveLength(0);
  expect(page.getByText('No scheduled jobs yet').elements()).toHaveLength(0);
  await page.getByRole('button', { name: 'Retry jobs' }).click();
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();
  expect(calls.filter(({ url }) => url.startsWith('/api/jobs')).map(({ method }) => method)).toEqual(['GET', 'GET']);
});

it('handles empty repositories, initial server errors and empty catalogs gracefully', async () => {
  installMockApi({ jobs: [], repositories: [] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'Jobs', level: 1 })).toBeVisible();
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();

  // Both job forms point to repository setup.
  await page.getByRole('button', { name: 'Create blank job' }).click();
  await expect.element(page.getByText(/Connect a GitHub repository/i)).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Repositories', exact: true })).toHaveAttribute('href', '/repositories');
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await expect.element(page.getByText(/Connect a GitHub repository/i)).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Repositories', exact: true })).toHaveAttribute('href', '/repositories');
  await unmount(app);
  app = undefined;

  // Non-401 initial load failure surfaces alert banner
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'INTERNAL_ERROR', title: 'Server down' }, { status: 500 }))));
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByText('Server down')).toBeVisible();
  expect(page.getByText('No scheduled jobs yet').elements()).toHaveLength(0);
  await unmount(app);
  app = undefined;

  // Empty model catalog on a job with a non-ready branch, plus deleting the last job and initializing from New job form
  const uninitRepo = makeRepo({ connectionId: 'conn-empty', name: 'org/empty-repo', artifactBranch: null });
  const soleJob: JobDto = {
    ...makeSeededJobs()[0]!,
    id: 'sole-job',
    connectionId: 'conn-empty',
    targetRepo: 'org/empty-repo',
    name: 'sole-job',
    contract: { ...makeSeededJobs()[0]!.contract, model: '', skills: [], mcpServers: [] },
    executions: [],
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/jobs') return Response.json({ items: soleJob ? [soleJob] : [], repositories: [uninitRepo] });
    if (url === '/api/jobs/sync') return Response.json({ items: [soleJob], repositories: [uninitRepo], syncedCount: 2 });
    if (url.endsWith('/artifacts/branch/initialize')) {
      uninitRepo.artifactBranch = makeRepo({ connectionId: 'conn-empty' }).artifactBranch;
      return Response.json(uninitRepo.artifactBranch);
    }
    if (init?.method === 'DELETE') return Response.json({ deleted: true });
    return Response.json({ items: [] });
  }));

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'sole-job', level: 2 })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Run now' })).toBeDisabled();
  await expect.element(page.getByText(/Link a Copilot account/i)).toBeVisible();

  await page.getByRole('button', { name: 'Sync' }).click();
  await expect.element(page.getByText('Synced 2 repositories from GitHub.')).toBeVisible();

  // Initialize from inside New job guidance banner
  await page.getByRole('button', { name: 'New job' }).click();
  await page.getByRole('button', { name: 'Initialize artifact branch' }).nth(1).click();
  await expect.element(page.getByRole('button', { name: 'Create job' })).toBeEnabled();
  await page.getByRole('button', { name: 'Cancel' }).click();

  // Deleting the sole job returns to empty register + empty inspector
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();
  await page.getByRole('button', { name: 'Open Starter Templates' }).click();
  await expect.element(page.getByRole('heading', { name: 'Nightly CI Failure Triage', level: 2 })).toBeVisible();
});

it('handles duplicate job IDs across repositories independently without crashing', async () => {
  const repoA = makeRepo({ connectionId: 'conn-a', repositoryId: 'repo-a', name: 'org/repo-a' });
  const repoB = makeRepo({ connectionId: 'conn-b', repositoryId: 'repo-b', name: 'org/repo-b' });
  const base = makeSeededJobs()[0]!;
  const jobA: JobDto = {
    ...base,
    id: 'nightly-ci-triage',
    name: 'nightly-ci-triage',
    connectionId: 'conn-a',
    repositoryId: 'repo-a',
    targetRepo: 'org/repo-a',
    contract: { ...base.contract, targetBranch: 'main', cron: '30 7 * * 1-5' },
    versions: [{
      version: 1,
      savedAt: '2026-12-01T07:00:00Z',
      note: 'Initial A',
      contractSnapshot: { ...base.contract, targetBranch: 'main', cron: '30 7 * * 1-5' },
      instructions: '# Repo A Triage',
    }],
    currentVersion: 1,
    executions: [],
  };
  const jobB: JobDto = {
    ...base,
    id: 'nightly-ci-triage',
    name: 'nightly-ci-triage',
    connectionId: 'conn-b',
    repositoryId: 'repo-b',
    targetRepo: 'org/repo-b',
    contract: { ...base.contract, targetBranch: 'develop', cron: '0 8 * * *' },
    versions: [{
      version: 1,
      savedAt: '2026-12-02T08:00:00Z',
      note: 'Initial B',
      contractSnapshot: { ...base.contract, targetBranch: 'develop', cron: '0 8 * * *' },
      instructions: '# Repo B Triage',
    }],
    currentVersion: 1,
    executions: [],
  };

  const state: MockServerState = {
    jobs: [jobA, jobB],
    repositories: [repoA, repoB],
  };
  installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-a');
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('main');
  await expect.element(page.getByLabelText('Session instructions in Markdown')).toHaveValue('# Repo A Triage');
  await page.getByLabelText('Target branch').fill('candidate');
  await page.getByLabelText('Session instructions in Markdown').fill('Pending changes to A');
  await page.getByLabelText('Version change note').fill('Repo A only');

  // Select the second job with the same id on org/repo-b
  const repoFilter = page.getByLabelText('Filter jobs by repository');
  await repoFilter.selectOptions('conn-b');
  await expect.element(page.getByRole('button', { name: /nightly-ci-triage.*org\/repo-a/ })).not.toBeInTheDocument();
  await page.getByRole('button', { name: /nightly-ci-triage.*org\/repo-b/ }).click();
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-b');
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('develop');
  await expect.element(page.getByLabelText('Session instructions in Markdown')).toHaveValue('# Repo B Triage');

  // Switch back to org/repo-a and confirm its distinct contract & instructions are displayed
  await repoFilter.selectOptions('All repositories');
  await page.getByRole('button', { name: /nightly-ci-triage.*org\/repo-a/ }).click();
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-a');
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('candidate');
  await expect.element(page.getByLabelText('Session instructions in Markdown')).toHaveValue('Pending changes to A');
  await expect.element(page.getByLabelText('Version change note')).toHaveValue('Repo A only');
});

it('requires a new target when a running-job poll finds drift on the repository reviewed for a recipe', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const jobs = makeSeededJobs();
  jobs[1]!.executions.push(makeExecution({ outcome: 'running', finishedAt: null }));
  const repo = makeRepo();
  const other = makeRepo({ connectionId: 'conn-b', repositoryId: 'repo-b', name: 'org/repo-b' });
  const { calls, writes } = installMockApi({ jobs, repositories: [repo, other] });
  app = mount(JobsPage, { target, props });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByRole('button', { name: 'Daily PR & Review Digest' }).click();
  const destination = page.getByLabelText('Target repository & branch');
  const create = page.getByRole('button', { name: 'Create job', exact: true });
  await expect.element(destination).toHaveValue('conn-1');
  repo.artifactBranch!.state = 'drifted';
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(page.getByText('Branch drifted')).toBeVisible();
  expect(destination.element()).toHaveValue('');
  await expect.element(destination).toHaveAccessibleDescription(/choose a ready repository/i);
  await expect.element(create).toBeDisabled();
  await expect.element(page.getByLabelText('Job name')).toHaveValue('daily-pr-digest');
  await expect.element(page.getByLabelText(/Session instructions \(Markdown/)).toHaveDisplayValue(/^# Daily PR & Review Digest/);

  repo.artifactBranch!.state = 'ready';
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(page.getByText('Branch drifted')).not.toBeInTheDocument();
  await expect.element(destination).toHaveValue('');
  target.querySelector('form')!.requestSubmit();
  await new Promise(requestAnimationFrame);
  expect(writes).toEqual([]);
  await destination.selectOptions('conn-b');
  await create.click();
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-b');
  expect(writes).toEqual(['POST /api/connections/conn-b/jobs']);
  expect(calls.find(({ url }) => url === '/api/connections/conn-b/jobs')?.body).toMatchObject({ name: 'daily-pr-digest' });
});

it.each(['default', 'target', 'recipe'])('keeps Starter Templates from switching repositories after a %s choice and Sync', async (choice) => {
  const repo = makeRepo();
  const other = makeRepo({ connectionId: 'conn-b', repositoryId: 'repo-b', name: 'org/repo-b' });
  const state = { jobs: makeSeededJobs(), repositories: choice === 'target' ? [other, repo] : [repo, other] };
  const { writes } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  const destination = page.getByLabelText('Template target repository');
  if (choice === 'target') await destination.selectOptions('conn-1');
  else if (choice === 'recipe') await page.getByRole('button', { name: /Daily PR & Review Digest/ }).click();
  await expect.element(destination).toHaveValue('conn-1');
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  state.repositories = [];
  await sync.click();
  await expect.element(destination).not.toBeInTheDocument();
  state.repositories = [other];
  await sync.click();
  await expect.element(destination).toBeVisible();
  expect(destination.element()).toHaveValue('');
  await expect.element(destination).toHaveAccessibleDescription(/choose a ready repository/i);
  await expect.element(page.getByRole('button', { name: 'Use this template' })).toBeDisabled();
  const create = page.getByRole('button', { name: 'Create job from template' });
  await expect.element(create).toBeDisabled();
  await destination.selectOptions('conn-b');
  await create.click();
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-b');
  expect(writes).toEqual(['POST /api/jobs/sync', 'POST /api/jobs/sync', 'POST /api/connections/conn-b/jobs']);
});

it('offers the saved template job instead of creating a second schedule when a poll finds a lost POST', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const active = makeSeededJobs()[0]!;
  active.executions.push(makeExecution({ number: 3, outcome: 'running', finishedAt: null }));
  const state: MockServerState = { jobs: [active], repositories: [makeRepo()] };
  const { spy, calls, writes } = installMockApi(state);
  const fetch = spy.getMockImplementation()!;
  spy.mockImplementation(async (input, init) => {
    const response = await fetch(input, init);
    if (String(input) === '/api/connections/conn-1/jobs' && response.status === 201) throw new TypeError('Lost response');
    return response;
  });
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: /Weekly Dependency & CVE Audit/ }).click();
  const use = page.getByRole('button', { name: 'Use this template' });
  const create = page.getByRole('button', { name: 'Create job from template' });
  await use.click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  expect(state.jobs[0]?.name).toBe('weekly-dep-audit');
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(page.getByRole('tab', { name: 'My Jobs (2)' })).toBeVisible();
  expect(calls.filter(({ url }) => url === '/api/jobs')).toHaveLength(2);
  (use.element() as HTMLButtonElement).click();
  (create.element() as HTMLButtonElement).click();
  await new Promise(requestAnimationFrame);
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs']);
  expect(state.jobs.map(({ name }) => name)).toEqual(['weekly-dep-audit', 'ci-triage']);
  await expect.element(create).toBeDisabled();
  await expect.element(use).toBeDisabled();
  await page.getByRole('button', { name: 'View saved job' }).click();
  await expect.element(page.getByRole('heading', { name: 'weekly-dep-audit' })).toBeVisible();
  expect(writes).toHaveLength(1);
});

it('distinguishes a rejected job write from a rate limit verifying a saved schedule', async () => {
  const state: MockServerState = { jobs: [], repositories: [makeRepo()] };
  const { spy, writes } = installMockApi(state);
  const limited = { pathMatch: '/conn-1/jobs', status: 429, code: 'RATE_LIMITED', title: 'Too many requests' };
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: /Weekly Dependency & CVE Audit/ }).click();
  const use = page.getByRole('button', { name: 'Use this template' });
  state.nextError = limited;
  await use.click();
  await expect.element(use).toBeEnabled();
  expect(state.jobs).toHaveLength(0);
  const fetch = spy.getMockImplementation()!;
  spy.mockImplementation(async (input, init) => {
    const response = await fetch(input, init);
    return response.status === 201 ? Response.json(limited, {
      status: 429, headers: { 'X-Effect-State': 'uncertain' },
    }) : response;
  });
  await use.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unconfirmed.*Sync/i);
  expect(use.element()).toBeDisabled();
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: 'View saved job' }).click();
  await expect.element(page.getByRole('heading', { name: 'weekly-dep-audit' })).toBeVisible();
  expect(state.jobs.map((job) => job.name)).toEqual(['weekly-dep-audit']);
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs', 'POST /api/connections/conn-1/jobs', 'POST /api/jobs/sync']);
});

it('does not offer a new write on a list miss without a matching creation check', async () => {
  const repo = makeRepo();
  const state: MockServerState = {
    jobs: [], repositories: [repo],
    nextError: { pathMatch: '/conn-1/jobs', status: 409, code: 'ATTACHMENT_UNCERTAIN', title: 'Unconfirmed' },
    onSync: () => ({ items: [], repositories: [repo], syncedCount: 0 }),
  };
  const { calls, writes } = installMockApi(state);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: async () => true }) });
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  const use = page.getByRole('button', { name: 'Use this template' });
  await use.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unconfirmed/i);
  const requestId = String(calls.at(-1)?.body?.['requestId']);
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  const retry = page.getByRole('button', { name: 'Retry original request' });
  const separate = page.getByRole('button', { name: 'Start a separate job' });
  for (const check of [undefined, { status: 'retryable', requestId: 'other' }, { status: 'unconfirmed', requestId }] as const) {
    if (check) repo.creationCheck = check;
    await sync.click();
    await expect.element(sync).toBeEnabled();
    expect(retry.elements()).toHaveLength(0);
    expect(separate.elements()).toHaveLength(0);
    expect(use.element()).toBeDisabled();
  }
  expect(calls.at(-1)?.body).toEqual({ pendingCreates: [{ requestId, name: 'nightly-ci-triage', connectionId: 'conn-1' }] });
  repo.creationCheck = { status: 'closed', requestId };
  await sync.click();
  await expect.element(page.getByText(/can no longer be retried/i)).toBeVisible();
  expect(retry.elements()).toHaveLength(0);
  await separate.click();
  await expect.element(use).toBeEnabled();
  expect(writes.filter((url) => url.endsWith('/conn-1/jobs'))).toHaveLength(1);
});

it('does not apply a late Sync approval to a reconnected repository', async () => {
  const { spy, writes } = installMockApi({
    jobs: [], repositories: [makeRepo()],
    nextError: { pathMatch: '/conn-1/jobs', status: 409, code: 'ATTACHMENT_UNCERTAIN', title: 'Unconfirmed' },
  });
  const reply = Promise.withResolvers<void>(), fetch = spy.getMockImplementation()!;
  spy.mockImplementation(async (input, init) => {
    const response = await fetch(input, init);
    if (String(input) === '/api/jobs/sync') await reply.promise;
    return response;
  });
  const drafts = createDrafts();
  app = mount(JobsPage, { target, props, context: shellContext({ drafts }) });
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  const use = page.getByRole('button', { name: 'Use this template' });
  await use.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unconfirmed/);
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.poll(() => writes.at(-1)).toBe('POST /api/jobs/sync');
  drafts.retireConnection('conn-1');
  reply.resolve();
  await expect.element(use).toBeEnabled();
  expect(page.getByRole('button', { name: 'Retry original request' }).elements()).toHaveLength(0);
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs', 'POST /api/jobs/sync']);
});

it('withdraws a checked retry when a poll replaces the verified head during CSRF', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const repo = makeRepo(), jobs = makeSeededJobs();
  jobs[0]!.executions.push(makeExecution({ number: 3, outcome: 'running', finishedAt: null }));
  const state: MockServerState = {
    jobs, repositories: [repo],
    nextError: { pathMatch: '/conn-1/jobs', status: 503, code: 'PROVIDER_ERROR', title: 'Unavailable' },
  };
  const { writes } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: 'Use this template' }).click();
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await sync.click();
  const csrf = Promise.withResolvers<void>();
  state.pendingCsrf = csrf.promise;
  const retry = page.getByRole('button', { name: 'Retry original request' });
  await retry.click();
  if (repo.artifactBranch?.state !== 'ready') throw new Error('Expected the reviewed branch to be ready');
  repo.syncedHeadSha = 'c'.repeat(40);
  repo.artifactBranch = { ...repo.artifactBranch, lastFactoryCommitSha: repo.syncedHeadSha, observedHeadSha: repo.syncedHeadSha };
  await vi.advanceTimersByTimeAsync(5_000);
  csrf.resolve();
  await expect.element(sync).toBeEnabled();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs', 'POST /api/jobs/sync']);
  expect(retry.elements()).toHaveLength(0);
  await sync.click();
  await expect.element(retry).toBeEnabled();
});

it('keeps the blocked write warning when a different job with the same name is saved and viewed', async () => {
  const repo = makeRepo();
  const conflict = { ...makeSeededJobs()[1]!, id: 'weekly', name: 'weekly', description: 'Other schedule' };
  const state: MockServerState = {
    jobs: [], repositories: [repo],
    nextError: { pathMatch: '/conn-1/jobs', status: 409, code: 'ATTACHMENT_UNCERTAIN', title: 'Unconfirmed' },
    onSync: (body) => {
      const [request] = (body as JobsSyncRequest).pendingCreates ?? [];
      return {
        items: [conflict], syncedCount: 1,
        repositories: [{
          ...repo, syncErrorCode: 'ARTIFACT_BRANCH_NEEDS_RECOVERY',
          ...(request && { creationCheck: { requestId: request.requestId, status: 'closed' } }),
        }],
      };
    },
  };
  const { writes } = installMockApi(state);
  app = mount(JobsPage, { target, props, context: shellContext({}) });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByLabelText('Job name').fill('weekly');
  await page.getByRole('button', { name: 'Create job', exact: true }).click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unconfirmed/);
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await sync.click();
  const view = page.getByRole('button', { name: 'View saved job' });
  await expect.element(view).toBeEnabled();
  const warning = page.getByText(/writes are blocked on org\/repo-a/i);
  expect(warning.elements()).toHaveLength(1);
  expect(page.getByRole('button', { name: 'Retry original request' }).elements()).toHaveLength(0);
  await view.click();
  await expect.element(page.getByRole('heading', { name: 'weekly' })).toBeVisible();
  await expect.element(warning).toBeVisible();
  state.jobs = [conflict];
  delete state.onSync;
  await sync.click();
  await expect.element(sync).toBeEnabled();
  expect(warning.elements()).toHaveLength(0);
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs', 'POST /api/jobs/sync', 'POST /api/jobs/sync']);
});

it('reports an unverified repository after a reload even without a retained creation request', async () => {
  const repo = makeRepo({ syncErrorCode: 'ACCESS_UNVERIFIED' });
  const { writes } = installMockApi({ jobs: [], repositories: [repo] });
  app = mount(JobsPage, { target, props, context: shellContext({}) });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await sync.click();
  await expect.element(sync).toBeEnabled();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/org\/repo-a.*access.*sync/i);
  expect(page.getByText(/Synced 1 repository/).elements()).toHaveLength(0);
  repo.syncErrorCode = null;
  await sync.click();
  await expect.element(page.getByText(/Synced 1 repository/)).toBeVisible();
  expect(page.getByRole('alert').elements()).toHaveLength(0);
  expect(writes).toEqual(['POST /api/jobs/sync', 'POST /api/jobs/sync']);
});

it.each([503, 408, 409])('retries only the original job creation after a verified Sync following HTTP %i', async (status) => {
  const repo = makeRepo();
  const state: MockServerState = {
    jobs: [], repositories: [repo],
    nextError: { pathMatch: '/conn-1/jobs', status, code: status === 409 ? 'ATTACHMENT_UNCERTAIN' : 'PROVIDER_ERROR', title: 'Unavailable' },
  };
  const { calls, writes, spy } = installMockApi(state);
  const context = shellContext({ drafts: createDrafts(() => false) });
  app = mount(JobsPage, { target, props, context });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByRole('button', { name: 'Weekly Dependency & CVE Audit' }).click();
  await page.getByLabelText('New job target branch').fill('release/v3');
  await page.getByLabelText('Model & reasoning effort').selectOptions('claude-haiku-4.5');
  await page.getByLabelText(/Session instructions \(Markdown/).fill('Review the release dependencies.');
  const create = page.getByRole('button', { name: 'Create job', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  const retry = page.getByRole('button', { name: 'Retry original request' });
  await create.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unconfirmed.*may already be active.*Sync/i);
  expect(create.element()).toBeDisabled();
  expect(retry.elements()).toHaveLength(0);
  target.querySelector('form')!.requestSubmit();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs']);
  await unmount(app);
  app = mount(JobsPage, { target, props, context });
  repo.syncErrorCode = 'PROVIDER_ERROR';
  await sync.click();
  await expect.element(sync).toBeEnabled();
  expect(retry.elements()).toHaveLength(0);
  repo.syncErrorCode = null;
  await sync.click();
  await expect.element(sync).toBeEnabled();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs', 'POST /api/jobs/sync', 'POST /api/jobs/sync']);
  expect(retry.elements()).toHaveLength(1);
  await retry.click();
  await expect.element(page.getByRole('heading', { name: 'weekly-dep-audit' })).toBeVisible();
  const attempts = calls.filter(({ url }) => url === '/api/connections/conn-1/jobs');
  expect(attempts).toHaveLength(2);
  expect(attempts[0]!.body?.['requestId']).toBeTruthy();
  expect(attempts[0]!.body).toMatchObject({
    contract: { targetBranch: 'release/v3', model: 'claude-haiku-4.5', runtime: 'github_managed', outputPolicy: 'draft_pr' },
    instructions: 'Review the release dependencies.',
  });
  expect(attempts[1]!.body).toEqual(attempts[0]!.body);
  const heads = spy.mock.calls.filter(([url]) => String(url) === '/api/connections/conn-1/jobs')
    .map(([, init]) => new Headers(init?.headers).get('If-Match'));
  expect(heads).toEqual([null, `"${repo.syncedHeadSha}"`]);
  expect(retry.elements()).toHaveLength(0);
});

it('keeps the original runtime default through a catalog change and preserves a newer draft on retry', async () => {
  const state: MockServerState = {
    jobs: [], repositories: [makeRepo()],
    nextError: { pathMatch: '/conn-1/jobs', status: 503, code: 'PROVIDER_ERROR', title: 'Unavailable' },
  };
  const { spy, calls } = installMockApi(state);
  const fetch = spy.getMockImplementation()!;
  spy.mockImplementation(async (input, init) => String(input).endsWith('/catalog')
    ? Response.json({ models: [{ id: 'pending', policy: 'unknown' }] }) : fetch(input, init));
  const context = shellContext({ confirm: async () => true });
  app = mount(JobsPage, { target, props, context });
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: /Weekly Dependency & CVE Audit/ }).click();
  await expect.element(page.getByText('Runtime default', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Use this template' }).click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unconfirmed/i);
  await unmount(app);

  spy.mockImplementation(fetch);
  app = mount(JobsPage, { target, props, context });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByText('Original schedule and instructions').click();
  await expect.element(page.getByText(/Runtime default/)).toBeVisible();
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  const model = page.getByLabelText('Model & reasoning effort');
  await expect.element(model).toHaveValue('claude-sonnet-4.6');
  await page.getByLabelText('Job name').fill('later-draft');
  await page.getByRole('button', { name: 'Retry original request' }).click();
  await expect.element(page.getByRole('tab', { name: 'My Jobs (1)' })).toBeVisible();
  await expect.element(page.getByLabelText('Job name')).toHaveValue('later-draft');
  await page.getByRole('button', { name: /weekly-dep-audit/ }).click();
  const attempts = calls.filter(({ url }) => url === '/api/connections/conn-1/jobs');
  expect(attempts).toHaveLength(2);
  expect(attempts[0]!.body).toMatchObject({ contract: { model: '' } });
  expect(attempts[1]!.body).toEqual(attempts[0]!.body);
  await expect.element(model).toHaveDisplayValue('Runtime default');
});

it('keeps a refused template retry separate from explicitly starting another job', async () => {
  const state: MockServerState = {
    jobs: [], repositories: [makeRepo()],
    nextError: { pathMatch: '/conn-1/jobs', status: 503, code: 'PROVIDER_ERROR', title: 'Unavailable' },
  };
  const { calls, writes } = installMockApi(state);
  const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm }) });
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: /Weekly Dependency & CVE Audit/ }).click();
  const use = page.getByRole('button', { name: 'Use this template' });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await use.click();
  await sync.click();
  await page.getByRole('button', { name: /Daily PR & Review Digest/ }).click();
  state.nextError = { pathMatch: '/conn-1/jobs', status: 409, code: 'JOB_NAME_TAKEN', title: 'Taken' };
  await page.getByRole('button', { name: 'Retry original request' }).click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unconfirmed.*Sync/i);
  await expect.element(use).toBeDisabled();
  const attempts = () => calls.filter(({ url }) => url === '/api/connections/conn-1/jobs').map(({ body }) => body);
  expect(attempts()).toHaveLength(2);
  expect(attempts()[1]).toEqual(attempts()[0]);
  await sync.click();
  await expect.element(sync).toBeEnabled();
  const separate = page.getByRole('button', { name: 'Start a separate job' });
  expect(separate.elements()).toHaveLength(1);
  await separate.click();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringMatching(/won.t cancel.*two schedules/i) }));
  await expect.element(use).toBeDisabled();
  await separate.click();
  await expect.element(use).toBeEnabled();
  expect(writes).toHaveLength(4);
  await use.click();
  await expect.element(page.getByRole('heading', { name: 'daily-pr-digest' })).toBeVisible();
  expect(attempts()[2]?.['requestId']).not.toBe(attempts()[0]?.['requestId']);
});

it('keeps a dispatched create through navigation and reconciles a late confirmation without another POST', async () => {
  const response = Promise.withResolvers<void>();
  const state: MockServerState = { jobs: [], repositories: [makeRepo()], pendingSave: response.promise };
  const { writes } = installMockApi(state);
  const context = shellContext({});
  app = mount(JobsPage, { target, props, context });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByLabelText('Job name').fill('delayed');
  await page.getByRole('button', { name: 'Create job', exact: true }).click();
  await expect.poll(() => writes).toEqual(['POST /api/connections/conn-1/jobs']);
  await unmount(app);
  app = mount(JobsPage, { target, props, context });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await sync.click();
  await expect.element(page.getByText(/Creating delayed.*won.t cancel/)).toBeVisible();
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await expect.element(page.getByRole('button', { name: 'Use this template' })).toBeDisabled();
  const retry = page.getByRole('button', { name: 'Retry original request' });
  expect(retry.elements()).toHaveLength(0);
  response.resolve();
  await expect.element(page.getByText(/confirmed.*delayed.*Sync/i)).toBeVisible();
  expect(state.jobs).toHaveLength(1);
  await sync.click();
  await page.getByRole('button', { name: 'View saved job' }).click();
  await expect.element(page.getByRole('heading', { name: 'delayed' })).toBeVisible();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs', 'POST /api/jobs/sync', 'POST /api/jobs/sync']);
});

it('does not trust a mismatched create response or move the submitted draft when its repository changes', async () => {
  const other = makeRepo({ connectionId: 'conn-b', repositoryId: 'repo-b', name: 'org/repo-b' });
  const state: MockServerState = { jobs: [], repositories: [makeRepo(), other] };
  const { spy, writes } = installMockApi(state);
  const fetch = spy.getMockImplementation()!;
  spy.mockImplementation(async (input, init) => {
    const response = await fetch(input, init);
    return String(input) === '/api/connections/conn-1/jobs'
      ? Response.json({ ...state.jobs[0], repositoryId: 'repo-b', targetRepo: 'org/repo-b' }, { status: 201 })
      : response;
  });
  const drafts = createDrafts(), context = shellContext({ drafts });
  app = mount(JobsPage, { target, props, context });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByLabelText('Job name').fill('check-me');
  await page.getByRole('button', { name: 'Create job', exact: true }).click();
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await expect.element(sync).toBeEnabled();
  expect(page.getByRole('alert').elements()).toHaveLength(1);
  state.repositories = [other];
  state.jobs = [{ ...state.jobs[0]!, connectionId: other.connectionId, repositoryId: other.repositoryId, targetRepo: other.name }];
  await sync.click();
  await expect.element(sync).toBeEnabled();
  expect(page.getByLabelText('Target repository & branch').element()).toHaveValue('');
  expect(page.getByRole('button', { name: 'View saved job' }).elements()).toHaveLength(0);
  state.repositories.push(makeRepo());
  await sync.click();
  await expect.element(sync).toBeEnabled();
  expect(page.getByRole('button', { name: 'Retry original request' }).elements()).toHaveLength(0);
  await sync.click();
  await expect.element(page.getByRole('button', { name: 'Retry original request' })).toBeEnabled();
  await page.getByLabelText('Target repository & branch').selectOptions('conn-b');
  await expect.element(page.getByRole('button', { name: 'Create job', exact: true })).toBeEnabled();
  await unmount(app);
  drafts.retireConnection('conn-1');
  app = mount(JobsPage, { target, props, context });
  await expect.element(page.getByRole('heading', { name: 'check-me' })).toBeVisible();
  expect(page.getByRole('button', { name: 'Retry original request' }).elements()).toHaveLength(0);
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs', 'POST /api/jobs/sync', 'POST /api/jobs/sync', 'POST /api/jobs/sync']);
});

it('leaves a CSRF failure editable and rechecks scope before dispatching an original retry', async () => {
  const state: MockServerState = { jobs: [], repositories: [makeRepo()] };
  const { spy, writes } = installMockApi(state);
  let scope = 'repo-1';
  app = mount(JobsPage, { target, props, context: shellContext({ get scope() { return scope; } }) });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  const create = page.getByRole('button', { name: 'Create job', exact: true });
  const name = page.getByLabelText('Job name');
  await name.fill('release-notes');
  await expect.element(create).toBeEnabled();
  spy.mockResolvedValueOnce(Response.json({ code: 'PROVIDER_ERROR', title: 'Unavailable' }, { status: 503 }));
  await create.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Unavailable/);
  await expect.element(create).toBeEnabled();
  expect(writes).toEqual([]);
  await name.fill('release-report');
  state.nextError = { pathMatch: '/conn-1/jobs', status: 408, code: 'PROVIDER_ERROR', title: 'Unavailable' };
  await create.click();
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  const retry = page.getByRole('button', { name: 'Retry original request' });
  await expect.element(retry).toBeEnabled();
  const csrf = Promise.withResolvers<void>();
  state.pendingCsrf = csrf.promise;
  await retry.click();
  await expect.element(name).toBeDisabled();
  scope = 'repo-b';
  csrf.resolve();
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs', 'POST /api/jobs/sync']);
  expect(name.element()).toBeEnabled();
  expect(retry.elements()).toHaveLength(0);
  expect(create.element()).toBeDisabled();
});

it('locks the submitted job through CSRF and POST, then restores editing after a failed create', async () => {
  const csrf = Promise.withResolvers<void>(), post = Promise.withResolvers<void>();
  const state: MockServerState = { jobs: makeSeededJobs(), repositories: [makeRepo()], pendingSave: post.promise };
  const { calls, writes } = installMockApi(state);
  const confirm = vi.fn().mockResolvedValue(true);
  let unsafe: () => boolean | string = () => false;
  const context = shellContext({ confirm, guardLeave: (check) => { unsafe = check; return () => {}; } });
  app = mount(JobsPage, { target, props, context });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByRole('button', { name: 'Daily PR & Review Digest' }).click();
  const name = page.getByLabelText('Job name');
  const create = page.getByRole('button', { name: 'Create job', exact: true });
  const cancel = page.getByRole('button', { name: 'Cancel' });
  const templates = page.getByRole('tab', { name: /Starter Templates/ });
  const row = page.getByRole('button', { name: /ci-triage/ });
  state.pendingCsrf = csrf.promise;
  state.nextError = { pathMatch: '/conn-1/jobs', method: 'POST', status: 409, code: 'JOB_NAME_TAKEN', title: 'Taken' };
  const baseline = calls.length;
  await create.click();
  target.querySelector('form')!.requestSubmit();
  expect(calls.slice(baseline).filter(({ url }) => url === '/api/auth/csrf')).toHaveLength(1);
  for (const control of [name, create, cancel, templates, row, page.getByLabelText(/Session instructions \(Markdown/),
    page.getByLabelText('Target repository & branch'), page.getByRole('button', { name: 'Hourly' })]) {
    await expect.element(control).toBeDisabled();
  }
  await userEvent.keyboard('{Escape}');
  expect(confirm).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  csrf.resolve();
  await expect.poll(() => writes).toEqual(['POST /api/connections/conn-1/jobs']);
  expect(unsafe()).toMatch(/won.t cancel|cannot cancel/i);
  await expect.element(page.getByText(/Creating job/)).toBeVisible();
  await expect.element(cancel).toBeDisabled();
  await expect.element(name).toBeDisabled();
  await expect.element(templates).toBeDisabled();
  post.resolve();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/already exists/i);
  await expect.element(name).toHaveValue('daily-pr-digest');
  await expect.element(cancel).toBeEnabled();
  await expect.element(row).toBeEnabled();
  await name.fill('review-digest');
  await create.click();
  await expect.element(page.getByRole('heading', { name: 'review-digest' })).toBeVisible();
  expect(unsafe()).toBe(false);
  expect(writes).toHaveLength(2);
});

it('never sends a job creation when the owner leaves before CSRF arrives', async () => {
  const csrf = Promise.withResolvers<void>();
  const state: MockServerState = { jobs: [], repositories: [makeRepo()] };
  const { calls, writes } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByLabelText('Job name').fill('before-leaving');
  state.pendingCsrf = csrf.promise;
  const baseline = calls.length;
  await page.getByRole('button', { name: 'Create job', exact: true }).click();
  expect(calls.slice(baseline).some(({ url }) => url === '/api/auth/csrf')).toBe(true);
  await unmount(app);
  app = undefined;
  csrf.resolve();
  await new Promise(requestAnimationFrame);
  expect(writes).toEqual([]);
});

it('rechecks the selected repository after CSRF rather than sending a job to a changed target', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const jobs = makeSeededJobs();
  jobs[1]!.executions.push(makeExecution({ outcome: 'running', finishedAt: null }));
  const repo = makeRepo();
  const state: MockServerState = { jobs, repositories: [repo] };
  const { writes } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByLabelText('Job name').fill('reviewed-for-a');
  const csrf = Promise.withResolvers<void>();
  state.pendingCsrf = csrf.promise;
  await page.getByRole('button', { name: 'Create job', exact: true }).click();
  state.repositories = [makeRepo({ repositoryId: 'repo-b', name: 'org/repo-b' })];
  await vi.advanceTimersByTimeAsync(5_000);
  csrf.resolve();
  await new Promise(requestAnimationFrame);
  expect(writes).toEqual([]);
  await expect.element(page.getByLabelText('Job name')).toHaveValue('reviewed-for-a');
  await expect.element(page.getByLabelText('Target repository & branch')).toHaveValue('');
  await expect.element(page.getByRole('button', { name: 'Cancel' })).toBeEnabled();
});

it('does not let a pending template creation close a newer blank job', async () => {
  const post = Promise.withResolvers<void>();
  const { writes } = installMockApi({ jobs: [], repositories: [makeRepo()], pendingSave: post.promise });
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: 'Use this template' }).click();
  await expect.poll(() => writes).toEqual(['POST /api/connections/conn-1/jobs']);
  const open = page.getByRole('button', { name: 'New job', exact: true });
  expect(open.element()).toBeDisabled();
  await expect.element(page.getByLabelText('Template target repository')).toBeDisabled();
  await expect.element(page.getByRole('tab', { name: /My Jobs/ })).toBeDisabled();
  post.resolve();
  await expect.element(page.getByRole('heading', { name: 'nightly-ci-triage' })).toBeVisible();
  await open.click();
  await expect.element(page.getByLabelText('Job name')).toHaveValue('');
  expect(writes).toHaveLength(1);
});

it.each(['runtime', 'output policy', 'reasoning effort'])('asks before a recipe replaces an edit to just the %s', async (field) => {
  const { writes } = installMockApi({ jobs: [], repositories: [makeRepo()] });
  const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm }) });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByRole('button', { name: 'Nightly CI Failure Triage' }).click();
  const effort = page.getByLabelText('New job reasoning effort');
  const runtime = page.getByRole('button', { name: 'GitHub-managed' });
  const policy = page.getByRole('button', { name: 'Draft PR' });
  if (field === 'reasoning effort') await effort.selectOptions('high');
  else await (field === 'runtime' ? runtime : policy).click();

  const recipe = page.getByRole('button', { name: 'Daily PR & Review Digest' });
  await recipe.click();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ cancelLabel: 'Keep editing', confirmLabel: 'Replace edits' }));
  await expect.element(page.getByLabelText('Job name')).toHaveValue('nightly-ci-triage');
  if (field === 'reasoning effort') await expect.element(effort).toHaveValue('high');
  else await expect.element(field === 'runtime' ? runtime : policy).toHaveAttribute('aria-pressed', 'true');

  await recipe.click();
  await expect.element(page.getByLabelText('Job name')).toHaveValue('daily-pr-digest');
  await expect.element(effort).toHaveValue('low');
  await expect.element(page.getByRole('button', { name: 'Factory-managed' })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByRole('button', { name: 'Report only' })).toHaveAttribute('aria-pressed', 'true');
  expect(writes).toEqual([]);
});

it('keeps a GitHub-managed recipe editable until Create job activates the reviewed contract', async () => {
  const repo = makeRepo({ connectionId: 'conn-b', repositoryId: 'repo-b', name: 'org/repo-b' });
  const existing = {
    ...makeSeededJobs()[0]!, connectionId: repo.connectionId, repositoryId: repo.repositoryId,
    targetRepo: repo.name, id: 'weekly-dep-audit', name: 'weekly-dep-audit',
  };
  const { calls, writes } = installMockApi({ jobs: [existing], repositories: [makeRepo(), repo] });
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: async () => true }) });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  const model = page.getByLabelText('Model & reasoning effort');
  await model.selectOptions('claude-haiku-4.5');
  await page.getByLabelText('Target repository & branch').selectOptions('conn-b');
  await page.getByLabelText('New job target branch').fill('release/v2');
  await page.getByRole('button', { name: 'Factory-managed' }).click();
  await page.getByRole('button', { name: 'Report only' }).click();
  await page.getByRole('button', { name: 'Weekly Dependency & CVE Audit' }).click();

  expect(writes).toEqual([]);
  await expect.element(page.getByLabelText('Job name')).toHaveValue('weekly-dep-audit-2');
  await expect.element(page.getByLabelText('Short description')).toHaveDisplayValue(/lockfiles/);
  await expect.element(page.getByLabelText('Target repository & branch')).toHaveValue('conn-b');
  await expect.element(page.getByLabelText('New job target branch')).toHaveValue('release/v2');
  await expect.element(model).toHaveValue('claude-haiku-4.5');
  await expect.element(page.getByLabelText(/Schedule \(5-field cron\)/)).toHaveValue('0 9 * * 1');
  await expect.element(page.getByLabelText('New job timezone')).toHaveValue('UTC');
  await expect.element(page.getByRole('button', { name: 'GitHub-managed' })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByRole('button', { name: 'Draft PR' })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByText(/creates a tracking issue with your instructions and assigns it to Copilot/)).toBeVisible();
  await expect.element(page.getByText(/job\.yaml.*versions\/v1\.yaml.*artifact branch.*activates/i)).toBeVisible();
  const instructions = page.getByLabelText(/Session instructions \(Markdown/);
  await expect.element(instructions).toHaveDisplayValue(/^# Weekly Dependency & CVE Audit/);
  await instructions.fill('Review the lockfile on the release branch.');
  expect(writes).toEqual([]);
  await page.getByRole('button', { name: 'Create job', exact: true }).click();
  expect(writes).toEqual(['POST /api/connections/conn-b/jobs']);
  expect(calls.find(({ url }) => url === '/api/connections/conn-b/jobs')?.body).toMatchObject({
    name: 'weekly-dep-audit-2',
    versionNote: 'Initial version',
    instructions: 'Review the lockfile on the release branch.',
    contract: {
      runtime: 'github_managed', outputPolicy: 'draft_pr', targetBranch: 'release/v2', cron: '0 9 * * 1',
      timezone: 'UTC', reasoningEffort: 'high', model: 'claude-haiku-4.5', skills: [], mcpServers: [],
    },
  });
});

it('protects a quick-filled draft even before any typing', async () => {
  const { writes } = installMockApi({ jobs: [], repositories: [makeRepo()] });
  const confirm = vi.fn().mockResolvedValue(false);
  let unsafe: () => boolean | string = () => false;
  const context = shellContext({ confirm, guardLeave: (check) => { unsafe = check; return () => {}; } });
  app = mount(JobsPage, { target, props, context });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByRole('button', { name: 'Daily PR & Review Digest' }).click();
  expect(unsafe()).toBe(true);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByLabelText('Job name')).toHaveValue('daily-pr-digest');
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Discard job' }));
  confirm.mockResolvedValue(true);
  await userEvent.keyboard('{Escape}');
  expect(unsafe()).toBe(false);
  expect(writes).toEqual([]);
});

it('keeps the New Job repository and branch when filling factory-managed recipes', async () => {
  const repoA = makeRepo({ connectionId: 'conn-a', repositoryId: 'repo-a', name: 'org/repo-a' });
  const repoB = makeRepo({ connectionId: 'conn-b', repositoryId: 'repo-b', name: 'org/repo-b' });
  const state: MockServerState = {
    jobs: [],
    repositories: [repoA, repoB],
  };
  const { calls, writes } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();

  await page.getByRole('button', { name: 'New job' }).click();
  await page.getByLabelText('Target repository & branch').selectOptions('conn-b');
  await page.getByLabelText('New job target branch').fill('release/v2');
  await page.getByRole('button', { name: 'Nightly CI Failure Triage' }).click();
  expect(writes).toEqual([]);
  await expect.element(page.getByText(/You choose which issues to publish/)).toBeVisible();
  await page.getByRole('button', { name: 'Create job', exact: true }).click();
  const createCall = calls.find((c) => c.method === 'POST' && c.url === '/api/connections/conn-b/jobs');
  expect(createCall).toBeDefined();
  expect((createCall?.body?.['contract'] as Record<string, unknown>)?.['targetBranch']).toBe('release/v2');
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-b');
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('release/v2');

  // Blank branch falls back to 'main' on the selected repository
  await page.getByRole('button', { name: 'New job' }).click();
  await page.getByLabelText('Target repository & branch').selectOptions('conn-b');
  await page.getByLabelText('New job target branch').fill('   ');
  await page.getByRole('button', { name: 'Daily PR & Review Digest' }).click();
  await expect.element(page.getByLabelText('New job target branch')).toHaveValue('   ');
  expect(writes).toHaveLength(1);
  await expect.element(page.getByText(/saves the report on the artifact branch/)).toBeVisible();
  await page.getByRole('button', { name: 'Create job', exact: true }).click();
  const fallbackCall = calls.filter((c) => c.method === 'POST' && c.url === '/api/connections/conn-b/jobs').at(-1);
  expect((fallbackCall?.body?.['contract'] as Record<string, unknown>)?.['targetBranch']).toBe('main');
});

it('limits the hygiene template to timestamped open issues in the supplied snapshot', async () => {
  const { calls, writes } = installMockApi({ jobs: [], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: /Stale .*Hygiene/ }).click();
  expect(writes).toEqual([]);
  await page.getByRole('button', { name: 'Create job from template' }).click();
  const body = calls.find(({ url }) => url === '/api/connections/conn-1/jobs')?.body;
  expect(body).toMatchObject({
    contract: { runtime: 'factory_managed', outputPolicy: 'report_only' },
    description: expect.stringMatching(/open issues.*snapshot/i),
    instructions: expect.stringMatching(/updatedAt/),
  });
  expect([body?.['name'], body?.['description'], body?.['instructions']].join(' ')).not.toMatch(/branch|superseded/i);
});

it('displays and preserves non-preset IANA timezones in the contract editor', async () => {
  const base = makeSeededJobs()[0]!;
  const tokyoJob: JobDto = {
    ...base,
    contract: { ...base.contract, timezone: 'Asia/Tokyo' },
  };
  const state: MockServerState = {
    jobs: [tokyoJob],
    repositories: [makeRepo()],
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByLabelText('Timezone')).toHaveValue('Asia/Tokyo');

  // Make an unrelated contract edit (and clear branch to verify fallback to 'main'); Asia/Tokyo must be preserved
  await page.getByRole('button', { name: 'High' }).click();
  await page.getByLabelText('Target branch').fill('   ');
  await page.getByRole('button', { name: 'Save contract' }).click();

  const patchCall = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/contract'));
  expect((patchCall?.body?.['contract'] as Record<string, unknown>)?.['timezone']).toBe('Asia/Tokyo');
  expect((patchCall?.body?.['contract'] as Record<string, unknown>)?.['targetBranch']).toBe('main');
  await expect.element(page.getByLabelText('Timezone')).toHaveValue('Asia/Tokyo');
});

it('retains both draft panes when Sync discovers a new revision and a filtered execution', async () => {
  const job = makeSeededJobs()[1]!;
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const branch = page.getByLabelText('Target branch');
  const instructions = page.getByLabelText('Session instructions in Markdown');
  const note = page.getByLabelText('Version change note');
  await branch.fill('release');
  await instructions.fill('Draft digest');
  await note.fill('Pending revision');
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  const ledger = page.getByRole('region', { name: 'Execution ledger' });
  await expect.element(ledger.getByText('No executions recorded yet.')).toBeVisible();
  await ledger.getByRole('button', { name: 'Failed', exact: true }).click();
  job.updatedAt = '2026-12-15T10:00:00Z';
  job.currentVersion = 2;
  job.versions.push({ ...job.versions[0]!, version: 2, instructions: 'Different published digest' });
  job.executions.push(makeExecution({ number: 1, version: 2 }));
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(ledger.getByText('No job runs match this filter.')).toBeVisible();
  await page.getByRole('tab', { name: 'Instructions (v2)' }).click();
  await expect.element(page.getByText(/Viewing historical version v1/)).toBeVisible();
  await expect.element(branch).toHaveValue('release');
  await expect.element(instructions).toHaveValue('Draft digest');
  await expect.element(note).toHaveValue('Pending revision');
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await expect.element(instructions).toHaveValue('Different published digest');
});

it('reviewing a build reload preserves active and parked work', async () => {
  const drafts = createDrafts();
  const context = shellContext({ drafts });
  const job = makeSeededJobs()[0]!;
  const { spy } = installMockApi({ jobs: [job], repositories: [makeRepo()] });
  const pulse = createShellPulse();
  const reload = vi.fn();
  const banners = mount(ShellBanners, { target, context, props: { pulse, reload, refresh: vi.fn() } });
  try {
    drafts.forConnection(job.connectionId).put('issue', { title: 'Parked item' }, 'Issues');
    app = mount(JobsPage, { target, props, context });
    const note = page.getByLabelText('Version change note');
    await note.fill('Local note');
    pulse.recordInitialBuild('old');
    spy.mockResolvedValueOnce(Response.json({ revision: 'new' }));
    await pulse.checkBuildNow();
    await page.getByRole('button', { name: 'Reload when ready' }).click();
    expect(reload).not.toHaveBeenCalled();
    const review = page.getByRole('dialog', { name: 'Review drafts' });
    await expect.element(review.getByRole('link', { name: 'Issues' })).toHaveAttribute('href', '/issues');
    await expect.element(review.getByRole('link', { name: 'Jobs' })).toHaveAttribute('href', '/jobs');
    expect(review.element().textContent).not.toMatch(/Parked item|Local note/);
    await review.getByRole('button', { name: 'Stay' }).click();
    expect(drafts.areas()).toEqual(expect.arrayContaining(['Issues', 'Jobs']));
    expect(reload).not.toHaveBeenCalled();
    await expect.element(note).toHaveValue('Local note');
    await expect.element(page.getByRole('button', { name: 'Reload when ready' })).toHaveFocus();
    drafts.retireConnection(job.connectionId);
    drafts.queues.put('scroll:1', 210);
    expect(drafts.areas()).toEqual([]);
    await page.getByRole('button', { name: 'Reload when ready' }).click();
    expect(reload).toHaveBeenCalledOnce();
  } finally { await unmount(banners); pulse.dispose(); }
});

it('does not park repository edits after losing checked access during teardown', async () => {
  const drafts = createDrafts();
  const context = shellContext({ drafts });
  const job = makeSeededJobs()[0]!;
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props, context });
  const branch = page.getByLabelText('Target branch');
  const instructions = page.getByLabelText('Session instructions in Markdown');
  await branch.fill('local');
  expect(drafts.areas()).toEqual(['Jobs']);
  await branch.fill('main');
  expect(drafts.areas()).toEqual([]);
  await instructions.fill('Local edit');
  expect(drafts.areas()).toEqual(['Jobs']);
  await branch.fill('local');
  drafts.retireConnection(job.connectionId);
  await unmount(app);
  expect(drafts.areas()).toEqual([]);
  app = mount(JobsPage, { target, props, context });
  await expect.element(branch).toHaveValue('main');
  await expect.element(instructions).toHaveValue(job.versions[1]!.instructions);
});

it('recovers a parked contract and requires review before replacing a newer saved contract', async () => {
  const jobs = makeSeededJobs();
  const job = jobs[0]!;
  const { calls } = installMockApi({ jobs, repositories: [makeRepo()] });
  const drafts = createDrafts();
  const context = shellContext({ drafts });
  app = mount(JobsPage, { target, props, context });
  const branch = page.getByLabelText('Target branch');
  const save = page.getByRole('button', { name: 'Save contract' });
  await branch.fill('local-release');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  expect(drafts.areas()).toEqual(['Jobs']);
  job.updatedAt = '2026-12-15T10:00:00Z';
  job.contract = { ...job.contract, targetBranch: 'published-elsewhere' };
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await expect.element(branch).toHaveValue('local-release');
  await expect.element(save).toBeDisabled();
  await expect.element(page.getByRole('alert')).toMatchTextContent('published-elsewhere');
  await unmount(app);
  app = mount(JobsPage, { target, props, context });
  await expect.element(branch).toHaveValue('local-release');
  await expect.element(save).toBeDisabled();
  await page.getByRole('button', { name: 'Keep my contract' }).click();
  expect(calls.filter(({ method }) => method === 'PATCH')).toHaveLength(0);
  await save.click();
  await expect.element(page.getByText('Saved execution contract for ci-triage.')).toBeVisible();
  expect(drafts.areas()).toEqual([]);
  expect(calls.find(({ method }) => method === 'PATCH')?.body).toMatchObject({
    expectedUpdatedAt: job.updatedAt, contract: { targetBranch: 'local-release' },
  });
});

it('keeps a parked draft editable when only the job instructions advanced', async () => {
  const jobs = makeSeededJobs();
  const job = jobs[0]!;
  installMockApi({ jobs, repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const branch = page.getByLabelText('Target branch');
  await branch.fill('release');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  job.updatedAt = '2026-12-15T10:00:00Z';
  job.currentVersion = 3;
  job.versions.push({ ...job.versions[1]!, version: 3, instructions: 'Updated instructions' });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await expect.element(page.getByLabelText('Session instructions in Markdown')).toHaveValue('Updated instructions');
  await expect.element(branch).toHaveValue('release');
  await expect.element(page.getByRole('button', { name: 'Save contract' })).toBeEnabled();
  await page.getByRole('button', { name: 'Revert' }).click();
  await expect.element(branch).toHaveValue('main');
});

it('marks and discards instruction edits against the selected historical version, not the latest', async () => {
  const job = makeSeededJobs()[0]!;
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const tab = page.getByRole('tab', { name: /Instructions/ });
  const editor = page.getByLabelText('Session instructions in Markdown');
  const note = page.getByLabelText('Version change note');
  const discard = page.getByRole('button', { name: 'Discard edits' });
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await expect.element(tab).not.toHaveClass('dirty');
  await expect.element(discard).not.toBeInTheDocument();
  await editor.fill(job.versions[1]!.instructions);
  await expect.element(tab).toHaveClass('dirty');
  await note.fill('Temporary note');
  await discard.click();
  await expect.element(editor).toHaveValue('# Triage\n\nCheck workflows.');
  await expect.element(note).toHaveValue('');
  await expect.element(tab).not.toHaveClass('dirty');
  await expect.element(page.getByText(/Viewing historical version v1/)).toBeVisible();
});

it.each(['Control', 'Meta'])('saves only valid edits to historical instructions with %s+S', async (modifier) => {
  const { calls } = installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const editor = page.getByLabelText('Session instructions in Markdown');
  const save = page.getByRole('button', { name: 'Save as v3' });
  const shortcut = `{${modifier}>}s{/${modifier}}`;
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await expect.element(save).toBeEnabled();
  await editor.click();
  await userEvent.keyboard(shortcut);
  await editor.fill(' ');
  await expect.element(save).toBeDisabled();
  await userEvent.keyboard(shortcut);
  expect(calls.some(({ url }) => url.endsWith('/versions'))).toBe(false);

  await editor.fill('Revised triage');
  await page.getByLabelText('Version change note').fill('Based on v1');
  await userEvent.keyboard(shortcut);
  await expect.element(page.getByText('Saved ci-triage instructions as v3.')).toBeVisible();
  expect(calls.find(({ url }) => url.endsWith('/versions'))?.body).toMatchObject({
    expectedVersion: 2, instructions: 'Revised triage', note: 'Based on v1',
  });
});

it('reopens parked instructions and their note on the original version after another job was selected', async () => {
  const jobs = makeSeededJobs();
  const job = jobs[0]!;
  const { calls } = installMockApi({ jobs, repositories: [makeRepo()] });
  const context = shellContext({});
  app = mount(JobsPage, { target, props, context });
  const editor = page.getByLabelText('Session instructions in Markdown');
  const note = page.getByLabelText('Version change note');
  await editor.fill('Local triage instructions');
  await note.fill('Pending revision');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  job.currentVersion = 3;
  job.versions.push({ ...job.versions[1]!, version: 3, instructions: 'Published elsewhere' });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await expect.element(editor).toHaveValue('Local triage instructions');
  await expect.element(note).toHaveValue('Pending revision');
  await expect.element(page.getByText(/Viewing historical version v2/)).toBeVisible();
  await page.getByRole('button', { name: 'v3', exact: true }).click();
  await expect.element(editor).toHaveValue('Published elsewhere');
  await expect.element(note).toHaveValue('');
  await unmount(app);
  app = mount(JobsPage, { target, props, context });
  await expect.element(editor).toHaveValue('Local triage instructions');
  await page.getByRole('button', { name: 'Save as v4' }).click();
  await expect.element(page.getByText('Saved ci-triage instructions as v4.')).toBeVisible();
  expect(calls.find(({ url }) => url.endsWith('/versions'))?.body).toMatchObject({
    expectedVersion: 3, instructions: 'Local triage instructions', note: 'Pending revision',
  });
});

it('keeps a delayed contract save on its originating job without losing later changes on either job', async () => {
  const pending = Promise.withResolvers<void>();
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()], pendingSave: pending.promise });
  app = mount(JobsPage, { target, props });
  const branch = page.getByLabelText('Target branch');
  await branch.fill('submitted');
  await page.getByRole('button', { name: 'Save contract' }).click();
  await branch.fill('triage-next');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  await branch.fill('digest-next');
  pending.resolve();
  await expect.element(page.getByRole('button', { name: 'Resume' })).toBeEnabled();
  await expect.element(branch).toHaveValue('digest-next');
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await expect.element(branch).toHaveValue('triage-next');
  await page.getByRole('button', { name: 'Revert' }).click();
  await expect.element(branch).toHaveValue('submitted');
});

it('only clears the submitted job version when its instructions finish saving in the background', async () => {
  const pending = Promise.withResolvers<void>();
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()], pendingSave: pending.promise });
  app = mount(JobsPage, { target, props });
  const editor = page.getByLabelText('Session instructions in Markdown');
  const note = page.getByLabelText('Version change note');
  await editor.fill('Submitted triage');
  await note.fill('Triage update');
  await page.getByRole('button', { name: 'Save as v3' }).click();
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await editor.fill('Earlier triage draft');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  await editor.fill('Unrelated digest');
  pending.resolve();
  await expect.element(page.getByRole('button', { name: 'Resume' })).toBeEnabled();
  await expect.element(editor).toHaveValue('Unrelated digest');
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await expect.element(editor).toHaveValue('Earlier triage draft');
  await expect.element(page.getByText(/Viewing historical version v1/)).toBeVisible();
  await page.getByRole('button', { name: 'v3', exact: true }).click();
  await expect.element(editor).toHaveValue('Submitted triage');
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await expect.element(note).toHaveValue('');
  await expect.element(editor).toHaveValue('# Triage\n\nCheck workflows.\nInclude repro command.');
});

it('keeps the selected instruction version and newer text when a save advances the latest version', async () => {
  const pending = Promise.withResolvers<void>();
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()], pendingSave: pending.promise });
  app = mount(JobsPage, { target, props });
  const editor = page.getByLabelText('Session instructions in Markdown');
  await editor.fill('Sent for save');
  await page.getByRole('button', { name: 'Save as v3' }).click();
  await editor.fill('Later unsubmitted edit');
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  pending.resolve();
  await expect.element(page.getByRole('tab', { name: 'Instructions (v3)' })).toBeVisible();
  await expect.element(editor).toHaveValue('# Triage\n\nCheck workflows.');
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await expect.element(editor).toHaveValue('Later unsubmitted edit');
});

it('can restore the contract with its draft after narrowing an expanded studio', async () => {
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const branch = page.getByLabelText('Target branch');
  await branch.fill('pending');
  await page.getByRole('button', { name: 'Expand' }).click();
  await expect.element(branch).not.toBeInTheDocument();
  await page.viewport(390, 844);
  const restore = page.getByRole('button', { name: 'Show contract' });
  await expect.element(restore).toBeVisible();
  await restore.click();
  await expect.element(branch).toHaveValue('pending');
  await expect.element(page.getByRole('button', { name: 'Expand' })).toHaveFocus();
});

it('preserves unsaved edits in the untouched pane when saving contract or instructions on the same job', async () => {
  const state: MockServerState = {
    jobs: [makeSeededJobs()[0]!],
    repositories: [makeRepo()],
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();

  // Direction 1: Unsaved instructions + changeNote survive saving the contract
  const editor = page.getByLabelText('Session instructions in Markdown');
  const noteInput = page.getByLabelText('Version change note');
  await editor.fill('# Unsaved instruction edits');
  await noteInput.fill('Pending instruction note');

  await page.getByLabelText('Target branch').fill('staging');
  await page.getByRole('button', { name: 'Save contract' }).click();
  await expect.element(page.getByText('Saved execution contract for ci-triage.')).toBeVisible();
  expect(calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/contract'))).toBe(true);
  await expect.element(editor).toHaveValue('# Unsaved instruction edits');
  await expect.element(noteInput).toHaveValue('Pending instruction note');

  // Direction 2: Unsaved contract edits survive saving a new instruction version
  await page.getByLabelText('Target branch').fill('canary');
  await expect.element(page.getByText('Unsaved contract changes')).toBeVisible();

  await page.getByRole('button', { name: 'Save as v3' }).click();
  await expect.element(page.getByText('Saved ci-triage instructions as v3.')).toBeVisible();
  expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/versions'))).toBe(true);
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('canary');
  await expect.element(page.getByText('Unsaved contract changes')).toBeVisible();
  await expect.element(noteInput).toHaveValue('');
});

it('projects synced jobs immediately after Initialize and Recheck when ready, and falls back to GET /api/jobs otherwise', async () => {
  const uninitRepo = makeRepo({
    connectionId: 'conn-init-2',
    repositoryId: 'repo-init-2',
    name: 'org/init-repo',
    artifactBranch: null,
  });
  const recoveryRepo = makeRepo({
    connectionId: 'conn-rec-2',
    repositoryId: 'repo-rec-2',
    name: 'org/rec-repo',
    artifactBranch: {
      connectionId: 'conn-rec-2',
      branchName: null,
      ownerAlias: null,
      state: 'needs_recovery',
      reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
      rootCommitSha: null,
      lastFactoryCommitSha: null,
      observedHeadSha: null,
      lastVerifiedAt: null,
    },
  });

  const initSyncedJob: JobDto = {
    ...makeSeededJobs()[1]!,
    id: 'adopted-from-init',
    connectionId: 'conn-init-2',
    repositoryId: 'repo-init-2',
    targetRepo: 'org/init-repo',
    name: 'adopted-from-init',
    status: 'active',
  };
  const recheckSyncedJob: JobDto = {
    ...makeSeededJobs()[1]!,
    id: 'adopted-from-recheck',
    connectionId: 'conn-rec-2',
    repositoryId: 'repo-rec-2',
    targetRepo: 'org/rec-repo',
    name: 'adopted-from-recheck',
    status: 'active',
  };

  let initReady = false;
  let recheckReady = false;
  const state: MockServerState = {
    jobs: [],
    repositories: [uninitRepo, recoveryRepo],
    onBranchAction: (connId, action) => {
      if (action === 'initialize') {
        if (!initReady) {
          return {
            connectionId: connId,
            branchName: 'software-factory-artifacts-owner',
            ownerAlias: 'owner',
            state: 'unavailable',
            reasonCode: 'EMPTY_REPOSITORY',
            rootCommitSha: null,
            lastFactoryCommitSha: null,
            observedHeadSha: null,
            lastVerifiedAt: null,
          };
        }
        return makeRepo({ connectionId: connId }).artifactBranch!;
      }
      if (action === 'recheck') {
        if (!recheckReady) {
          return recoveryRepo.artifactBranch!;
        }
        return makeRepo({ connectionId: connId }).artifactBranch!;
      }
      return makeRepo({ connectionId: connId }).artifactBranch!;
    },
    onSync: (body) => {
      if (body?.['connectionId'] === 'conn-init-2') {
        state.jobs = [...state.jobs, initSyncedJob];
      } else if (body?.['connectionId'] === 'conn-rec-2') {
        state.jobs = [...state.jobs, recheckSyncedJob];
      }
      return { items: state.jobs, repositories: state.repositories, syncedCount: 1 };
    },
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  const branchStatus = page.getByRole('region', { name: 'Artifact branch status' });
  await expect.element(branchStatus.getByText('org/init-repo')).toBeVisible();
  await expect.element(branchStatus.getByText('org/rec-repo')).toBeVisible();

  // Recheck returning non-ready falls back to GET /api/jobs without calling POST /api/jobs/sync
  const getBeforeRecheck = calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length;
  await page.getByRole('button', { name: 'Recheck' }).first().click();
  await expect.element(page.getByText('Rechecked artifact branch for org/rec-repo.')).toBeVisible();
  expect(calls.filter((c) => c.method === 'POST' && c.url === '/api/jobs/sync')).toHaveLength(0);
  expect(calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length).toBe(getBeforeRecheck + 1);

  // Now Recheck returns ready -> calls POST /api/jobs/sync with { connectionId: 'conn-rec-2' } and immediately projects job
  recheckReady = true;
  await page.getByRole('button', { name: 'Recheck' }).first().click();
  await expect.element(page.getByRole('heading', { name: 'adopted-from-recheck', level: 2 })).toBeVisible();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/jobs/sync' && c.body?.['connectionId'] === 'conn-rec-2')).toBe(true);

  // Initialize returning non-ready falls back to GET /api/jobs without calling POST /api/jobs/sync
  const syncCountBeforeInit = calls.filter((c) => c.method === 'POST' && c.url === '/api/jobs/sync').length;
  const getBeforeInit = calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length;
  await page.getByRole('button', { name: 'Initialize artifact branch' }).first().click();
  await expect.element(page.getByText('Initialized artifact branch for org/init-repo.')).toBeVisible();
  expect(calls.filter((c) => c.method === 'POST' && c.url === '/api/jobs/sync')).toHaveLength(syncCountBeforeInit);
  expect(calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length).toBe(getBeforeInit + 1);

  // Reset org/init-repo back to uninitialized and Initialize returning ready -> syncs & projects immediately
  state.repositories = state.repositories.map((r) => (r.connectionId === 'conn-init-2' ? { ...r, artifactBranch: null } : r));
  await unmount(app);
  app = undefined;

  initReady = true;
  app = mount(JobsPage, { target, props });
  await expect.element(branchStatus.getByText('org/init-repo')).toBeVisible();
  await page.getByRole('button', { name: 'Initialize artifact branch' }).first().click();
  await expect.element(page.getByRole('button', { name: /adopted-from-init/ })).toBeVisible();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/jobs/sync' && c.body?.['connectionId'] === 'conn-init-2')).toBe(true);
});

it('renders a non-clickable Publishing… status chip for drafts currently being published', async () => {
  const base = makeSeededJobs()[0]!;
  const publishingJob: JobDto = {
    ...base,
    executions: [
      makeExecution({
        runKey: 'sched-20261210T0730Z',
        number: 1,
        outcome: 'needs_decision',
        drafts: [
          {
            id: 'draft-inflight',
            kind: 'issue',
            title: 'In-flight draft issue',
            summary: 'Currently being published by an instance.',
            body: 'Body text',
            labels: ['bug'],
            status: 'publishing',
            publishedAt: null,
            publishedUrl: null,
            publishedNumber: null,
            publishClaimedBy: 'inst-other',
            publishClaimExpiresAt: '2026-12-10T10:20:00Z',
          },
        ],
      }),
    ],
  };

  installMockApi({ jobs: [publishingJob], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();
  await expect.element(page.getByRole('region', { name: 'Pinned output' })).toBeVisible();
  await expect.element(page.getByText('In-flight draft issue')).toBeVisible();
  await expect.element(page.getByText('Publishing…')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Publish to GitHub' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
});

it('paginates drift review files and keeps Acknowledge drift disabled until all changed files are loaded', async () => {
  const driftedRepo = makeRepo({
    connectionId: 'conn-paged',
    name: 'org/paged-drift-repo',
    artifactBranch: {
      connectionId: 'conn-paged',
      branchName: 'software-factory-artifacts-owner',
      ownerAlias: 'owner',
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      rootCommitSha: 'a'.repeat(40),
      lastFactoryCommitSha: 'b'.repeat(40),
      observedHeadSha: 'c'.repeat(40),
      lastVerifiedAt: '2026-12-10T09:00:00Z',
    },
  });

  const page1: ArtifactBranchDriftResponse = {
    baseSha: 'b'.repeat(40),
    headSha: 'c'.repeat(40),
    valid: true,
    totalFiles: 2,
    offset: 0,
    limit: 1,
    hasMore: true,
    truncated: true,
    omittedCount: 1,
    files: [{
      path: 'jobs/job-a/job.yaml',
      status: 'modified',
      patch: '-status: active\n+status: paused',
      valid: true,
      validationError: null,
    }],
  };
  const page2: ArtifactBranchDriftResponse = {
    baseSha: 'b'.repeat(40),
    headSha: 'c'.repeat(40),
    valid: true,
    totalFiles: 2,
    offset: 1,
    limit: 1,
    hasMore: false,
    truncated: false,
    omittedCount: 0,
    files: [{
      path: 'jobs/job-b/job.yaml',
      status: 'added',
      patch: '+name: job-b',
      valid: true,
      validationError: null,
    }],
  };

  let truncatedFinal = false;
  const state: MockServerState = {
    jobs: [],
    repositories: [driftedRepo],
    onGetDrift: (_connId, offset) => {
      if (truncatedFinal) {
        return {
          ...page2,
          files: [page1.files[0]!, page2.files[0]!],
          totalFiles: 5,
          offset: 0,
          hasMore: false,
          truncated: true,
          omittedCount: 3,
        };
      }
      return offset === 0 ? page1 : page2;
    },
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByText('org/paged-drift-repo')).toBeVisible();

  await page.getByRole('button', { name: 'Review drift' }).click();
  await expect.element(page.getByText('Showing 1 of 2 changed files')).toBeVisible();
  await expect.element(page.getByRole('dialog', { name: /Drift review/ })).toBeVisible();
  await expect.element(page.getByText('jobs/job-a/job.yaml')).toBeVisible();
  await expect.element(page.getByText('Load all remaining changed files before acknowledging drift.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeDisabled();

  await page.getByRole('button', { name: 'Load all remaining files' }).click();
  expect(calls.some((c) => c.method === 'GET' && c.url === '/api/connections/conn-paged/artifacts/branch/drift?offset=1')).toBe(true);
  await expect.element(page.getByText('Showing 2 of 2 changed files')).toBeVisible();
  await expect.element(page.getByText('jobs/job-a/job.yaml')).toBeVisible();
  await expect.element(page.getByText('jobs/job-b/job.yaml')).toBeVisible();
  await page.getByRole('button', { name: 'Jump to jobs/job-b/job.yaml' }).click();
  expect(document.activeElement?.textContent).toContain('jobs/job-b/job.yaml');
  await expect.element(page.getByRole('button', { name: 'Load more files' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeEnabled();

  await page.getByRole('button', { name: 'Close' }).click();

  // Finishing pagination must not hide an unavailable comparison from an earlier page.
  page1.files[0]!.patch = null;
  page1.reviewUrl = page2.reviewUrl = `https://github.com/org/paged-drift-repo/compare/${page1.baseSha}..${page1.headSha}`;
  await page.getByRole('button', { name: 'Review drift' }).click();
  await page.getByRole('button', { name: 'Load all remaining files' }).click();
  await expect.element(page.getByText('Showing 2 of 2 changed files')).toBeVisible();
  expect(page.getByRole('button', { name: 'Acknowledge drift' }).element()).toBeDisabled();
  await expect.element(page.getByText(/Diff unavailable/)).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Compare on GitHub' }))
    .toHaveAttribute('href', `https://github.com/org/paged-drift-repo/compare/${page1.baseSha}..${page1.headSha}`);
  expect(calls.some((call) => call.url.endsWith('/acknowledge-drift'))).toBe(false);
  const reviewed = page.getByRole('checkbox', { name: /I reviewed/ });
  await reviewed.click();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeEnabled();
  await reviewed.click();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeDisabled();
  await reviewed.click();
  await page.getByRole('button', { name: 'Close' }).click();

  await page.getByRole('button', { name: 'Review drift' }).click();
  await expect.element(reviewed).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Load all remaining files' }).click();
  await expect.element(reviewed).not.toBeChecked();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeDisabled();
  await page.getByRole('button', { name: 'Close' }).click();

  // Fail closed when compare itself was truncated with omittedCount > 0 even when hasMore is false
  truncatedFinal = true;
  await page.getByRole('button', { name: 'Review drift' }).click();
  await expect.element(page.getByText('Load all remaining changed files before acknowledging drift.')).toBeVisible();
  await expect.element(reviewed).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeDisabled();
});

it('surfaces older runs with pending drafts beyond the latest 10 tiles and opens their Run Output on click', async () => {
  const base = makeSeededJobs()[0]!;
  const executions: JobExecutionDto[] = [
    makeExecution({
      runKey: 'sched-20261201T0730Z',
      number: 1,
      trigger: 'schedule',
      scheduledSlot: '2026-12-01T07:30:00Z',
      startedAt: '2026-12-01T07:30:00Z',
      outcome: 'needs_decision',
      summary: 'Old run with pending draft.',
      drafts: [
        {
          id: 'old-draft-1',
          kind: 'issue',
          title: 'Legacy regression from Run 1',
          summary: 'Needs owner review.',
          body: 'Detailed reproduction.',
          labels: ['ci'],
          status: 'pending',
          publishedAt: null,
          publishedUrl: null,
          publishedNumber: null,
        },
      ],
    }),
    ...Array.from({ length: 11 }, (_, idx) => {
      const num = idx + 2;
      const day = String(num).padStart(2, '0');
      return makeExecution({
        runKey: `sched-202612${day}T0730Z`,
        number: num,
        trigger: 'schedule',
        scheduledSlot: `2026-12-${day}T07:30:00Z`,
        startedAt: `2026-12-${day}T07:30:00Z`,
        outcome: 'succeeded',
        summary: `Run #${num} succeeded.`,
        drafts: [],
      });
    }),
  ];

  const jobWithOlderPending: JobDto = {
    ...base,
    executions,
  };

  installMockApi({ jobs: [jobWithOlderPending], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();

  await page.getByRole('tab', { name: 'Last job runs' }).click();
  const olderBtn = page.getByRole('button', { name: /Execution #1,/ });
  await expect.element(olderBtn).toBeVisible();
  await olderBtn.click();

  await expect.element(page.getByText('Execution #1')).toBeVisible();
  await expect.element(page.getByText('Legacy regression from Run 1')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Publish to GitHub' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Discard' })).toBeVisible();
});

it('offers only enabled models for new jobs and templates while preserving a saved model with unknown policy', async () => {
  const { spy, calls } = installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  const fetch = spy.getMockImplementation()!;
  spy.mockImplementation(async (input, init) => String(input).endsWith('/catalog') ? Response.json({
    models: [
      { id: 'claude-sonnet-4.6', policy: 'unknown' }, { id: 'unconfigured', policy: 'unconfigured' },
      { id: 'disabled', policy: 'disabled' }, { id: 'allowed', policy: 'enabled' },
    ],
  }) : fetch(input, init));
  app = mount(JobsPage, { target, props });
  const model = page.getByLabelText('Model & reasoning effort');
  await expect.element(model.getByRole('option', { name: 'allowed' })).toBeInTheDocument();
  await expect.element(model).toHaveValue('claude-sonnet-4.6');
  expect(model.getByRole('option').elements().map((o) => o.textContent)).toEqual(['allowed', 'claude-sonnet-4.6']);
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await expect.element(model).toHaveValue('allowed');
  expect(model.getByRole('option').elements()).toHaveLength(1);
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await expect.element(page.getByText('allowed', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Use this template' }).click();
  await expect.element(page.getByRole('heading', { name: 'nightly-ci-triage' })).toBeVisible();
  expect(calls.find(({ url }) => url === '/api/connections/conn-1/jobs')?.body).toMatchObject({ contract: { model: 'allowed' } });
});

it.each(['New job', 'Starter Templates'])('waits for the model catalog in %s and keeps the submitted model after a refusal', async (flow) => {
  const catalog = Promise.withResolvers<Response>(), csrf = Promise.withResolvers<void>();
  const state: MockServerState = { jobs: [], repositories: [makeRepo()] };
  const { spy, calls, writes } = installMockApi(state);
  const fetch = spy.getMockImplementation()!;
  spy.mockImplementation(async (input, init) => String(input).endsWith('/catalog') ? catalog.promise : fetch(input, init));
  app = mount(JobsPage, { target, props });
  const editable = flow === 'New job';
  if (editable) await page.getByRole('button', { name: 'New job', exact: true }).click();
  else await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: /Weekly Dependency & CVE Audit/ }).click();
  state.pendingCsrf = csrf.promise;
  const create = page.getByRole('button', { name: editable ? 'Create job' : 'Use this template', exact: true });
  if (editable) {
    const baseline = calls.length;
    target.querySelector('form')!.requestSubmit();
    await new Promise(requestAnimationFrame);
    expect(calls.slice(baseline).filter(({ url }) => url === '/api/auth/csrf')).toHaveLength(0);
  } else expect(page.getByRole('button', { name: 'Create job from template' }).element()).toBeDisabled();
  expect(create.element()).toBeDisabled();
  await expect.element(page.getByText(/wait for models/i)).toBeVisible();
  catalog.resolve(Response.json({ models: [{ id: 'delayed-model', policy: 'enabled' }, { id: 'other-model', policy: 'enabled' }] }));
  const model = page.getByLabelText('Model & reasoning effort');
  if (editable) await model.selectOptions('other-model');
  const shown = editable ? 'other-model' : 'delayed-model';
  state.nextError = { pathMatch: '/conn-1/jobs', status: 409, code: 'JOB_NAME_TAKEN', title: 'Taken' };
  await create.click();
  if (editable) await expect.element(model).toHaveValue(shown);
  else await expect.element(page.getByText(shown, { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
  csrf.resolve();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/already exists/i);
  expect(calls.at(-1)?.body).toMatchObject({ contract: { model: shown } });
  if (editable) await expect.element(model).toHaveValue(shown);
  else await expect.element(page.getByText(shown, { exact: true })).toBeVisible();
  await expect.element(create).toBeEnabled();
});

it('keeps the chosen runtime while job models load without reading owner libraries', async () => {
  const csrf = Promise.withResolvers<void>();
  const { calls } = installMockApi({ jobs: [], repositories: [makeRepo()], pendingCsrf: csrf.promise });
  app = mount(JobsPage, { target, props });
  await page.getByRole('button', { name: 'Create blank job' }).click();
  const model = page.getByLabelText('Model & reasoning effort');
  await expect.element(model).toBeDisabled();
  await expect.element(model).toMatchTextContent(/Loading models/);
  await page.getByLabelText('Job name').fill('weekly-fix');
  await page.getByRole('button', { name: 'GitHub-managed' }).click();
  await page.getByRole('button', { name: 'Draft PR' }).click();
  csrf.resolve();
  await expect.element(model).toHaveValue('claude-sonnet-4.6');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByRole('heading', { name: 'weekly-fix', level: 2 })).toBeVisible();
  expect(calls.filter(({ url }) => /^\/api\/settings\/(skills|mcp-servers)\b/.test(url))).toEqual([]);
  expect(calls.find(({ url }) => url === '/api/connections/conn-1/jobs')?.body).toMatchObject({
    contract: {
      runtime: 'github_managed', outputPolicy: 'draft_pr', model: 'claude-sonnet-4.6', skills: [], mcpServers: [],
    },
  });
});

it.each([
  ['an unavailable catalog', 'catalog', () => Response.json({ models: null }), /Copilot models are unavailable.*try again/i],
  ['a failed catalog read', 'catalog', () => new Response(null, { status: 503 }), /Copilot models are unavailable.*try again/i],
  ['a failed account read', 'accounts', () => new Response(null, { status: 503 }), /Copilot models are unavailable.*try again/i],
  ['an empty catalog', 'catalog', () => Response.json({ models: [] }), /No eligible models.*Settings/i],
  ['no enabled models', 'catalog', () => Response.json({ models: [{ id: 'unset', policy: 'unconfigured' }, { id: 'pending', policy: 'unknown' }] }), /No eligible models.*Settings/i],
  ['no linked account', 'accounts', () => Response.json({ items: [] }), /Link a Copilot account in Settings/],
  ['expired access', 'accounts', () => Response.json({ items: [{ id: 'acc-1', state: 'needs_auth' }] }), /Reconnect Copilot in Settings/],
  ['expired access found by inspection', 'catalog', () => Response.json({ code: 'COPILOT_REAUTH_REQUIRED' }, { status: 409 }), /Reconnect Copilot in Settings/],
] as const)('explains %s without clearing the saved model or blocking manual job entry', async (_, endpoint, reply, message) => {
  const { spy } = installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  const fetch = spy.getMockImplementation()!;
  spy.mockImplementation(async (input, init) => String(input).endsWith(`/${endpoint}`) ? reply() : fetch(input, init));
  app = mount(JobsPage, { target, props });
  const inspector = page.getByRole('region', { name: 'Job inspector' });
  await expect.element(inspector).toMatchTextContent(message);
  await expect.element(page.getByLabelText('Model & reasoning effort')).toHaveValue('claude-sonnet-4.6');
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await expect.element(inspector).toMatchTextContent(message);
  await expect.element(page.getByLabelText('Model & reasoning effort')).toHaveDisplayValue('Runtime default');
  await page.getByLabelText('Job name').fill('manual');
  await expect.element(page.getByRole('button', { name: 'Create job', exact: true })).toBeEnabled();
});

it('explains unsupported outputs without replacing a saved or new job choice', async () => {
  const { calls } = installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const runtime = page.getByRole('group', { name: 'Execution runtime' });
  await expect.element(runtime.getByRole('button', { name: 'Factory' })).toHaveAttribute('aria-pressed', 'true');
  await runtime.getByRole('button', { name: 'GitHub' }).click();
  await expect.element(page.getByRole('button', { name: 'Draft issues' })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByText(/GitHub-managed.*choose Draft PR/i)).toBeVisible();
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByRole('group', { name: 'New job runtime' }).getByRole('button', { name: 'Factory-managed' }).click();
  await page.getByRole('button', { name: 'Draft PR' }).click();
  await expect.element(page.getByText(/Factory-managed.*choose Report only/i)).toBeVisible();
  expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);
});

it('keeps an unknown skipped-slot reason inspectable without inventing a time for an invalid zone', async () => {
  const job = makeSeededJobs()[0]!;
  job.contract.timezone = 'Mars/Olympus';
  job.lastScheduleProblem = { code: 'OTHER_SCHEDULE_PROBLEM', at: '2026-12-10T07:30:00Z' };
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByText(/Choose a valid timezone/)).toBeVisible();
  await expect.element(page.getByRole('list', { name: 'Next scheduled times' })).not.toBeInTheDocument();
  await page.getByText('Schedule details').click();
  await expect.element(page.getByText('OTHER_SCHEDULE_PROBLEM')).toBeVisible();
  await page.getByLabelText('Timezone', { exact: true }).selectOptions('UTC');
  await page.getByLabelText('Schedule & timezone').fill('0 8 31 2 *');
  await expect.element(page.getByText(/No scheduled times/)).toBeVisible();
});

it('displays lastScheduleProblem inline inside the health header and safely handles empty versions', async () => {
  const base = makeSeededJobs()[0]!;
  const problematicJob: JobDto = {
    ...base,
    id: 'sched-problem-job',
    name: 'sched-problem-job',
    versions: [],
    executions: [],
    lastScheduleProblem: {
      code: 'CAPABILITY_UNAVAILABLE',
      at: '2026-12-10T07:30:00Z',
    },
  };

  installMockApi({ jobs: [problematicJob], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'sched-problem-job', level: 2 })).toBeVisible();
  await expect.element(page.getByText(/Last scheduled slot skipped.*UTC.*Check the artifact branch and runtime/)).toBeVisible();
  expect(target.textContent).not.toContain('CAPABILITY_UNAVAILABLE');
  expect(getComputedStyle(page.getByText(/Last scheduled slot skipped/).element()).backgroundColor).not.toBe('rgb(255, 240, 215)');
  await expect.element(page.getByRole('tab', { name: 'Instructions (v0)' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Save as v1' })).toBeDisabled();
});

const ENABLED_TELEMETRY_CONFIG: TelemetryConfigResponse = {
  enabled: true,
  serviceName: 'software-factory-web',
  serviceVersion: '0.1.0',
  deploymentEnvironment: 'test',
  samplingRatio: 1,
  ingestPath: '/api/telemetry/ingest',
  flushIntervalMs: 60_000,
};

function allIngestedTelemetryRecords(calls: readonly (readonly unknown[])[]): BrowserIngestRecord[] {
  return calls
    .filter(([url, init]) => String(url) === '/api/telemetry/ingest' && (init as RequestInit | undefined)?.method === 'POST')
    .flatMap(([, rawInit]) => {
      const body = JSON.parse(String((rawInit as RequestInit | undefined)?.body ?? '{}')) as { records?: BrowserIngestRecord[] };
      return body.records ?? [];
    });
}

it('routes jobs api and loadFactoryCatalogs fetches through tracedFetch with traceparent', async () => {
  const seen = new Map<string, string | null>();
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') return Response.json(ENABLED_TELEMETRY_CONFIG);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-clients' });
    if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
    seen.set(`${(init?.method ?? 'GET').toUpperCase()} ${url}`, new Headers(init?.headers).get('traceparent'));
    if (url === '/api/jobs') return Response.json({ items: [], repositories: [] });
    if (url === '/api/copilot/accounts') return Response.json({ defaultAccountId: null, items: [] });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);

  const handle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  try {
    await handle.ready;
    const controller = new AbortController();
    await listJobs(controller.signal);
    await loadFactoryCatalogs(async () => ({ models: [] }), controller.signal);

    await handle.flush();
    const records = allIngestedTelemetryRecords(fetchMock.mock.calls);

    expect(seen.get('GET /api/jobs')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(seen.has('GET /api/settings/skills')).toBe(false);
    expect(seen.has('GET /api/settings/mcp-servers')).toBe(false);
    expect(seen.get('GET /api/copilot/accounts')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    const httpRoutes = records
      .filter((r) => r.signal === 'trace' && r.name === 'ui.http.request')
      .map((r) => `${String(r.attrs['http.request.method'])} ${String(r.attrs['http.route'])}`);
    expect(httpRoutes).toContain('GET /api/jobs');
    expect(httpRoutes).not.toContain('GET /api/settings/skills');
    expect(httpRoutes).toContain('GET /api/copilot/accounts');
  } finally {
    await handle.shutdown();
    const stray = getBrowserTelemetry();
    if (stray) await stray.shutdown();
  }
});

it('wraps JobsPage job pause toggle in ui.action.job.toggle linked to POST /api/connections/:id/jobs/:jobId/status', async () => {
  const jobFixture: JobDto = {
    ...makeSeededJobs()[0]!,
    id: 'job-1',
    connectionId: 'conn-1',
    targetRepo: 'org/repo',
    name: 'nightly-triage',
    description: 'Daily triage',
    status: 'active',
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') return Response.json(ENABLED_TELEMETRY_CONFIG);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-job' });
    if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
    if (url === '/api/jobs') {
      return Response.json({
        items: [jobFixture],
        repositories: [makeRepo({ connectionId: 'conn-1', name: 'org/repo' })],
      });
    }
    if (url === '/api/copilot/accounts') return Response.json({ defaultAccountId: null, items: [] });
    if (url === '/api/connections/conn-1/jobs/job-1/status' && init?.method === 'POST') {
      return Response.json({ ...jobFixture, status: 'paused', updatedAt: '2026-12-13T10:05:00.000Z' });
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);

  const handle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  try {
    await handle.ready;
    app = mount(JobsPage, { target, props });
    const pauseBtn = page.getByRole('button', { name: 'Pause' });
    await expect.element(pauseBtn).toBeVisible();
    await pauseBtn.click();
    await expect.element(page.getByRole('button', { name: 'Resume' })).toBeVisible();

    await handle.flush();
    const records = allIngestedTelemetryRecords(fetchMock.mock.calls);

    const actionSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.job.toggle');
    expect(actionSpan).toBeDefined();
    if (actionSpan?.signal === 'trace') {
      expect(actionSpan.attrs['job.id']).toBe('job-1');
      expect(actionSpan.attrs['connection.id']).toBe('conn-1');
      const childPost = records.find(
        (r) =>
          r.signal === 'trace' &&
          r.name === 'ui.http.request' &&
          r.attrs['http.request.method'] === 'POST' &&
          r.attrs['http.route'] === '/api/connections/:id/jobs/:jobId/status' &&
          r.traceId === actionSpan.traceId &&
          r.parentSpanId === actionSpan.spanId,
      );
      expect(childPost).toBeDefined();
    }
    expect(records.filter((r) => r.signal === 'metric' && r.name === 'ui.actions.count')).toHaveLength(1);
  } finally {
    await handle.shutdown();
    const stray = getBrowserTelemetry();
    if (stray) await stray.shutdown();
  }
});
