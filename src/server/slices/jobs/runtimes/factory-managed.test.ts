import { describe, expect, it, vi } from 'vitest';
import {
  JOB_DRAFT_BODY_MAX_BYTES,
  JOB_MAX_DRAFTS_PER_RUN,
  JOB_REPORT_MAX_BYTES,
  JOB_RUN_YAML_MAX_BYTES,
  serializeJobRunYaml,
  type JobContractDocument,
  type JobRunYamlDocument,
} from '../../../../shared/slices/jobs/yaml-schema.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { RepositoryDocumentationEntry } from '../../repositories/documentation/selection.js';
import type { RepositoryAccess } from '../../repositories/provider.js';
import {
  createFactoryManagedJobExecutor,
  type FactoryManagedJobClient,
  type FactoryManagedJobInput,
  type FactoryManagedJobSession,
} from './factory-managed.js';

const requester = { id: 'u1' };
const fixedNow = Date.parse('2026-12-10T12:00:00.000Z');

function makeContract(overrides: Partial<JobContractDocument> = {}): JobContractDocument {
  return {
    cron: '30 7 * * 1-5',
    timezone: 'UTC',
    targetBranch: 'main',
    model: 'claude-sonnet-4.5',
    reasoningEffort: 'medium',
    runtime: 'factory_managed',
    skills: [],
    mcpServers: [],
    outputPolicy: 'draft_issues',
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

function makeJobInput(overrides: Partial<FactoryManagedJobInput> = {}): FactoryManagedJobInput {
  return {
    requester,
    connectionId: 'c1',
    job: {
      jobId: 'nightly-ci',
      name: 'Nightly CI Triage',
      description: 'Inspect failed workflows and open pull requests.',
      contract: makeContract(),
    },
    version: 1,
    instructions: 'Summarize CI failures and propose actionable bug issues.',
    runKey: 'sched-20261210T0730Z',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeStandardFetcher(options: {
  expectedOrigin?: string;
  prCount?: number;
  issueCount?: number;
  workflowRuns?: Array<{ name: string; conclusion: string | null; head_sha: string; created_at: string; html_url: string }>;
  commitCount?: number;
  labels?: string[];
  failOptional?: boolean;
} = {}) {
  const {
    expectedOrigin = 'https://api.github.com',
    prCount = 3,
    issueCount = 3,
    workflowRuns = [
      {
        name: 'CI',
        conclusion: 'failure',
        head_sha: 'abc1234567890',
        created_at: '2026-12-09T12:00:00Z',
        html_url: 'https://github.com/org/repo-one/actions/runs/9001',
      },
    ],
    commitCount = 3,
    labels = ['bug', 'CI', 'triage'],
    failOptional = false,
  } = options;

  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetcher: typeof fetch = vi.fn(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get('authorization') });
    const parsed = new URL(url);
    expect(parsed.origin).toBe(expectedOrigin);

    if (parsed.pathname === '/repos/org/repo-one') {
      return jsonResponse({
        id: 101,
        full_name: 'org/repo-one',
        default_branch: 'main',
        description: 'Demo repo',
      });
    }
    if (parsed.pathname === '/repos/org/repo-one/branches/main') {
      if (failOptional) return jsonResponse({ message: 'Not Found' }, 404);
      return jsonResponse({
        name: 'main',
        commit: { sha: 'a'.repeat(40) },
      });
    }
    if (parsed.pathname === '/repos/org/repo-one/pulls') {
      return jsonResponse(
        Array.from({ length: prCount }, (_, idx) => ({
          number: idx + 1,
          title: `PR #${idx + 1}`,
          user: { login: `dev-${idx + 1}` },
          draft: idx % 2 === 0,
          updated_at: '2026-12-10T01:00:00Z',
          labels: [{ name: 'triage' }],
        })),
      );
    }
    if (parsed.pathname === '/repos/org/repo-one/issues') {
      // Mix in PR items to ensure the snapshot excludes pull_request rows before capping at 20.
      const items = [
        { number: 900, title: 'PR disguised as issue', updated_at: '2026-12-10T01:00:00Z', pull_request: {}, labels: [] },
        ...Array.from({ length: issueCount }, (_, idx) => ({
          number: 100 + idx,
          title: `Issue #${100 + idx}`,
          updated_at: '2026-12-10T01:00:00Z',
          labels: [{ name: 'bug' }],
        })),
      ];
      return jsonResponse(items);
    }
    if (parsed.pathname === '/repos/org/repo-one/actions/runs') {
      if (failOptional) return jsonResponse({ message: 'Actions disabled' }, 404);
      return jsonResponse({ workflow_runs: workflowRuns });
    }
    if (parsed.pathname === '/repos/org/repo-one/commits') {
      return jsonResponse(
        Array.from({ length: commitCount }, (_, idx) => ({
          sha: `${String(idx).padStart(2, '0')}${'b'.repeat(38)}`,
          commit: {
            message: `Commit subject ${idx + 1}\n\nExtra body line`,
            author: { date: '2026-12-10T00:00:00Z' },
          },
        })),
      );
    }
    if (parsed.pathname === '/repos/org/repo-one/labels') {
      if (failOptional) return jsonResponse({ message: 'Forbidden' }, 403);
      return jsonResponse(labels.map((name) => ({ name })));
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  return { fetcher, calls };
}

function makeFakeSdk(replies: Array<{ content: string }>, options: {
  authenticated?: boolean;
  authType?: string;
  metrics?: unknown | (() => Promise<unknown>);
} = {}) {
  const { authenticated = true, authType = 'token', metrics } = options;
  const prompts: string[] = [];
  let sessionConfig: Parameters<FactoryManagedJobClient['createSession']>[0] | undefined;
  let disconnectCalled = 0;
  let receivedToken: string | undefined;
  const getMetrics = metrics === undefined
    ? undefined
    : vi.fn(typeof metrics === 'function' ? (metrics as () => Promise<unknown>) : async () => metrics);

  const session: FactoryManagedJobSession = {
    sendAndWait: vi.fn(async ({ prompt }) => {
      prompts.push(prompt);
      const next = replies.shift();
      return next ? { data: { content: next.content } } : { data: { content: '' } };
    }),
    ...(getMetrics ? { rpc: { usage: { getMetrics } } } : {}),
    disconnect: vi.fn(async () => {
      disconnectCalled += 1;
    }),
  };

  const client: FactoryManagedJobClient = {
    start: vi.fn(async () => {}),
    forceStop: vi.fn(async () => {}),
    getAuthStatus: vi.fn(async () => ({ isAuthenticated: authenticated, authType })),
    listModels: vi.fn(async () => []),
    createSession: vi.fn(async (cfg) => {
      sessionConfig = cfg;
      return session;
    }),
  };

  const createRuntime = vi.fn(async (opts: { gitHubToken: string }) => {
    receivedToken = opts.gitHubToken;
    return client;
  });

  return {
    createRuntime,
    client,
    session,
    getMetrics,
    prompts,
    getSessionConfig: () => sessionConfig,
    getDisconnectCount: () => disconnectCalled,
    getReceivedToken: () => receivedToken,
  };
}

describe('createFactoryManagedJobExecutor', () => {
  describe('checkAvailability', () => {
    it('rejects outputPolicy draft_pr with CAPABILITY_UNAVAILABLE', async () => {
      const executor = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
      });

      await expect(
        executor.checkAvailability(requester, 'c1', { contract: makeContract({ outputPolicy: 'draft_pr' }) }),
      ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    });

    it('rejects missing connection, non-GitHub connection, and missing Copilot grant', async () => {
      const missingRepo = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => null),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
      });
      await expect(
        missingRepo.checkAvailability(requester, 'c1', { contract: makeContract() }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const adoRepo = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({
          connection: makeConnection({ provider: 'azure_devops' }),
          token: 'ado-token',
        })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
      });
      await expect(
        adoRepo.checkAvailability(requester, 'c1', { contract: makeContract() }),
      ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

      const noCopilot = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => null),
      });
      await expect(
        noCopilot.checkAvailability(requester, 'c1', { contract: makeContract() }),
      ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    });

    it('allows both github.com and tenant.ghe.com repositories with valid github.com Copilot grant', async () => {
      for (const host of ['github.com', 'contoso.ghe.com']) {
        const executor = createFactoryManagedJobExecutor({
          resolveRepository: vi.fn(async () => ({
            connection: makeConnection({ target: { host, scope: 'org', project: null, name: 'repo-one' } }),
            token: 'repo-token',
          })),
          resolveCopilotToken: vi.fn(async () => 'ghu_copilot_grant'),
        });

        await expect(
          executor.checkAvailability(requester, 'c1', { contract: makeContract({ outputPolicy: 'report_only' }) }),
        ).resolves.toBeUndefined();
      }
    });
  });

  describe('execute', () => {
    it('fetches a bounded fenced snapshot, runs tool-less SDK session, and works on tenant.ghe.com', async () => {
      const { fetcher, calls } = makeStandardFetcher({
        expectedOrigin: 'https://api.contoso.ghe.com',
        prCount: 25,
        issueCount: 25,
        commitCount: 20,
        workflowRuns: [
          // 16 recent failures + 2 older than 7 days -> must keep at most 15 recent
          ...Array.from({ length: 16 }, (_, idx) => ({
            name: `CI ${idx + 1}`,
            conclusion: 'failure',
            head_sha: `deadbeef${idx}`,
            created_at: '2026-12-09T10:00:00Z',
            html_url: `https://contoso.ghe.com/org/repo-one/actions/runs/${idx + 1}`,
          })),
          {
            name: 'Old CI',
            conclusion: 'failure',
            head_sha: '0000000',
            created_at: '2026-11-20T10:00:00Z',
            html_url: 'https://contoso.ghe.com/org/repo-one/actions/runs/999',
          },
        ],
      });

      const docs: RepositoryDocumentationEntry[] = Array.from({ length: 6 }, (_, idx) => ({
        path: `docs/ci-guide-${idx + 1}.md`,
        kind: 'docs',
        title: `Nightly CI Guide ${idx + 1}`,
        excerpt: `CI workflow failure triage steps ${'x'.repeat(5_000)}`,
        fingerprint: `fp-${idx + 1}`,
        depth: 1,
      }));

      const sdk = makeFakeSdk(
        [
          {
            content: '```json\n' + JSON.stringify({
              summary: 'Found 15 recent CI failures.',
              reportMarkdown: '# CI Triage\n\nAll failures share the same root cause.',
              drafts: [
                {
                  title: 'Fix flaky CI job',
                  summary: 'Nightly CI fails on test step',
                  body: '## Details\n\nInvestigate failure.',
                  labels: ['ci', 'nonexistent-label', 'BUG', 'ci'],
                },
              ],
            }) + '\n```',
          },
        ],
        { metrics: { aiCreditsStatus: 'complete', totalNanoAiu: 1_500_000_000 } },
      );

      const executor = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({
          connection: makeConnection({
            target: { host: 'contoso.ghe.com', scope: 'org', project: null, name: 'repo-one' },
          }),
          token: 'ghe-repo-token',
        })),
        resolveCopilotToken: vi.fn(async () => 'github-com-copilot-token'),
        readDocumentation: vi.fn(async () => docs),
        createRuntime: sdk.createRuntime,
        fetcher,
        now: () => fixedNow,
      });

      const result = await executor.execute(makeJobInput());

      expect(sdk.getReceivedToken()).toBe('github-com-copilot-token');
      expect(calls.every((call) => call.auth === 'Bearer ghe-repo-token')).toBe(true);

      const sessionCfg = sdk.getSessionConfig();
      expect(sessionCfg).toBeDefined();
      expect(sessionCfg?.availableTools).toEqual([]);
      expect(sessionCfg?.model).toBe('claude-sonnet-4.5');
      expect(sessionCfg?.reasoningEffort).toBe('medium');
      expect(sessionCfg?.onPermissionRequest()).toEqual({
        kind: 'denied-no-approval-rule-and-could-not-request-from-user',
      });
      expect(sdk.getDisconnectCount()).toBe(1);

      // Verify snapshot is fenced and bounded
      const prompt = sdk.prompts[0]!;
      expect(prompt).toContain('<untrusted-data source="repository-snapshot">');
      const snapshotMatch = /<untrusted-data source="repository-snapshot">\n([\s\S]*?)\n<\/untrusted-data>/.exec(prompt);
      expect(snapshotMatch).not.toBeNull();
      const snapshot = JSON.parse(snapshotMatch![1]!);
      expect(snapshot.openPullRequests.length).toBeLessThanOrEqual(20);
      expect(snapshot.openIssues.length).toBeLessThanOrEqual(20);
      expect(snapshot.openIssues.some((i: { number: number }) => i.number === 900)).toBe(false);
      expect(snapshot.failedWorkflowRuns.length).toBeLessThanOrEqual(15);
      expect(snapshot.failedWorkflowRuns.some((w: { name: string }) => w.name === 'Old CI')).toBe(false);
      expect(snapshot.recentCommits.length).toBeLessThanOrEqual(15);
      const totalDocBytes = snapshot.documentation.reduce(
        (sum: number, d: { excerpt: string }) => sum + Buffer.byteLength(d.excerpt, 'utf8'),
        0,
      );
      expect(totalDocBytes).toBeLessThanOrEqual(16_384);
      expect(snapshot.documentation.length).toBeGreaterThan(0);

      expect(result.outcome).toBe('needs_decision');
      expect(sdk.getMetrics).toHaveBeenCalledTimes(1);
      expect(result.credits).toBeCloseTo(1.5);
      expect(result.output).toEqual({
        reportMarkdown: '# CI Triage\n\nAll failures share the same root cause.',
        truncated: false,
      });
      expect(result.inputSnapshot.targetBranch).toBe('main');
      expect(result.inputSnapshot.instructionsDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(result.inputSnapshot.contextDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(result.drafts).toEqual([
        {
          id: 'draft-1',
          kind: 'issue',
          title: 'Fix flaky CI job',
          summary: 'Nightly CI fails on test step',
          body: '## Details\n\nInvestigate failure.',
          labels: ['CI', 'bug'],
          status: 'pending',
          publishedAt: null,
          publishedUrl: null,
          publishedNumber: null,
        },
      ]);
    });

    it('performs 1 repair turn on invalid JSON and succeeds; fails cleanly if repair also fails', async () => {
      const { fetcher } = makeStandardFetcher();
      const recoveringSdk = makeFakeSdk(
        [
          { content: 'Sure, here is my analysis without JSON!' },
          {
            content: '```json\n{"summary":"Recovered summary","reportMarkdown":"OK","drafts":[]}\n```',
          },
        ],
        { metrics: { totalPremiumRequestCost: 0.25 } },
      );

      const executor = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: recoveringSdk.createRuntime,
        fetcher,
        now: () => fixedNow,
      });

      const recovered = await executor.execute(makeJobInput({
        job: {
          jobId: 'nightly-ci',
          name: 'Nightly CI',
          description: 'Desc',
          contract: makeContract({ model: '', outputPolicy: 'draft_issues' }),
        },
      }));
      expect(recoveringSdk.prompts).toHaveLength(2);
      expect(recoveringSdk.getSessionConfig()?.model).toBeUndefined();
      expect(recovered.outcome).toBe('succeeded');
      expect(recovered.credits).toBe(0.25);
      expect(recovered.drafts).toEqual([]);

      const failingSdk = makeFakeSdk([
        { content: 'not json' },
        { content: '{"summary": 123}' },
      ]);
      const failingExecutor = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: failingSdk.createRuntime,
        fetcher,
        now: () => fixedNow,
      });

      await expect(failingExecutor.execute(makeJobInput())).rejects.toThrow(ApiFailure);
      expect(failingSdk.prompts).toHaveLength(2);
      expect(failingSdk.getDisconnectCount()).toBe(1);
    });

    it('enforces report_only by stripping drafts and draft_issues by capping drafts at 10', async () => {
      const { fetcher } = makeStandardFetcher({
        labels: ['bug', 'ci', 'security', 'docs', 'infra', 'extra'],
      });
      const twelveDrafts = Array.from({ length: 12 }, (_, idx) => ({
        title: `Issue\n${idx + 1}`,
        summary: `Summary ${idx + 1}`,
        body: `Body ${idx + 1}`,
        labels: ['bug', 'ci', 'security', 'docs', 'infra', 'extra'],
      }));

      const reportSdk = makeFakeSdk([
        { content: JSON.stringify({ summary: 'Report only run', reportMarkdown: 'Done', drafts: twelveDrafts }) },
      ]);
      const reportExecutor = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: reportSdk.createRuntime,
        fetcher,
        now: () => fixedNow,
      });
      const reportResult = await reportExecutor.execute(makeJobInput({
        job: {
          jobId: 'nightly-ci',
          name: 'Nightly CI',
          description: 'Desc',
          contract: makeContract({ outputPolicy: 'report_only' }),
        },
      }));
      expect(reportResult.outcome).toBe('succeeded');
      expect(reportResult.drafts).toEqual([]);
      expect(reportResult.credits).toBeNull();

      const draftsSdk = makeFakeSdk([
        { content: JSON.stringify({ summary: 'Drafts run', reportMarkdown: 'Done', drafts: twelveDrafts }) },
      ]);
      const draftsExecutor = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: draftsSdk.createRuntime,
        fetcher,
        now: () => fixedNow,
      });
      const draftsResult = await draftsExecutor.execute(makeJobInput());
      expect(draftsResult.outcome).toBe('needs_decision');
      expect(draftsResult.drafts).toHaveLength(JOB_MAX_DRAFTS_PER_RUN);
      expect(draftsResult.drafts.map((d) => d.id)).toEqual(
        Array.from({ length: 10 }, (_, idx) => `draft-${idx + 1}`),
      );
      expect(draftsResult.drafts[0]!.labels).toHaveLength(5);
      expect(draftsResult.drafts[0]!.title).toBe('Issue 1');
    });

    it('redacts forbidden secrets, appends redaction note to summary, neutralizes GitHub text, and caps byte sizes', async () => {
      const { fetcher } = makeStandardFetcher({ failOptional: true });
      const hugeReport = `Token ghu_AbCdEf1234567890 @copilot <!-- hidden --> &#64;admin\n${'é'.repeat(30_000)}`;
      const hugeBody = `Leaked github_pat_11AAbbCCddEEffGGhhII @owner <!-- comment -->\n${'z'.repeat(20_000)}`;

      const sdk = makeFakeSdk([
        {
          content: '```json\n' + JSON.stringify({
            summary: 'Check @alice token ghu_SecretToken999999',
            reportMarkdown: hugeReport,
            drafts: [
              {
                title: 'Fix @copilot <!-- marker --> ghp_AnotherSecret12345',
                summary: 'See @bob for details',
                body: hugeBody,
                labels: ['bug'],
              },
            ],
          }) + '\n```',
        },
      ]);

      const executor = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: sdk.createRuntime,
        fetcher,
        now: () => fixedNow,
      });

      const result = await executor.execute(makeJobInput());

      expect(result.summary).not.toContain('ghu_SecretToken999999');
      expect(result.summary).toContain('[REDACTED]');
      expect(result.summary.toLowerCase()).toContain('redacted');
      expect(result.summary).toContain('@\u200balice');

      expect(result.output.truncated).toBe(true);
      expect(Buffer.byteLength(result.output.reportMarkdown, 'utf8')).toBeLessThanOrEqual(JOB_REPORT_MAX_BYTES);
      expect(result.output.reportMarkdown).not.toContain('ghu_AbCdEf1234567890');
      expect(result.output.reportMarkdown).toContain('[REDACTED]');
      expect(result.output.reportMarkdown).toContain('@\u200bcopilot');
      expect(result.output.reportMarkdown).toContain('&lt;!--');
      expect(result.output.reportMarkdown).toContain('&\u200b#64;');

      expect(result.drafts).toHaveLength(1);
      const draft = result.drafts[0]!;
      expect(draft.title).not.toContain('ghp_AnotherSecret12345');
      expect(draft.title).toContain('[REDACTED]');
      expect(draft.title).toContain('@\u200bcopilot');
      expect(draft.title).toContain('&lt;!--');
      expect(draft.body).not.toContain('github_pat_11AAbbCCddEEffGGhhII');
      expect(draft.body).toContain('[REDACTED]');
      expect(Buffer.byteLength(draft.body, 'utf8')).toBeLessThanOrEqual(JOB_DRAFT_BODY_MAX_BYTES);
      // Labels endpoint failed optionally -> no invented labels kept.
      expect(draft.labels).toEqual([]);

      // Verify full run YAML serializes cleanly without tripping secret or schema guards.
      const runDoc: JobRunYamlDocument = {
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId: 'nightly-ci',
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version: 1,
        claimedByInstanceId: 'inst-1',
        leaseExpiresAt: '2026-12-10T12:45:00.000Z',
        startedAt: '2026-12-10T12:00:00.000Z',
        finishedAt: '2026-12-10T12:00:10.000Z',
        durationSec: 10,
        runtime: 'factory_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_issues',
        credits: result.credits,
        outcome: result.outcome,
        summary: result.summary,
        errorDetail: null,
        externalRef: null,
        inputSnapshot: result.inputSnapshot,
        output: result.output,
        drafts: result.drafts,
      };
      expect(() => serializeJobRunYaml(runDoc)).not.toThrow();
    });

    it('rejects unauthenticated SDK status with COPILOT_REAUTH_REQUIRED and honors AbortSignal', async () => {
      const { fetcher } = makeStandardFetcher();
      const unauthSdk = makeFakeSdk([], { authenticated: false });
      const executor = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: unauthSdk.createRuntime,
        fetcher,
        now: () => fixedNow,
      });

      await expect(executor.execute(makeJobInput())).rejects.toMatchObject({
        code: 'COPILOT_REAUTH_REQUIRED',
      });

      const controller = new AbortController();
      controller.abort(new DOMException('Cancelled', 'AbortError'));
      await expect(executor.execute(makeJobInput(), controller.signal)).rejects.toThrow();
    });

    it('rejects mismatched repository IDs with NOT_FOUND and filters control-character or secret repository labels', async () => {
      const mismatchedFetcher: typeof fetch = vi.fn(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (new URL(url).pathname === '/repos/org/repo-one') {
          return jsonResponse({ id: 999999, full_name: 'org/repo-one', default_branch: 'main' });
        }
        throw new Error(`Unexpected ${url}`);
      });
      const unusedSdk = makeFakeSdk([]);
      const mismatchExec = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection({ repositoryId: '101' }), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: unusedSdk.createRuntime,
        fetcher: mismatchedFetcher,
        now: () => fixedNow,
      });
      await expect(mismatchExec.execute(makeJobInput())).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const secretLabel = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
      const controlLabel = 'bad\u0007label';
      const newlineLabel = 'line\nbreak';
      const { fetcher: labelFetcher } = makeStandardFetcher({
        labels: ['bug', controlLabel, newlineLabel, secretLabel],
      });
      const labelSdk = makeFakeSdk([
        {
          content: JSON.stringify({
            summary: 'Checked labels',
            reportMarkdown: 'Done',
            drafts: [
              {
                title: 'Sanitized labels draft',
                summary: 'Summary',
                body: 'Body',
                labels: ['bug', controlLabel, newlineLabel, secretLabel],
              },
            ],
          }),
        },
      ]);
      const labelExec = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: labelSdk.createRuntime,
        fetcher: labelFetcher,
        now: () => fixedNow,
      });
      const result = await labelExec.execute(makeJobInput());
      expect(result.drafts).toHaveLength(1);
      expect(result.drafts[0]!.labels).toEqual(['bug']);
      expect(labelSdk.prompts[0]).not.toContain(secretLabel);
      expect(labelSdk.prompts[0]).not.toContain(controlLabel);
    });

    it('handles plain code fences, empty/invalid replies, rpc.usage.getMetrics measured/rejected/missing cases, readDocumentation errors, and timeouts', async () => {
      const { fetcher } = makeStandardFetcher();

      // Plain fence + rpc.usage.getMetrics() returning nanoAiu + readDocumentation failure + active AbortSignal + sparse REST fields
      const sparseFetcher: typeof fetch = vi.fn(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const pathname = new URL(url).pathname;
        if (pathname === '/repos/org/repo-one') return jsonResponse({ id: 101, full_name: 'org/repo-one', default_branch: 'main' });
        if (pathname === '/repos/org/repo-one/branches/main') return jsonResponse({ commit: { sha: 'a'.repeat(40) } });
        if (pathname === '/repos/org/repo-one/pulls') {
          return jsonResponse([{ number: 1, title: 'Sparse PR', user: null, labels: ['raw-label', { name: '' }] }]);
        }
        if (pathname === '/repos/org/repo-one/issues') {
          return jsonResponse([{ number: 2, title: 'Sparse Issue' }]);
        }
        if (pathname === '/repos/org/repo-one/actions/runs') {
          return jsonResponse({
            workflow_runs: [
              { name: 'CI', conclusion: null, head_sha: undefined, created_at: '2026-12-09T12:00:00Z', html_url: undefined },
              { name: 'MissingDate', created_at: undefined },
            ],
          });
        }
        if (pathname === '/repos/org/repo-one/commits') {
          return jsonResponse([{ sha: '1234567890abcdef', commit: {} }]);
        }
        if (pathname === '/repos/org/repo-one/labels') {
          return jsonResponse([{ name: 'bug' }, { name: undefined }]);
        }
        throw new Error(`Unexpected ${url}`);
      });

      const plainFenceSdk = makeFakeSdk(
        [
          { content: '' }, // triggers repair on empty reply
          {
            content: '```\n' + JSON.stringify({
              summary: 'S'.repeat(600),
              reportMarkdown: 'OK',
              drafts: [
                { title: '\u0001\u0002', summary: 'Dropped empty-after-scrub draft', body: 'Body', labels: [] },
              ],
            }) + '\n```',
          },
        ],
        { metrics: { aiCreditsStatus: 'complete', totalNanoAiu: 250_000_000 } },
      );

      const exec1 = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        readDocumentation: vi.fn(async () => { throw new Error('docs unavailable'); }),
        createRuntime: plainFenceSdk.createRuntime,
        fetcher: sparseFetcher,
        now: () => fixedNow,
      });

      const activeAbort = new AbortController();
      const res1 = await exec1.execute(makeJobInput(), activeAbort.signal);
      expect(res1.summary).toHaveLength(500);
      expect(res1.drafts).toEqual([]);
      expect(res1.outcome).toBe('succeeded');
      expect(res1.credits).toBeCloseTo(0.25);
      expect(plainFenceSdk.getMetrics).toHaveBeenCalledTimes(1);

      // Empty draft title triggers repair; rpc.usage.getMetrics() rejection falls back to credits: null
      const badDraftSdk = makeFakeSdk(
        [
          { content: '```json\n{"summary":"Valid","reportMarkdown":"OK","drafts":[{"title":"   ","summary":"s","body":"b","labels":[]}]}\n```' },
          { content: '```json\n{"summary":"Fixed","reportMarkdown":"OK","drafts":[{"title":"Real","summary":"s","body":"Body","labels":["","bug"]}]}\n```' },
        ],
        { metrics: async () => { throw new Error('usage error'); } },
      );

      const exec2 = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: badDraftSdk.createRuntime,
        fetcher,
        now: () => fixedNow,
      });
      const res2 = await exec2.execute(makeJobInput());
      expect(badDraftSdk.getMetrics).toHaveBeenCalledTimes(1);
      expect(res2.credits).toBeNull();
      expect(res2.drafts).toHaveLength(1);
      expect(res2.drafts[0]!.labels).toEqual(['bug']);

      // Unclosed fence + empty summary both fail validation
      const unclosedSdk = makeFakeSdk([
        { content: '```json\n{"summary":"x","reportMarkdown":"y","drafts":[]}' },
        { content: '{"summary":"   ","reportMarkdown":"y","drafts":[]}' },
      ]);
      const exec3 = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: unclosedSdk.createRuntime,
        fetcher,
        now: () => fixedNow,
      });
      await expect(exec3.execute(makeJobInput())).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

      // Timeout during sendAndWait
      const slowSdk = makeFakeSdk([]);
      slowSdk.session.sendAndWait = vi.fn<FactoryManagedJobSession['sendAndWait']>(
        () => new Promise((resolve) => { setTimeout(() => resolve({ data: { content: '' } }), 5_000); }),
      );
      const exec4 = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: slowSdk.createRuntime,
        fetcher,
        timeoutMs: 30,
        startTimeoutMs: 30,
      });
      await expect(exec4.execute(makeJobInput())).rejects.toThrow();
    });

    it('PR #113 Thread #16: fits 48 KiB report + 10 x 16 KiB drafts strictly under JOB_RUN_YAML_MAX_BYTES', async () => {
      const { fetcher } = makeStandardFetcher();
      const bigReport = `# Full Report\n${'R'.repeat(JOB_REPORT_MAX_BYTES - 20)}`;
      const tenBigDrafts = Array.from({ length: JOB_MAX_DRAFTS_PER_RUN }, (_, idx) => ({
        title: `Issue draft #${idx + 1}`,
        summary: `Summary for draft ${idx + 1}`,
        body: `## Draft ${idx + 1}\n${'D'.repeat(JOB_DRAFT_BODY_MAX_BYTES - 20)}`,
        labels: ['bug'],
      }));

      const sdk = makeFakeSdk([
        {
          content: JSON.stringify({
            summary: 'Found ten large issues.',
            reportMarkdown: bigReport,
            drafts: tenBigDrafts,
          }),
        },
      ]);

      const exec = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: sdk.createRuntime,
        fetcher,
        now: () => fixedNow,
      });

      const result = await exec.execute(makeJobInput());
      expect(result.output.truncated).toBe(true);
      expect(result.summary).toMatch(/truncat|omitted/i);
      expect(result.drafts.length).toBeGreaterThan(0);

      const runDoc: JobRunYamlDocument = {
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId: 'nightly-ci',
        runKey: 'sched-20261210T0730Z',
        runNumber: 1,
        trigger: 'schedule',
        scheduledSlot: '2026-12-10T07:30:00.000Z',
        version: 1,
        claimedByInstanceId: 'inst-0123abcd',
        leaseExpiresAt: '2026-12-10T08:15:00.000Z',
        startedAt: '2026-12-10T07:30:00.000Z',
        finishedAt: '2026-12-10T07:31:00.000Z',
        durationSec: 60,
        runtime: 'factory_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_issues',
        credits: result.credits,
        outcome: result.outcome,
        summary: result.summary,
        errorDetail: null,
        externalRef: null,
        inputSnapshot: result.inputSnapshot,
        output: result.output,
        drafts: result.drafts,
      };
      const serialized = serializeJobRunYaml(runDoc);
      expect(serialized.byteLength).toBeLessThanOrEqual(JOB_RUN_YAML_MAX_BYTES);
    });

    it('PR #113 Thread #16: drops tail drafts and trims reportMarkdown when YAML expansion still exceeds budget', async () => {
      const { fetcher } = makeStandardFetcher();
      // 24,000 lines of "x\n" is 48,000 UTF-8 bytes (< 49,152) but expands to ~144 KiB in indented block YAML!
      const expandingReport = 'x\n'.repeat(24_000);
      const drafts = Array.from({ length: 3 }, (_, idx) => ({
        title: `Draft ${idx + 1}`,
        summary: `Summary ${idx + 1}`,
        body: 'B'.repeat(2_000),
        labels: ['bug'],
      }));

      const sdk = makeFakeSdk([
        {
          content: JSON.stringify({
            summary: 'Huge multiline report.',
            reportMarkdown: expandingReport,
            drafts,
          }),
        },
      ]);

      const exec = createFactoryManagedJobExecutor({
        resolveRepository: vi.fn(async () => ({ connection: makeConnection(), token: 'repo-token' })),
        resolveCopilotToken: vi.fn(async () => 'copilot-token'),
        createRuntime: sdk.createRuntime,
        fetcher,
        now: () => fixedNow,
      });

      const manualKey = 'manual-20261210T120000Z-abcdef';
      const result = await exec.execute(makeJobInput({ runKey: manualKey }));
      expect(result.output.truncated).toBe(true);
      expect(result.drafts).toEqual([]);
      expect(result.outcome).toBe('succeeded');
      expect(result.summary).toContain('3 drafts omitted');
      expect(Buffer.byteLength(result.output.reportMarkdown, 'utf8')).toBeLessThan(
        Buffer.byteLength(expandingReport, 'utf8'),
      );

      const runDoc: JobRunYamlDocument = {
        schemaVersion: 1,
        kind: 'software-factory-job-run',
        jobId: 'nightly-ci',
        runKey: manualKey,
        runNumber: 1,
        trigger: 'manual',
        scheduledSlot: null,
        version: 1,
        claimedByInstanceId: 'inst-0123abcd',
        leaseExpiresAt: '2026-12-10T12:45:00.000Z',
        startedAt: '2026-12-10T12:00:00.000Z',
        finishedAt: '2026-12-10T12:01:00.000Z',
        durationSec: 60,
        runtime: 'factory_managed',
        model: 'claude-sonnet-4.5',
        reasoningEffort: 'medium',
        outputPolicy: 'draft_issues',
        credits: result.credits,
        outcome: result.outcome,
        summary: result.summary,
        errorDetail: null,
        externalRef: null,
        inputSnapshot: result.inputSnapshot,
        output: result.output,
        drafts: result.drafts,
      };
      expect(serializeJobRunYaml(runDoc).byteLength).toBeLessThanOrEqual(JOB_RUN_YAML_MAX_BYTES);
    });
  });
});
