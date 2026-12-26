import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test as base, type Page } from '@playwright/test';
import { buildApp } from '../../server/core/app.js';
import { openManagementRuntime } from '../../server/core/composition/management-runtime.js';
import { migrate } from '../../server/core/persistence/migrations.js';
import { openDatabase } from '../../server/core/persistence/open.js';
import { COST_BUCKETS } from '../../shared/slices/insights/constants.js';
import type { RunDetailDto, RunsOverviewDto } from '../../shared/slices/runs/schemas.js';
import { pulseFixture } from './shell-pulse.test-helper.js';

export { expect };

interface Fixtures {
  /** Fails every test in which the browser blocked something that a page wanted to load. */
  nothingBlocked: void;
  /** The address of a new factory. The page's browser has paired it and signed in. */
  signedInOrigin: string;
}

// What GitHub answers, for an owner who approves right away.
const github: Record<string, object> = {
  'https://github.com/login/device/code': {
    device_code: 'private-device', user_code: 'ABCD-EFGH', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5,
  },
  'https://github.com/login/oauth/access_token': {
    access_token: 'ghu_fixture', refresh_token: 'fixture-refresh', token_type: 'bearer', expires_in: 3600,
  },
  'https://api.github.com/user': { id: 42, login: 'owner', avatar_url: 'https://avatars.githubusercontent.com/u/42?v=4' },
};

/** A port that nothing uses, for a server whose address has to be known before it starts. */
export async function freePort(): Promise<number> {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address() as AddressInfo;
  await once(listener.close(), 'close');
  return port;
}

const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="20"/></svg>';

