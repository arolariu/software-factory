import SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobContractDocument, JobRunExternalRef } from '../../../../shared/slices/jobs/yaml-schema.js';
import { migrate } from '../../../core/persistence/migrations.js';
import type { RepositoryAccess } from '../../repositories/provider.js';
import {
  createGitHubManagedJobExecutor,
  jobRunMarker,
  type GitHubManagedLaunchInput,
  type GitHubManagedPollInput,
} from './github-managed.js';
import { createJobStore } from '../store/store.js';

const requester = { id: 'u1' };
const fixedNow = Date.parse('2026-12-10T12:00:00.000Z');

function makeDb() {
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('u1');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('r1','github','github.com','1','101','https://github.com/org/repo-one');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
  `);
  return db;
}

function makeContract(overrides: Partial<JobContractDocument> = {}): JobContractDocument {
  return {
    cron: '0 8 * * 1',
    timezone: 'UTC',
    targetBranch: 'main',
    model: 'claude-sonnet-4.5',
    reasoningEffort: 'medium',
    runtime: 'github_managed',
    skills: [],
    mcpServers: [],
    outputPolicy: 'draft_pr',
    ...overrides,
  };
}

function makeConnection(overrides: Partial<RepositoryAccess> = {}): RepositoryAccess {
  return {
    id: 'c1',
    repoId: 'r1',
    generation: 1,
    grantId: 'g1',
    provider: 'github',
    repositoryId: '101',
    scope: 'org',
    target: { host: 'github.com', scope: 'org', project: null, name: 'repo-one' },
    subject: '42',
    ...overrides,
  };
}

function makeLaunchInput(overrides: Partial<GitHubManagedLaunchInput> = {}): GitHubManagedLaunchInput {
  return {
    requester,
    connectionId: 'c1',
    job: {
      jobId: 'dep-audit',
      name: 'Dependency Audit @all',
      description: 'Update outdated packages <!-- user comment -->',
      contract: makeContract(),
    },
    runKey: 'sched-20261210T0800Z',
    instructions: 'Audit dependencies and open a PR. Ping @copilot <!-- do not forge -->',
    startedAt: '2026-12-10T12:00:00.000Z',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createGitHubManagedJobExecutor', () => {
  const openDbs: SQLite.Database[] = [];
  afterEach(() => {
    while (openDbs.length > 0) openDbs.pop()?.close();
  });

  function setupStore() {
    const db = makeDb();
    openDbs.push(db);
    return createJobStore(db, () => fixedNow);
  }

  describe('checkAvailability', () => {
    it('rejects report_only, draft_issues, tenant.ghe.com, azure_devops, missing Copilot grant, fork, EMU, and unassignable Copilot', async () => {
      const store = setupStore();

      // Rejects report_only & draft_issues
      for (const outputPolicy of ['report_only', 'draft_issues'] as const) {
        const exec = createGitHubManagedJobExecutor({
          store,
          resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
          resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        });
        await expect(
          exec.checkAvailability(requester, 'c1', { contract: makeContract({ outputPolicy }) }),
        ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
      }

      // Rejects tenant.ghe.com
      const gheExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({
          connection: makeConnection({
            target: { host: 'contoso.ghe.com', scope: 'org', project: null, name: 'repo-one' },
          }),
          token: 'ghe-token',
        })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
      });
      await expect(
        gheExec.checkAvailability(requester, 'c1', { contract: makeContract() }),
      ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

      // Rejects missing connection and missing Copilot grant
      const missingExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => null),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
      });
      await expect(
        missingExec.checkAvailability(requester, 'c1', { contract: makeContract() }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const noCopilotExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => null),
      });
      await expect(
        noCopilotExec.checkAvailability(requester, 'c1', { contract: makeContract() }),
      ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

      // Rejects fork, EMU owner, and missing Copilot actor
      const variants = [
        { repo: { id: 101, fork: true, permissions: { push: true }, owner: { type: 'Organization', login: 'org' } }, actors: ['copilot-swe-agent'] },
        { repo: { id: 101, fork: false, is_enterprise_managed: true, permissions: { push: true }, owner: { type: 'Organization', login: 'org' } }, actors: ['copilot-swe-agent'] },
        { repo: { id: 101, fork: false, permissions: { push: true }, owner: { type: 'EnterpriseManagedUser', login: 'emu-org' } }, actors: ['copilot-swe-agent'] },
        { repo: { id: 101, fork: false, permissions: { push: true }, owner: { type: 'User', login: 'alice_contoso' } }, actors: ['copilot-swe-agent'] },
        { repo: { id: 101, fork: false, permissions: { push: true }, owner: { type: 'Organization', login: 'org', is_enterprise_managed: true } }, actors: ['copilot-swe-agent'] },
        { repo: { id: 101, fork: false, permissions: { push: false }, owner: { type: 'Organization', login: 'org' } }, actors: ['copilot-swe-agent'] },
        { repo: { id: 101, fork: false, permissions: { push: true }, owner: null }, actors: ['octocat'] },
      ];

      for (const variant of variants) {
        const fetcher: typeof fetch = vi.fn(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/repos/org/repo-one') return jsonResponse(variant.repo);
          if (pathname === '/graphql') {
            return jsonResponse({
              data: {
                repository: {
                  suggestedActors: { nodes: variant.actors.map((login) => ({ login })) },
                },
              },
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        });

        const exec = createGitHubManagedJobExecutor({
          store,
          resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
          resolveCopilotToken: vi.fn(async () => 'copilot-token'),
          fetcher,
        });
        await expect(
          exec.checkAvailability(requester, 'c1', { contract: makeContract() }),
        ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
      }

      // Rejects repository ID mismatch with ACCESS_DENIED
      const mismatchExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async () => jsonResponse({ id: 999, fork: false, permissions: { push: true } })),
      });
      await expect(
        mismatchExec.checkAvailability(requester, 'c1', { contract: makeContract() }),
      ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    });

    it('succeeds when github.com non-fork non-EMU repo allows Copilot assignment', async () => {
      const store = setupStore();
      const fetcher: typeof fetch = vi.fn(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const pathname = new URL(url).pathname;
        if (pathname === '/repos/org/repo-one') {
          return jsonResponse({
            id: 101,
            fork: false,
            permissions: { push: true },
            owner: { type: 'Organization', login: 'org' },
          });
        }
        if (pathname === '/graphql') {
          return jsonResponse({
            data: {
              repository: {
                suggestedActors: { nodes: [{ login: 'copilot-swe-agent' }] },
              },
            },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const exec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher,
      });

      await expect(exec.checkAvailability(requester, 'c1', { contract: makeContract() })).resolves.toBeUndefined();
    });
  });

  describe('launch & crash reconciliation', () => {
    it('reserves ledger, creates marker-tagged tracking issue with neutralized text, assigns Copilot, confirms, and is idempotent on replay', async () => {
      const store = setupStore();
      let createdIssueBody: Record<string, unknown> | undefined;
      let assignedPayload: Record<string, unknown> | undefined;
      let createCount = 0;

      const fetcher: typeof fetch = vi.fn(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? 'GET';
        const pathname = new URL(url).pathname;

        if (method === 'POST' && pathname === '/repos/org/repo-one/issues') {
          createCount += 1;
          createdIssueBody = JSON.parse(String(init?.body));
          return jsonResponse({
            number: 55,
            id: 5500,
            html_url: 'https://github.com/org/repo-one/issues/55',
          }, 201);
        }
        if (method === 'POST' && pathname === '/repos/org/repo-one/issues/55/assignees') {
          assignedPayload = JSON.parse(String(init?.body));
          return jsonResponse({}, 201);
        }
        throw new Error(`Unexpected ${method} ${url}`);
      });

      const exec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher,
        sleep: async () => {},
      });

      const result = await exec.launch(makeLaunchInput());
      expect(result).toEqual({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
      });

      const expectedMarker = jobRunMarker('dep-audit', 'sched-20261210T0800Z');
      expect(expectedMarker).toBe('<!-- software-factory:job-run:dep-audit:sched-20261210T0800Z -->');

      expect(createdIssueBody?.['title']).toBe('[Scheduled Job] Dependency Audit @\u200ball (sched-20261210T0800Z)');
      const bodyStr = String(createdIssueBody?.['body'] ?? '');
      // Hidden marker must remain intact (not escaped), while user comments & mentions are neutralized.
      expect(bodyStr).toContain(expectedMarker);
      expect(bodyStr).toContain('&lt;!-- user comment -->');
      expect(bodyStr).toContain('&lt;!-- do not forge -->');
      expect(bodyStr).toContain('@\u200bcopilot');

      expect(assignedPayload).toEqual({
        assignees: ['copilot-swe-agent[bot]'],
        agent_assignment: {
          target_repo: 'org/repo-one',
          base_branch: 'main',
          custom_instructions: 'Audit dependencies and open a PR. Ping @\u200bcopilot &lt;!-- do not forge -->',
          model: 'claude-sonnet-4.5',
        },
      });

      // Replay after confirmation returns confirmed result without calling GitHub again.
      const replayed = await exec.launch(makeLaunchInput());
      expect(replayed).toEqual(result);
      expect(createCount).toBe(1);
    });

    it('reconciles uncertain launch via hidden marker without creating a duplicate issue', async () => {
      const store = setupStore();
      const started = store.beginGitHubLaunch({
        userId: requester.id,
        connectionId: 'c1',
        jobId: 'dep-audit',
        runKey: 'sched-20261210T0800Z',
      });
      expect(started.state).toBe('perform');
      // Simulate server crash after GitHub created issue #77 before local confirmation.
      store.uncertainGitHubLaunch(started.id, 'PROVIDER_ERROR');

      let createIssueCalls = 0;
      let assignCalls = 0;
      const expectedMarker = jobRunMarker('dep-audit', 'sched-20261210T0800Z');

      const fetcher: typeof fetch = vi.fn(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? 'GET';
        const pathname = new URL(url).pathname;

        if (method === 'GET' && pathname === '/user') {
          return jsonResponse({ login: 'alice', id: 42 });
        }
        if (method === 'GET' && pathname === '/repos/org/repo-one/issues') {
          return jsonResponse([
            {
              number: 77,
              id: 7700,
              html_url: 'https://github.com/org/repo-one/issues/77',
              body: `Tracking body\n\n${expectedMarker}`,
            },
          ]);
        }
        if (method === 'GET' && pathname === '/repos/org/repo-one/issues/77') {
          return jsonResponse({
            number: 77,
            id: 7700,
            html_url: 'https://github.com/org/repo-one/issues/77',
            state: 'open',
            title: '[Scheduled Job] Dependency Audit (sched-20261210T0800Z)',
            body: `Tracking body\n\n${expectedMarker}`,
            assignees: [],
            labels: [],
          });
        }
        if (method === 'POST' && pathname === '/repos/org/repo-one/issues') {
          createIssueCalls += 1;
          return jsonResponse({ number: 999, id: 999, html_url: 'https://github.com/org/repo-one/issues/999' }, 201);
        }
        if (method === 'POST' && pathname === '/repos/org/repo-one/issues/77/assignees') {
          assignCalls += 1;
          return jsonResponse({}, 201);
        }
        throw new Error(`Unexpected ${method} ${url}`);
      });

      const exec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher,
        sleep: async () => {},
      });

      const result = await exec.launch(makeLaunchInput());
      expect(result).toEqual({
        issueNumber: 77,
        issueUrl: 'https://github.com/org/repo-one/issues/77',
      });
      expect(createIssueCalls).toBe(0);
      expect(assignCalls).toBe(1);

      // Effect is now confirmed in SQLite.
      const recheck = store.beginGitHubLaunch({
        userId: requester.id,
        connectionId: 'c1',
        jobId: 'dep-audit',
        runKey: 'sched-20261210T0800Z',
      });
      expect(recheck).toMatchObject({ state: 'confirmed', issueNumber: 77 });
    });

    it('marks effect uncertain if assignCopilot fails after issue creation, and fails closed on definite createIssue refusal', async () => {
      const store = setupStore();
      const assignFailsFetcher: typeof fetch = vi.fn(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? 'GET';
        const pathname = new URL(url).pathname;
        if (method === 'POST' && pathname === '/repos/org/repo-one/issues') {
          return jsonResponse({ number: 88, id: 8800, html_url: 'https://github.com/org/repo-one/issues/88' }, 201);
        }
        if (method === 'POST' && pathname === '/repos/org/repo-one/issues/88/assignees') {
          return jsonResponse({ message: 'Server error' }, 502);
        }
        throw new Error(`Unexpected ${method} ${url}`);
      });

      const exec1 = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: assignFailsFetcher,
        sleep: async () => {},
      });

      await expect(exec1.launch(makeLaunchInput())).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
      const stateAfterAssignFailure = store.beginGitHubLaunch({
        userId: requester.id,
        connectionId: 'c1',
        jobId: 'dep-audit',
        runKey: 'sched-20261210T0800Z',
      });
      expect(stateAfterAssignFailure.state).toBe('uncertain');

      // Definite 403 on createIssue marks effect failed
      const deniedFetcher: typeof fetch = vi.fn(async () => jsonResponse({ message: 'Forbidden' }, 403));
      const exec2 = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: deniedFetcher,
        sleep: async () => {},
      });
      await expect(
        exec2.launch(makeLaunchInput({ runKey: 'sched-20261210T0900Z' })),
      ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      const stateAfterDenied = store.beginGitHubLaunch({
        userId: requester.id,
        connectionId: 'c1',
        jobId: 'dep-audit',
        runKey: 'sched-20261210T0900Z',
      });
      expect(stateAfterDenied).toMatchObject({ state: 'failed', code: 'ACCESS_DENIED' });
    });

    it('creates tracking issue during uncertain recovery when marker search proves absence, and skips assign when already assigned', async () => {
      const store = setupStore();
      // Case 1: marker search returns empty -> creates new issue and confirms
      const s1 = store.beginGitHubLaunch({
        userId: requester.id,
        connectionId: 'c1',
        jobId: 'dep-audit',
        runKey: 'sched-20261210T1000Z',
      });
      store.uncertainGitHubLaunch(s1.id, 'PROVIDER_ERROR');

      const absentFetcher: typeof fetch = vi.fn(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? 'GET';
        const pathname = new URL(url).pathname;
        if (method === 'GET' && pathname === '/user') return jsonResponse({ login: 'alice', id: 42 });
        if (method === 'GET' && pathname === '/repos/org/repo-one/issues') return jsonResponse([]);
        if (method === 'POST' && pathname === '/repos/org/repo-one/issues') {
          return jsonResponse({ number: 91, id: 9100, html_url: 'https://github.com/org/repo-one/issues/91' }, 201);
        }
        if (method === 'POST' && pathname === '/repos/org/repo-one/issues/91/assignees') {
          return jsonResponse({}, 201);
        }
        throw new Error(`Unexpected ${method} ${url}`);
      });

      const exec1 = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: absentFetcher,
        sleep: async () => {},
      });
      await expect(exec1.launch(makeLaunchInput({ runKey: 'sched-20261210T1000Z' }))).resolves.toEqual({
        issueNumber: 91,
        issueUrl: 'https://github.com/org/repo-one/issues/91',
      });

      // Case 2: marker found AND Copilot already assigned -> skips assignCopilot
      const s2 = store.beginGitHubLaunch({
        userId: requester.id,
        connectionId: 'c1',
        jobId: 'dep-audit',
        runKey: 'sched-20261210T1100Z',
      });
      store.uncertainGitHubLaunch(s2.id, 'PROVIDER_ERROR');
      const marker2 = jobRunMarker('dep-audit', 'sched-20261210T1100Z');
      let assignCalls = 0;

      const alreadyAssignedFetcher: typeof fetch = vi.fn(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? 'GET';
        const pathname = new URL(url).pathname;
        if (method === 'GET' && pathname === '/user') return jsonResponse({ login: 'alice', id: 42 });
        if (method === 'GET' && pathname === '/repos/org/repo-one/issues') {
          return jsonResponse([{ number: 92, id: 9200, html_url: 'https://github.com/org/repo-one/issues/92', body: marker2 }]);
        }
        if (method === 'GET' && pathname === '/repos/org/repo-one/issues/92') {
          return jsonResponse({
            number: 92,
            id: 9200,
            html_url: 'https://github.com/org/repo-one/issues/92',
            state: 'open',
            title: 'Tracking',
            body: marker2,
            assignees: [{ login: 'copilot-swe-agent[bot]' }],
            labels: [],
          });
        }
        if (method === 'POST' && pathname.endsWith('/assignees')) {
          assignCalls += 1;
          return jsonResponse({}, 201);
        }
        throw new Error(`Unexpected ${method} ${url}`);
      });

      const exec2 = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: alreadyAssignedFetcher,
        sleep: async () => {},
      });
      await expect(exec2.launch(makeLaunchInput({ runKey: 'sched-20261210T1100Z' }))).resolves.toEqual({
        issueNumber: 92,
        issueUrl: 'https://github.com/org/repo-one/issues/92',
      });
      expect(assignCalls).toBe(0);
    });
  });

  describe('poll', () => {
    function makePollInput(
      externalRef: JobRunExternalRef,
      overrides: Partial<GitHubManagedPollInput> = {},
    ): GitHubManagedPollInput {
      return {
        requester,
        connectionId: 'c1',
        jobName: 'Dependency Audit',
        outputPolicy: 'draft_pr',
        startedAt: '2026-12-10T12:00:00.000Z',
        externalRef,
        ...overrides,
      };
    }

    it('reports done: false while queued/in_progress and done: true succeeded with credits and PR on completed', async () => {
      const store = setupStore();
      let taskState: 'in_progress' | 'completed' = 'in_progress';

      const fetcher: typeof fetch = vi.fn(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const parsed = new URL(url);

        if (parsed.pathname === '/agents/repos/org/repo-one/tasks') {
          return jsonResponse({
            tasks: [
              {
                id: 'task-abc',
                state: taskState,
                created_at: '2026-12-10T12:00:05Z',
                updated_at: '2026-12-10T12:01:00Z',
                html_url: 'https://github.com/org/repo-one/tasks/task-abc',
                creator: { id: 42 },
                artifacts: [{ type: 'pull', data: { global_id: 'PR_kwDO123' } }],
              },
            ],
          });
        }
        if (parsed.pathname === '/agents/repos/org/repo-one/tasks/task-abc') {
          return jsonResponse({
            id: 'task-abc',
            state: taskState,
            created_at: '2026-12-10T12:00:05Z',
            updated_at: '2026-12-10T12:05:00Z',
            html_url: 'https://github.com/org/repo-one/tasks/task-abc',
            creator: { id: 42 },
            artifacts: [{ type: 'pull', data: { global_id: 'PR_kwDO123' } }],
            sessions: [
              {
                model: 'claude-sonnet-4.5',
                usage: { type: 'ai_credits', amount: 2_500_000_000 },
                error: null,
              },
            ],
          });
        }
        if (parsed.pathname === '/graphql') {
          const body = JSON.parse(String(init?.body)) as { query: string };
          if (body.query.includes('node(id: $id)')) {
            return jsonResponse({
              data: { node: { number: 120, repository: { databaseId: 101 } } },
            });
          }
          if (body.query.includes('closingIssuesReferences')) {
            return jsonResponse({
              data: {
                repository: {
                  pullRequest: {
                    closingIssuesReferences: {
                      nodes: [{ number: 55, repository: { databaseId: 101 } }],
                    },
                  },
                },
              },
            });
          }
        }
        if (parsed.pathname === '/repos/org/repo-one/pulls/120') {
          return jsonResponse({
            number: 120,
            html_url: 'https://github.com/org/repo-one/pull/120',
            state: 'open',
            draft: true,
            base: { ref: 'main' },
            head: { sha: 'c'.repeat(40), ref: 'copilot/fix-55', repo: { id: 101 } },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const exec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher,
      });

      const initialRef: JobRunExternalRef = {
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      };

      const running = await exec.poll(makePollInput(initialRef));
      expect(running).toEqual({
        done: false,
        externalRef: {
          issueNumber: 55,
          issueUrl: 'https://github.com/org/repo-one/issues/55',
          taskId: 'task-abc',
          taskUrl: 'https://github.com/org/repo-one/tasks/task-abc',
          pullNumber: 120,
          pullUrl: 'https://github.com/org/repo-one/pull/120',
        },
      });

      taskState = 'completed';
      const completed = await exec.poll(makePollInput(running.externalRef));
      expect(completed).toEqual({
        done: true,
        outcome: 'succeeded',
        summary: 'Copilot completed job Dependency Audit and opened pull request #120.',
        credits: 2.5,
        errorDetail: null,
        externalRef: {
          issueNumber: 55,
          issueUrl: 'https://github.com/org/repo-one/issues/55',
          taskId: 'task-abc',
          taskUrl: 'https://github.com/org/repo-one/tasks/task-abc',
          pullNumber: 120,
          pullUrl: 'https://github.com/org/repo-one/pull/120',
        },
      });
    });

    it('reports done: true failed on failed/timed_out/cancelled and redacts forbidden secrets in errorDetail', async () => {
      const store = setupStore();
      for (const terminalState of ['failed', 'timed_out', 'cancelled'] as const) {
        const fetcher: typeof fetch = vi.fn(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const parsed = new URL(url);
          if (parsed.pathname === '/agents/repos/org/repo-one/tasks/task-fail') {
            return jsonResponse({
              id: 'task-fail',
              state: terminalState,
              created_at: '2026-12-10T12:00:05Z',
              updated_at: '2026-12-10T12:05:00Z',
              html_url: 'https://github.com/org/repo-one/tasks/task-fail',
              creator: { id: 42 },
              artifacts: [],
              sessions: [
                {
                  usage: { type: 'ai_credits', amount: 500_000_000 },
                  error: terminalState === 'failed'
                    ? { message: 'Failed using ghu_LeakInError12345 @admin' }
                    : null,
                },
              ],
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        });

        const exec = createGitHubManagedJobExecutor({
          store,
          resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
          resolveCopilotToken: vi.fn(async () => 'copilot-token'),
          fetcher,
        });

        const res = await exec.poll(makePollInput({
          issueNumber: 55,
          issueUrl: 'https://github.com/org/repo-one/issues/55',
          taskId: 'task-fail',
          taskUrl: 'https://github.com/org/repo-one/tasks/task-fail',
          pullNumber: null,
          pullUrl: null,
        }));

        expect(res.done).toBe(true);
        if (res.done) {
          expect(res.outcome).toBe('failed');
          expect(res.credits).toBe(0.5);
          if (terminalState === 'failed') {
            expect(res.errorDetail).not.toContain('ghu_LeakInError12345');
            expect(res.errorDetail).toContain('[REDACTED]');
            expect(res.errorDetail).toContain('@\u200badmin');
          } else {
            expect(res.errorDetail).toContain(terminalState);
          }
        }
      }
    });

    it('handles launch pending/failed replays, empty model/description, and poll edge cases (null issue, no task, taskId without PR, pullUrl lookup)', async () => {
      const store = setupStore();

      // Pending launch rejects with TASK_OPERATION_PENDING
      store.beginGitHubLaunch({
        userId: requester.id,
        connectionId: 'c1',
        jobId: 'dep-audit',
        runKey: 'sched-20261210T1200Z',
      });
      const execPending = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(),
      });
      await expect(
        execPending.launch(makeLaunchInput({ runKey: 'sched-20261210T1200Z' })),
      ).rejects.toMatchObject({ code: 'TASK_OPERATION_PENDING' });

      // Failed launch replay throws stored code
      const f = store.beginGitHubLaunch({
        userId: requester.id,
        connectionId: 'c1',
        jobId: 'dep-audit',
        runKey: 'sched-20261210T1300Z',
      });
      store.failGitHubLaunch(f.id, 'ACCESS_DENIED');
      await expect(
        execPending.launch(makeLaunchInput({ runKey: 'sched-20261210T1300Z' })),
      ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });

      // Empty description + empty model defaults to 'auto', and createIssue network error marks uncertain
      const netErrExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async () => { throw new Error('ECONNRESET'); }),
        sleep: async () => {},
      });
      await expect(
        netErrExec.launch(makeLaunchInput({
          runKey: 'sched-20261210T1400Z',
          job: { jobId: 'dep-audit', name: 'Audit', description: '', contract: makeContract({ model: '' }) },
        })),
      ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

      // Poll with null issueNumber returns done: false immediately
      const nullIssue = await execPending.poll(makePollInput({
        issueNumber: null,
        issueUrl: null,
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }));
      expect(nullIssue).toEqual({
        done: false,
        externalRef: { issueNumber: null, issueUrl: null, taskId: null, taskUrl: null, pullNumber: null, pullUrl: null },
      });

      // Poll with no subject on connection falls back to viewer() and skips unrelated PRs / fork PRs
      const emptyPollExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => {
          const { subject: _omit, ...withoutSubject } = makeConnection();
          return { connection: withoutSubject, token: 'repo-token' };
        }),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/user') return jsonResponse({ login: 'alice', id: 42 });
          if (pathname === '/agents/repos/org/repo-one/tasks') {
            return jsonResponse({
              tasks: [
                {
                  id: 'other-user-task',
                  state: 'completed',
                  created_at: '2026-12-10T12:00:05Z',
                  creator: { id: 999 },
                  artifacts: [],
                },
                {
                  id: 'wrong-pr-task',
                  state: 'in_progress',
                  created_at: '2026-12-10T12:00:05Z',
                  creator: { id: 42 },
                  artifacts: [
                    { type: 'pull', data: { global_id: 'PR_OTHER' } },
                    { type: 'pull', data: { global_id: 'PR_FORK' } },
                  ],
                  sessions: [{ usage: null, error: null }],
                },
              ],
            });
          }
          if (pathname === '/graphql') {
            const body = JSON.parse(String(init?.body)) as { query: string; variables?: { id?: string; number?: number } };
            if (body.query.includes('node(id: $id)')) {
              const num = body.variables?.id === 'PR_OTHER' ? 701 : 702;
              return jsonResponse({ data: { node: { number: num, repository: { databaseId: 101 } } } });
            }
            const nodes = body.variables?.number === 701
              ? [{ number: 999, repository: { databaseId: 101 } }]
              : [{ number: 55, repository: { databaseId: 101 } }];
            return jsonResponse({
              data: { repository: { pullRequest: { closingIssuesReferences: { nodes } } } },
            });
          }
          if (pathname === '/repos/org/repo-one/pulls/702') {
            return jsonResponse({
              number: 702,
              html_url: 'https://github.com/org/repo-one/pull/702',
              state: 'open',
              draft: true,
              base: { ref: 'main' },
              head: { sha: 'f'.repeat(40), ref: 'fork-branch', repo: { id: 9999 } },
            });
          }
          if (pathname === '/repos/org/repo-one/issues/55/timeline') {
            return jsonResponse([]);
          }
          throw new Error(`Unexpected ${url}`);
        }),
      });
      const notFound = await emptyPollExec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }));
      expect(notFound.done).toBe(false);

      // Poll when tasksSince already includes sessions (hasSessionDetail === true) and failed task has null usage
      const inlineSessionExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/agents/repos/org/repo-one/tasks') {
            return jsonResponse({
              tasks: [
                {
                  id: 'task-inline-fail',
                  state: 'failed',
                  created_at: '2026-12-10T12:00:05Z',
                  creator: { id: 42 },
                  artifacts: [{ type: 'pull', data: { global_id: 'PR_INLINE' } }],
                  sessions: [{ usage: null, error: null }],
                },
              ],
            });
          }
          if (pathname === '/graphql') {
            const body = JSON.parse(String(init?.body)) as { query: string };
            if (body.query.includes('node(id: $id)')) {
              return jsonResponse({ data: { node: { number: 703, repository: { databaseId: 101 } } } });
            }
            return jsonResponse({
              data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ number: 55, repository: { databaseId: 101 } }] } } } },
            });
          }
          if (pathname === '/repos/org/repo-one/pulls/703') {
            return jsonResponse({
              number: 703,
              html_url: 'https://github.com/org/repo-one/pull/703',
              state: 'open',
              draft: true,
              base: { ref: 'main' },
              head: { sha: 'a'.repeat(40), ref: 'copilot/fix-55', repo: { id: 101 } },
            });
          }
          throw new Error(`Unexpected ${url}`);
        }),
      });
      const inlineFail = await inlineSessionExec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }));
      expect(inlineFail).toMatchObject({ done: true, outcome: 'failed', credits: null });

      // Poll with existing taskId + pullNumber (missing pullUrl) and completed without usage
      const completedNoPrExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/agents/repos/org/repo-one/tasks/task-done') {
            return jsonResponse({
              id: 'task-done',
              state: 'completed',
              created_at: '2026-12-10T12:00:05Z',
              html_url: 'https://github.com/org/repo-one/tasks/task-done',
              creator: { id: 42 },
              artifacts: [{ type: 'pull', data: { global_id: 'PR_kwDO999' } }],
              sessions: [],
            });
          }
          if (pathname === '/graphql') {
            const body = JSON.parse(String(init?.body)) as { query: string };
            if (body.query.includes('node(id: $id)')) {
              return jsonResponse({ data: { node: { number: 222, repository: { databaseId: 101 } } } });
            }
            return jsonResponse({
              data: {
                repository: {
                  pullRequest: {
                    closingIssuesReferences: { nodes: [{ number: 55, repository: { databaseId: 101 } }] },
                  },
                },
              },
            });
          }
          if (pathname === '/repos/org/repo-one/pulls/222') {
            return jsonResponse({
              number: 222,
              html_url: 'https://github.com/org/repo-one/pull/222',
              state: 'open',
              draft: true,
              base: { ref: 'main' },
              head: { sha: 'd'.repeat(40), ref: 'copilot/fix-55', repo: { id: 101 } },
            });
          }
          if (pathname === '/repos/org/repo-one/pulls/333') {
            return jsonResponse({
              number: 333,
              html_url: 'https://github.com/org/repo-one/pull/333',
              state: 'open',
              draft: true,
              base: { ref: 'main' },
              head: { sha: 'e'.repeat(40), ref: 'copilot/fix-55', repo: { id: 101 } },
            });
          }
          if (pathname === '/agents/repos/org/repo-one/tasks/task-no-pr') {
            return jsonResponse({
              id: 'task-no-pr',
              state: 'completed',
              created_at: '2026-12-10T12:00:05Z',
              creator: { id: 42 },
              artifacts: [],
              sessions: [],
            });
          }
          throw new Error(`Unexpected ${url}`);
        }),
      });

      const resolvedPr = await completedNoPrExec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: 'task-done',
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }));
      expect(resolvedPr).toMatchObject({
        done: true,
        outcome: 'succeeded',
        credits: null,
        externalRef: { pullNumber: 222, pullUrl: 'https://github.com/org/repo-one/pull/222' },
      });

      const filledPullUrl = await completedNoPrExec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: 'task-no-pr',
        taskUrl: null,
        pullNumber: 333,
        pullUrl: null,
      }));
      expect(filledPullUrl).toMatchObject({
        done: true,
        outcome: 'succeeded',
        externalRef: { pullNumber: 333, pullUrl: 'https://github.com/org/repo-one/pull/333' },
      });

      const noPr = await completedNoPrExec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: 'task-no-pr',
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }));
      expect(noPr).toMatchObject({
        done: true,
        outcome: 'succeeded',
        summary: 'Copilot completed job Dependency Audit.',
      });
    });

    it('PR #113 Thread #17: correlates pre-PR failed task via type === "issue" artifact and via issue timeline failure events', async () => {
      const store = setupStore();

      // (a) Task with pullNumbers: [] linked via type: 'issue' artifact ending in state: 'failed'
      const issueArtifactExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/agents/repos/org/repo-one/tasks') {
            return jsonResponse({
              tasks: [
                {
                  id: 'task-pre-pr-fail',
                  state: 'failed',
                  created_at: '2026-12-10T12:00:05Z',
                  updated_at: '2026-12-10T12:02:00Z',
                  html_url: 'https://github.com/org/repo-one/tasks/task-pre-pr-fail',
                  creator: { id: 42 },
                  artifacts: [{ type: 'issue', data: { id: 5500, global_id: 'I_kwDO55' } }],
                },
              ],
            });
          }
          if (pathname === '/agents/repos/org/repo-one/tasks/task-pre-pr-fail') {
            return jsonResponse({
              id: 'task-pre-pr-fail',
              state: 'failed',
              created_at: '2026-12-10T12:00:05Z',
              updated_at: '2026-12-10T12:02:00Z',
              html_url: 'https://github.com/org/repo-one/tasks/task-pre-pr-fail',
              creator: { id: 42 },
              artifacts: [{ type: 'issue', data: { id: 5500, global_id: 'I_kwDO55' } }],
              sessions: [
                {
                  usage: { type: 'ai_credits', amount: 1_000_000_000 },
                  error: { message: 'Repository setup failed before PR creation.' },
                },
              ],
            });
          }
          if (pathname === '/repos/org/repo-one/issues/55') {
            return jsonResponse({
              number: 55,
              id: 5500,
              node_id: 'I_kwDO55',
              assignees: [],
            });
          }
          throw new Error(`Unexpected ${url}`);
        }),
      });

      const artifactResult = await issueArtifactExec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }));
      expect(artifactResult).toEqual({
        done: true,
        outcome: 'failed',
        summary: 'GitHub Copilot task failed for job Dependency Audit.',
        credits: 1,
        errorDetail: 'Repository setup failed before PR creation.',
        externalRef: {
          issueNumber: 55,
          issueUrl: 'https://github.com/org/repo-one/issues/55',
          taskId: 'task-pre-pr-fail',
          taskUrl: 'https://github.com/org/repo-one/tasks/task-pre-pr-fail',
          pullNumber: null,
          pullUrl: null,
        },
      });

      // (b) Timeline reports copilot_work_finished_failure with no matched task or PR
      const timelineFailExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/agents/repos/org/repo-one/tasks') {
            return jsonResponse({ tasks: [] });
          }
          if (pathname === '/repos/org/repo-one/issues/55/timeline') {
            return jsonResponse([{ event: 'assigned' }, { event: 'copilot_work_finished_failure' }]);
          }
          throw new Error(`Unexpected ${url}`);
        }),
      });

      const timelineFailure = await timelineFailExec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }));
      expect(timelineFailure).toEqual({
        done: true,
        outcome: 'failed',
        summary: 'GitHub Copilot failed for job Dependency Audit before opening a pull request.',
        credits: null,
        errorDetail: 'GitHub Copilot failed before opening a pull request.',
        externalRef: {
          issueNumber: 55,
          issueUrl: 'https://github.com/org/repo-one/issues/55',
          taskId: null,
          taskUrl: null,
          pullNumber: null,
          pullUrl: null,
        },
      });

      // (c) Timeline reports copilot_work_finished with no PR after Copilot is unassigned -> failed
      const timelineUnassignedExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/agents/repos/org/repo-one/tasks') {
            return jsonResponse({ tasks: [] });
          }
          if (pathname === '/repos/org/repo-one/issues/55/timeline') {
            return jsonResponse([{ event: 'copilot_work_finished' }]);
          }
          if (pathname === '/repos/org/repo-one/issues/55') {
            return jsonResponse({ number: 55, id: 5500, node_id: 'I_kwDO55', assignees: [] });
          }
          throw new Error(`Unexpected ${url}`);
        }),
      });
      const finishedNoPr = await timelineUnassignedExec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }));
      expect(finishedNoPr).toMatchObject({
        done: true,
        outcome: 'failed',
        errorDetail: 'GitHub Copilot finished without opening a pull request.',
        credits: null,
      });

      // (d) Matching by issue number, by global_id, non-matching pre-PR task falling through to copilot_work_finished (still assigned),
      // plus non-draft_pr outputPolicy rejection on poll.
      const byGlobalIdExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/agents/repos/org/repo-one/tasks') {
            return jsonResponse({
              tasks: [
                {
                  id: 'other-creator',
                  state: 'in_progress',
                  created_at: '2026-12-10T12:00:05Z',
                  creator: { id: 999 },
                  artifacts: [],
                },
                {
                  id: 'task-unrelated-issue',
                  state: 'in_progress',
                  created_at: '2026-12-10T12:00:05Z',
                  creator: { id: 42 },
                  artifacts: [{ type: 'issue', data: { id: 1111, global_id: 'I_other' } }],
                },
                {
                  id: 'task-by-node',
                  state: 'in_progress',
                  created_at: '2026-12-10T12:00:05Z',
                  creator: { id: 42 },
                  artifacts: [{ type: 'issue', data: { global_id: 'I_kwDO55_NODE' } }],
                  sessions: [],
                },
              ],
            });
          }
          if (pathname === '/repos/org/repo-one/issues/55') {
            return jsonResponse({ number: 55, id: 9999, node_id: 'I_kwDO55_NODE', assignees: [] });
          }
          throw new Error(`Unexpected ${url}`);
        }),
      });
      const activeByNode = await byGlobalIdExec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }));
      expect(activeByNode).toMatchObject({
        done: false,
        externalRef: { issueNumber: 55, taskId: 'task-by-node' },
      });

      const stillAssignedExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/agents/repos/org/repo-one/tasks') {
            return jsonResponse({
              tasks: [
                {
                  id: 'task-wrong-art',
                  state: 'in_progress',
                  created_at: '2026-12-10T12:00:05Z',
                  creator: { id: 42 },
                  artifacts: [{ type: 'note', data: {} }],
                },
              ],
            });
          }
          if (pathname === '/repos/org/repo-one/issues/55') {
            return jsonResponse({
              number: 55,
              id: 5500,
              node_id: 'I_kwDO55',
              assignees: [{ login: 'copilot-swe-agent[bot]' }],
            });
          }
          if (pathname === '/repos/org/repo-one/issues/55/timeline') {
            return jsonResponse([{ event: 'copilot_work_finished' }]);
          }
          throw new Error(`Unexpected ${url}`);
        }),
      });
      const stillWorking = await stillAssignedExec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }));
      expect(stillWorking.done).toBe(false);

      // Timeline 404 (lookup returns null) returns done: false cleanly.
      const timeline404Exec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/agents/repos/org/repo-one/tasks') {
            return jsonResponse({ tasks: [] });
          }
          if (pathname === '/repos/org/repo-one/issues/55/timeline') {
            return jsonResponse({ message: 'Not Found' }, 404);
          }
          throw new Error(`Unexpected ${url}`);
        }),
      });
      expect((await timeline404Exec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }))).done).toBe(false);

      const byNumberExec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/agents/repos/org/repo-one/tasks') {
            return jsonResponse({
              tasks: [
                {
                  id: 'task-by-num',
                  state: 'in_progress',
                  created_at: '2026-12-10T12:00:05Z',
                  creator: { id: 42 },
                  artifacts: [{ type: 'issue', data: { number: 55 } }],
                  sessions: [],
                },
              ],
            });
          }
          if (pathname === '/repos/org/repo-one/issues/55') {
            return jsonResponse({ number: 55, id: 9999, node_id: 'I_other', assignees: [] });
          }
          throw new Error(`Unexpected ${url}`);
        }),
      });
      const activeByNum = await byNumberExec.poll(makePollInput({
        issueNumber: 55,
        issueUrl: 'https://github.com/org/repo-one/issues/55',
        taskId: null,
        taskUrl: null,
        pullNumber: null,
        pullUrl: null,
      }));
      expect(activeByNum).toMatchObject({
        done: false,
        externalRef: { issueNumber: 55, taskId: 'task-by-num' },
      });

      await expect(
        byNumberExec.poll(makePollInput(
          { issueNumber: 55, issueUrl: 'https://github.com/org/repo-one/issues/55', taskId: null, taskUrl: null, pullNumber: null, pullUrl: null },
          { outputPolicy: 'report_only' },
        )),
      ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    });

    it('PR #113 Thread #7: reconcileMarkerIssue finds existing tracking issue by hidden marker or returns null when absent', async () => {
      const store = setupStore();
      const marker = jobRunMarker('dep-audit', 'sched-20261210T0800Z');
      let returnIssue = true;
      const exec = createGitHubManagedJobExecutor({
        store,
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        fetcher: vi.fn(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/user') return jsonResponse({ login: 'alice', id: 42 });
          if (pathname === '/repos/org/repo-one/issues') {
            return jsonResponse(
              returnIssue
                ? [{ number: 109, id: 10900, html_url: 'https://github.com/org/repo-one/issues/109', body: `desc\n\n${marker}` }]
                : [],
            );
          }
          throw new Error(`Unexpected ${url}`);
        }),
      });

      await expect(exec.reconcileMarkerIssue({
        requester,
        connectionId: 'c1',
        jobId: 'dep-audit',
        runKey: 'sched-20261210T0800Z',
        startedAt: '2026-12-10T12:00:00.000Z',
      })).resolves.toEqual({
        issueNumber: 109,
        issueUrl: 'https://github.com/org/repo-one/issues/109',
      });

      returnIssue = false;
      await expect(exec.reconcileMarkerIssue({
        requester,
        connectionId: 'c1',
        jobId: 'dep-audit',
        runKey: 'sched-20261210T0800Z',
        startedAt: '2026-12-10T12:00:00.000Z',
      })).resolves.toBeNull();
    });
  });
});
