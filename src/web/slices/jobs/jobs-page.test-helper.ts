import { vi } from 'vitest';
import { page } from 'vitest/browser';
import type { ArtifactBranchDriftResponse } from '../../../shared/slices/artifacts/schemas.js';
import type {
JobDto,
JobExecutionDto,
JobRepositoryStatusDto,
JobsListResponse,
JobsSyncResponse,
} from '../../../shared/slices/jobs/schemas.js';
import '../../portal.css';

export async function resetJobViewport(): Promise<void> {
  if (window.innerWidth !== 1440 || window.innerHeight !== 900) await page.viewport(1440, 900);
}

export function makeRepo(overrides: Partial<JobRepositoryStatusDto> = {}): JobRepositoryStatusDto {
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

export function makeExecution(overrides: Partial<JobExecutionDto> = {}): JobExecutionDto {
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

export function makeSeededJobs(): JobDto[] {
  const ciContract = {
    cron: '30 7 * * 1-5',
    timezone: 'UTC',
    targetBranch: 'main',
    model: 'claude-sonnet-4.6',
    reasoningEffort: 'medium' as const,
    runtime: 'byoc' as const,
    skills: ['ci-triage'],
    mcpServers: ['github-mcp'],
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

export interface MockServerState {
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

export function installMockApi(state: MockServerState) {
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
    if (url.includes('/api/settings/skills')) {
      return Response.json({ items: [{ name: 'ci-triage' }, { name: 'dep-audit' }] });
    }
    if (url.includes('/api/settings/mcp-servers')) {
      return Response.json({ items: [{ name: 'github-mcp' }, { name: 'playwright-mcp' }] });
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
      const res: JobsSyncResponse = { items: state.jobs, repositories: state.repositories, syncedCount: state.repositories.length };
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