export const test = base.extend<Fixtures>({
  nothingBlocked: [async ({ context }, use) => {
    const blocked: string[] = [];
    await context.exposeFunction('reportBlocked', (what: string) => { blocked.push(what); });
    await context.addInitScript(() => addEventListener('securitypolicyviolation', ({ documentURI, effectiveDirective, blockedURI }) => {
      (window as unknown as { reportBlocked(what: string): void }).reportBlocked(`${documentURI}: ${effectiveDirective} blocked ${blockedURI}`);
    }));
    await use();
    // What a page loads last takes a moment to be blocked and reported. A page that is just being left can't answer.
    await Promise.all(context.pages().map((page) =>
      page.evaluate(() => new Promise((done) => { setTimeout(done, 100); })).catch(() => {})));
    expect(blocked, 'The content security policy in security-headers.ts blocked something').toEqual([]);
  }, { auto: true }],

  async signedInOrigin({ page }, use) {
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;

    const root = mkdtempSync(join(tmpdir(), 'factory-signed-in-'));
    const db = openDatabase(join(root, 'factory.sqlite'));
    migrate(db);
    // As a factory started from a checkout is. GitHub's update file isn't among the fake answers, so the
    // check finds nothing, as on a repository without releases.
    const management = openManagementRuntime(db, root, {
      publicOrigin: origin, githubClientId: 'factory-client', update: { kind: 'web', version: '0.1.0' },
    }, async (input) => {
      const reply = github[String(input)];
      return reply ? Response.json(reply) : new Response(null, { status: 404 });
    });
    const app = await buildApp({
      db, management, portal: management.portal, staticRoot: resolve('dist/web'), build: { version: '0.1.0', revision: null, builtAt: null, runUrl: null },
    });
    try {
      await app.listen({ host: '127.0.0.1', port });
      await page.route('https://avatars.githubusercontent.com/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: picture }));
      await page.goto(`${origin}/settings`);
      await page.getByLabel('Host pairing code').fill(management.setup.issueCode().code);
      await page.getByRole('button', { name: 'Pair this browser' }).click();
      await page.getByRole('button', { name: 'Sign in with GitHub' }).click();
      await expect(page.getByText('ABCD-EFGH')).toBeVisible();
      // Ask GitHub now instead of waiting for the next poll.
      db.exec('UPDATE management_flows SET next_poll = 0');
      await management.authorization!.pollNext();
      await page.getByRole('button', { name: 'Check approval' }).click();
      await expect(page.getByRole('button', { name: 'Account: owner' })).toBeVisible();
      await use(origin);
    } finally {
      await app.close();
      await management.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Answers the portal's requests as if the owner were signed in, with one repository, issue, pull request and run. */
export async function reviewedQueue(page: Page, measured = 0) {
  const head = 'a'.repeat(40);
  const at = '2026-12-10T09:00:00.000Z';
  const repositoryUrl = 'https://github.com/contoso/catalog-api';
  const connection = {
    id: 'c1', repoId: 'r1', name: 'contoso/catalog-api', repositoryUrl, provider: 'github',
    host: 'github.com', accountLabel: 'owner', access: 'checked', state: 'connected',
  };
  const connections = [connection];
  const pull = { number: 84, url: `${repositoryUrl}/pull/84` };
  const run: RunsOverviewDto['runs'][number] = {
    runId: 'run-42', workItemKey: '42', issueUrl: `${repositoryUrl}/issues/42`,
    title: `Check manifest ${'longIdentifier'.repeat(10)}`, repoId: 'r1', connectionId: 'c1', repoName: connection.name,
    state: 'working', stage: 'build', workMode: 'github_managed', liveSessions: 1, attention: null, pendingItems: [],
    plannerModel: 'gpt-5', pull: { ...pull, status: 'draft' }, pieces: [], createdAt: at, updatedAt: at,
    usage: { measured, unmeasuredSessions: 1, premiumRequests: null },
    hasFailedChecks: false, usedAllReviewRounds: false, planRevisions: 1,
  };
  const overview: RunsOverviewDto = {
    days: 30, repositories: [{ id: 'r1', connectionId: 'c1', name: connection.name, provider: 'github' }],
    unchecked: [], runs: [run], summary: {
      runsInFlight: 1, activeSessions: 1, needsYouRuns: 0, needsYouHasDecision: false, oldestWaitAt: null,
      prsOpened: 1, prsMerged: 0, prsClosedUnmerged: 0, credits: run.usage,
      medianCreditsPerMergedPr: { value: null, sampleSize: 0 }, dailyCredits: [], dailyRunsInFlight: [], models: [],
      friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
    },
  };
  const off = { available: false as const, reasonCode: 'ACTION_UNAVAILABLE' };
  const model = { model: 'gpt-5', reasoningEffort: null };
  const detail: RunDetailDto = {
    run: { ...run, pieceCounts: {} }, pull, meta: { connectionId: 'c1', repoId: 'r1', repoName: connection.name, startedBy: 'owner', createdAt: at },
    planner: model, implementer: model, reviewer: { ...model, sameFamily: true }, conflictStage: null,
    attention: null, pendingItems: [], plan: null, previousPlan: null, revisions: [], revisionsLeft: 1,
    pieces: [], sessions: [], actions: { approve: off, requestChanges: off, reject: off, retryPlanning: off, recheck: off, stop: off },
    activity: [], observedAt: at,
  };
  const issue = {
    key: '42', title: run.title, url: run.issueUrl, state: 'open', createdAt: at, author: null,
    assignees: [], revision: 'rev-1', linkedPr: null, run: { runId: run.runId, relation: 'parent' },
    launch: { available: false, reasonCode: 'RUN_ALREADY_ACTIVE' },
  };
  const path = `src/${'manifest-'.repeat(12)}check.ts`;
  const aggregate = {
    runs: 1, measuredRuns: 1, sessions: 2, credits: 0, averageCreditsPerRun: 0,
    premiumRequests: null, unmeasuredRuns: 0, unmeasuredSessions: 1,
  };
  let headSha = head;
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    const fileId = (headSha === head ? '1' : '2').repeat(64);
    const baseSnapshot = 'c'.repeat(64);
    const fileProof = (headSha === head ? '3' : '4').repeat(64);
    const snapshot = { fetchedAt: at, freshness: 'current', nextCursor: null };
    switch (url.pathname) {
      case '/api/me': return json({ user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] });
      case '/api/auth/csrf': return json({ csrfToken: 'fixture' });
      case '/api/connections': return json({ items: connections });
      case '/api/connections/c1/issues': return json({ ...snapshot, items: [{ ...issue, state: url.searchParams.get('state') }] });
      case '/api/connections/c1/issues/42': return json({
        issue, description: { format: 'markdown', content: 'Schema checks' }, comments: { items: [], nextCursor: null },
        edit: { available: true, revision: 'rev-1', fields: [{ name: 'title', required: true, value: issue.title }] },
      });
      case '/api/connections/c1/pull-requests': return json({ ...snapshot, items: [{
        key: '84', title: run.title, url: pull.url, state: url.searchParams.get('state'), draft: true, origin: 'factory',
        sourceBranch: 'change', targetBranch: 'main', author: null, session: null,
      }] });
      case '/api/runs': return json(overview);
      case '/api/run-pulse': return json(pulseFixture(overview));
      case '/api/insights': return json({
        range: url.searchParams.get('range'), repositories: overview.repositories, unchecked: [], totals: aggregate,
        models: [{ model: 'gpt-5', ...aggregate }], stages: [{ stage: 'implementation', ...aggregate }],
        modelStages: [{ model: 'gpt-5', stage: 'implementation', ...aggregate }],
        costBuckets: COST_BUCKETS.map((bucket, i) => ({ ...bucket, runs: i ? 0 : 1, credits: 0 })),
      });
      case '/api/insights/runs': return json({
        items: [{
          ...run, ...aggregate, models: ['gpt-5'], stages: ['implementation'], wholeRun: aggregate,
          selection: { ...aggregate, byModelStage: [{ ...aggregate, model: 'gpt-5', stage: 'implementation' }] },
        }], nextCursor: null,
      });
      case '/api/runs/run-42':
      case '/api/runs/run-42/refresh': return json(detail);
      case '/api/runs/run-42/pull': return json({ pull: {
        ...pull, title: 'Schema checks', headSha, headRef: 'change', baseRef: 'main', draft: true, merged: false, state: 'open',
        baseSnapshot, files: [{ path, previousPath: null, fileId, fileProof }], filesComplete: true, additions: 1, deletions: 0, changedFiles: 1,
        checks: { items: [], passed: 0, pending: 0, failed: 0, total: 0 }, documents: { plan: null, adr: null },
      } });
      case '/api/runs/run-42/pull/file':
        if (url.searchParams.get('headSha') !== headSha || url.searchParams.get('fileId') !== fileId ||
            url.searchParams.get('baseSnapshot') !== baseSnapshot || url.searchParams.get('fileProof') !== fileProof) {
          return route.fulfill({ status: 409 });
        }
        return json({ headSha, fileId, source: { state: 'text', text: headSha === head ? 'First revision' : 'Second revision' },
          diff: { state: 'unavailable' } });
      default: return route.fulfill({ status: 401 });
    }
  });
  return { path, detail, connection, connections, overview, advance: () => { headSha = 'b'.repeat(40); } };
}
