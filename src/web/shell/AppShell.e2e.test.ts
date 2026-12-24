import { expect, test, type Page } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { desktopMessage } from '../../shared/core/desktop.js';
import { buildArtifactManifest } from '../../shared/slices/artifacts/manifest.js';
import { COST_BUCKETS } from '../../shared/slices/insights/constants.js';
import type { RunDetailDto, RunsOverviewDto } from '../../shared/slices/runs/schemas.js';
import { buildApp } from '../../server/core/app.js';
import { createConfiguredPortal } from '../../server/core/composition/portal.js';
import { openCredentialVault } from '../../server/slices/identity/credentials.js';
import { createRegistry } from '../../server/slices/identity/github-hosts.js';
import { migrate } from '../../server/core/persistence/migrations.js';
import { openDatabase } from '../../server/core/persistence/open.js';
import { pulseFixture } from './shell-pulse.test-helper.js';

const scrollsSideways = () => document.documentElement.scrollWidth > innerWidth;

async function fitsEachWidth(page: Page, name: string) {
  for (const width of [1440, 1080, 616, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 720 });
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await page.evaluate(scrollsSideways), `${name} at ${width} CSS px`).toBe(false);
  }
}

/** Holds the next page's code until released, which keeps the loading message up. */
async function holdNextPage(page: Page) {
  const release = Promise.withResolvers<void>();
  await page.route('**/assets/immutable/nodes/*.js', async (route) => {
    await release.promise;
    await route.continue();
  });
  return release.resolve;
}

test('serves the signed-out shell at a direct link without fixtures or horizontal overflow', async ({ page }) => {
  const response = await page.goto('/issues');
  expect(response?.status()).toBe(200);
  const rail = page.getByRole('navigation', { name: 'Factory' });
  await expect(rail.getByRole('link', { name: 'Issues', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { level: 1, name: 'Issues', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sign in to browse issues and start runs' })).toBeVisible();
  await expect(page.getByRole('banner')).toBeVisible();
  await expect(page.getByRole('contentinfo')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to workspace' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
  await fitsEachWidth(page, 'Issues');
  await page.setViewportSize({ width: 1080, height: 720 });
  await rail.getByRole('link', { name: 'Insights', exact: true }).click();
  await expect(page).toHaveURL(/\/insights$/);
  await expect(page).toHaveTitle('Insights · Software Factory');
  expect(await page.evaluate(() => performance.getEntriesByType('navigation').length)).toBe(1);
  await expect(page.locator('body')).not.toContainText('Welcome to Vite');
  await fitsEachWidth(page, 'Insights');
  await page.setViewportSize({ width: 390, height: 720 });
  const menu = page.getByRole('button', { name: 'Menu' });
  await menu.click();
  await expect(rail.getByRole('link', { name: 'Overview', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rail).toBeHidden();
  await expect(menu).toBeFocused();
  await page.setViewportSize({ width: 1080, height: 720 });
  await page.goto('/overview');
  await expect(page.getByRole('heading', { level: 1, name: 'Overview', exact: true })).toBeVisible();
  await fitsEachWidth(page, 'Overview');
  await page.setViewportSize({ width: 1080, height: 720 });
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('combobox', { name: 'Go to a page or repository' })).toBeFocused();
  await page.keyboard.type('ins');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/insights$/);
});

test('shows the loading message below the header, and still in view once the header scrolls away', async ({ page }) => {
  await page.goto('/information');
  await expect(page.getByRole('heading', { level: 1, name: 'Information', exact: true })).toBeVisible();
  // Screen readers announce text added to a live region they already know, not a region that arrives with its text.
  await page.locator('[aria-live]').evaluateAll((regions) => regions.forEach((region) => region.setAttribute('data-known', '')));
  const showNextPage = await holdNextPage(page);
  await page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Insights', exact: true }).click();
  const message = page.getByText('Loading view…');
  await expect(message).toBeVisible();
  await expect(page.locator('[aria-live=polite][data-known]:not([aria-busy])').filter({ has: message })).toBeAttached();
  const header = (await page.getByRole('banner').boundingBox())!;
  expect((await message.boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height);
  await page.evaluate(() => scrollTo(0, 600));
  expect(await page.evaluate(() => scrollY)).toBe(600);
  await expect(message).toBeInViewport({ ratio: 1 });
  showNextPage();
  await expect(page.getByRole('heading', { level: 1, name: 'Insights', exact: true })).toBeVisible();
});

test('keeps the loading message under the open phone menu', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto('/information');
  await page.getByRole('button', { name: 'Menu' }).click();
  const showNextPage = await holdNextPage(page);
  await page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Insights', exact: true }).click();
  const message = page.getByText('Loading view…');
  await expect(message).toBeVisible();
  // The message lets clicks through, so make it hittable to see what's on top.
  expect(await message.evaluate((element) => {
    element.style.pointerEvents = 'auto';
    const { left, top, height } = element.getBoundingClientRect();
    return !!document.elementFromPoint(left + 1, top + height / 2)?.closest('#rail');
  })).toBe(true);
  showNextPage();
  await expect(page.getByRole('heading', { level: 1, name: 'Insights', exact: true })).toBeVisible();
});

test('hover does not pair or start a flow, and direct setup reads its status once', async ({ page }) => {
  let setupReads = 0;
  let flowStarts = 0;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/setup/status') setupReads++;
    if (request.method() === 'POST' && (path === '/api/authorization/flows' || path === '/api/setup/pair')) flowStarts++;
  });
  await page.goto('/information');
  const settings = page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Settings', exact: true });
  await settings.hover();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(setupReads).toBe(0);
  expect(flowStarts).toBe(0);
  await page.goto('/setup');
  await page.getByLabel('Host pairing code').fill('fixture');
  await expect(page.getByRole('button', { name: 'Pair this browser' })).toBeEnabled();
  expect(setupReads).toBe(1);
  expect(flowStarts).toBe(0);
});

test('keeps shortcuts, pairing and alternate entry points usable without signing in', async ({ page }) => {
  await page.goto('/setup');
  await expect(page.getByLabel('Host pairing code')).toBeVisible();
  const shortcuts = page.getByRole('contentinfo').getByRole('button', { name: 'Keyboard shortcuts' });
  await shortcuts.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcuts).toBeFocused();
  await fitsEachWidth(page, 'Setup');
  await page.evaluate(() => sessionStorage.setItem('factory.last-workbench', '/connections/c1/issues'));
  for (const url of ['/missing', '/active-sessions', '/connections/c1/runs?run=x']) {
    await page.setViewportSize({ width: 1080, height: 720 });
    await page.goto(url);
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' }), url).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Issues', exact: true }), url)
      .toHaveAttribute('href', '/issues');
    await fitsEachWidth(page, url);
  }
  await page.setViewportSize({ width: 1080, height: 720 });
  await page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Issues', exact: true }).click();
  await expect(page).toHaveURL(/\/issues$/);
});

test('maps direct, legacy and invalid portal URLs without issuing invalid run reads', async ({ page }) => {
  const details: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/runs/')) details.push(pathname);
  });
  const cases: [string, string[]][] = [
    ['Overview', ['/', '/overview']], ['Runs', ['/runs']], ['Issues', ['/issues']],
    ['Pull requests', ['/pull-requests']], ['Insights', ['/insights']], ['Information', ['/information', '/information/']],
    ['Jobs', ['/jobs', '/settings/jobs']], ['Plugins', ['/plugins', '/settings/plugins']],
    ['Settings', ['/setup#crew', '/settings', '/settings/', '/settings/factory', '/settings/copilot', '/settings/repository']],
    ['Agents', ['/settings/agents']], ['Skills', ['/settings/skills']], ['MCP servers', ['/settings/mcp-servers']],
    ['Page not found', ['/nowhere', '/statistics', '/connections', '/runs/a/b', '/runs/run%2Fbad']],
  ];
  for (const [heading, paths] of cases) {
    for (const path of paths) {
      await page.goto(path);
      await expect(page, path).toHaveTitle(`${heading} · Software Factory`);
      await expect(page.getByRole('heading', { level: 1, name: heading, exact: true }), path).toBeVisible();
    }
  }
  expect(details).toEqual([]);
  await page.goto('/runs/run-1');
  await expect(page.getByRole('heading', { name: 'Sign in to open this run' })).toBeVisible();
  expect(details).toEqual(['/api/runs/run-1']);
});

async function reviewedQueue(page: Page, measured = 0) {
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

async function connectedSettings(page: Page) {
  const { connection } = await reviewedQueue(page, 12);
  await page.route('**/api/setup/status', (route) => route.fulfill({ json: {
    state: 'claimed', paired: true, pairingAvailable: false, signInAvailable: false,
  } }));
  await page.route('**/api/settings/instance', (route) => route.fulfill({ json: {
    version: 1, repositoryEnabled: true, teamRuns: 'all', visualEvidenceEnabled: false, deviceLabel: 'Factory',
  } }));
  return connection;
}

test('guards Settings reentry after a shallow tab change', async ({ page }) => {
  await connectedSettings(page);
  await page.goto('/settings');
  await page.getByRole('tab', { name: 'Managed Runtimes' }).click();
  await page.getByRole('tab', { name: 'Factory', exact: true }).click();
  const name = page.getByLabel('Device name');
  await name.fill('Edited device');
  await expect(page).toHaveURL(/\/settings#runtimes$/);
  const settings = page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Settings', exact: true });
  await settings.click();
  await expect(page.getByRole('dialog', { name: 'Discard unsaved changes?' })).toBeVisible();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect(page).toHaveURL(/\/settings#runtimes$/);
  await expect(name).toHaveValue('Edited device');
  await settings.click();
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole('tab', { name: 'Connections' })).toHaveAttribute('aria-selected', 'true');
  await expect(name).toHaveValue('Factory');
});

test('opens the page the desktop app asked for before the portal had started', async ({ page }) => {
  await connectedSettings(page);
  // The app's start-up script leaves its events here. The portal reads them when it starts.
  await page.addInitScript((events) => { window.__factoryDesktop = { events, drafts: null }; }, [
    desktopMessage('page', 'host', { platform: 'windows' }),
    desktopMessage('page', 'open', { href: '/settings' }),
  ]);
  await page.goto('/overview');
  await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/settings$/);
  await page.goBack();
  await expect(page.getByRole('heading', { level: 1, name: 'Overview', exact: true })).toBeVisible();
});

test('returning to Settings does not restore an acknowledged branch warning', async ({ page }) => {
  const connection = await connectedSettings(page);
  let drifted = true;
  let writes = 0;
  await page.route('**/api/connections', (route) => route.fulfill({ json: { items: [{ ...connection, artifactBranch: {
    connectionId: connection.id, branchName: 'software-factory-artifacts-owner', ownerAlias: 'owner',
    state: drifted ? 'drifted' : 'ready', reasonCode: drifted ? 'EXTERNAL_COMMITS_DETECTED' : null,
    rootCommitSha: 'a'.repeat(40), lastFactoryCommitSha: 'b'.repeat(40), observedHeadSha: 'c'.repeat(40),
    lastVerifiedAt: '2026-12-09T10:00:00.000Z',
  } }] } }));
  await page.route('**/api/connections/c1/artifacts/branch/acknowledge-drift', (route) => {
    writes++;
    drifted = false;
    return route.fulfill({ status: 204 });
  });
  await page.goto('/settings');
  const acknowledge = page.getByRole('button', { name: /Acknowledge drift for/ });
  await acknowledge.click();
  await expect(acknowledge).toHaveCount(0);
  const rail = page.getByRole('navigation', { name: 'Factory' });
  await rail.getByRole('link', { name: 'Information' }).click();
  await expect(page).toHaveURL(/\/information$/);
  await rail.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('button', { name: `Disconnect ${connection.name}` })).toBeVisible();
  await expect(acknowledge).toHaveCount(0);
  expect(writes).toBe(1);
});

test('portal read budgets survive navigation and a hidden tab', async ({ page }) => {
  await page.clock.install();
  await connectedSettings(page);
  const reports: string[] = [];
  const release = Promise.withResolvers<void>();
  let pulseCount = 0;
  await page.route('**/api/run-pulse', (route) =>
    ++pulseCount === 2 ? route.fulfill({ status: 503 }) : route.fallback());
  await page.route('**/api/runs?*', async (route) => {
    reports.push(new URL(route.request().url()).search);
    if (reports.length === 2) await release.promise;
    await route.fallback();
  });
  await page.goto('/settings');
  const credits = page.getByRole('link', { name: /12 AI credits this week/ });
  await expect(credits).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Connections' })).toBeVisible();
  expect([pulseCount, reports.length]).toEqual([1, 0]);

  // Headless Chromium doesn't reliably background a page when another tab is opened.
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const checked = page.waitForResponse('**/healthz');
  await page.clock.fastForward(30_001);
  await checked;
  expect([pulseCount, reports.length]).toEqual([2, 0]);
  await expect(credits).toBeVisible();
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'hidden');
    Reflect.deleteProperty(document, 'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
  });

  await page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Overview' }).click();
  const stage = page.getByRole('button', { name: /^Build 1/ });
  await expect(stage).toBeVisible();
  expect(reports).toEqual(['?range=7d']);
  await page.clock.fastForward(30_001);
  await expect.poll(() => reports.length).toBe(2);
  await page.clock.fastForward(30_001);
  await expect.poll(() => pulseCount).toBe(4);
  expect(reports).toEqual(['?range=7d', '?range=7d']);
  const settled = page.waitForResponse('**/api/runs?*');
  release.resolve();
  await settled;
  await stage.click();
  const run = page.getByRole('link', { name: /Check manifest/ });
  await run.click();
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
  await page.goBack();
  await expect(run).toBeFocused();
  expect(reports).toEqual(['?range=7d', '?range=7d', '?range=7d']);
  expect(pulseCount).toBe(4);
});

test('cancels and replays a dirty multi-entry traversal without losing the forward entry', async ({ page, context }) => {
  await reviewedQueue(page);
  await page.goto('/overview');
  const rail = page.getByRole('navigation', { name: 'Factory' });
  await rail.getByRole('link', { name: 'Information' }).click();
  await expect(page).toHaveURL(/\/information$/);
  await rail.getByRole('link', { name: 'Issues' }).click();
  await page.getByRole('button', { name: 'Edit work item #42' }).click();
  const input = page.getByRole('dialog').getByLabel('Title', { exact: true });
  await input.fill('private-draft');
  const size = await page.evaluate(() => history.length);
  await page.evaluate(() => history.go(-2));
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect(input).toHaveValue('private-draft');
  await expect(page).toHaveURL(/\/issues$/);
  expect(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(false);
  const other = await context.newPage();
  await other.bringToFront();
  await other.close();
  expect(await page.evaluate(() => JSON.stringify([history.state, sessionStorage, localStorage]))).not.toContain('private-draft');
  await page.evaluate(() => history.go(-2));
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page).toHaveURL(/\/overview$/);
  expect(await page.evaluate(() => history.length)).toBe(size);
  await page.goForward();
  await expect(page).toHaveURL(/\/information$/);
});

test('guards traversal between two Issues entries with the same URL', async ({ page }) => {
  await reviewedQueue(page);
  await page.goto('/issues');
  const search = page.getByRole('searchbox');
  await search.fill('manifest');
  await page.getByRole('button', { name: /Check manifest/ }).click();
  const link = page.getByRole('link', { name: 'Open run', exact: true });
  await link.click();
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
  await page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Issues' }).click();
  await page.getByRole('button', { name: 'Edit work item #42' }).click();
  const title = page.getByRole('dialog').getByLabel('Title', { exact: true });
  await title.fill('An unsaved title');
  const size = await page.evaluate(() => history.length);
  await page.evaluate(() => history.go(-2));
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect(title).toHaveValue('An unsaved title');
  await page.evaluate(() => history.go(-2));
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(search).toHaveValue('manifest');
  await expect(link).toBeFocused();
  expect(await page.evaluate(() => history.length)).toBe(size);
  await page.goForward();
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
});

test('discards approved run feedback even when the new queue records its scope', async ({ page }) => {
  const { detail } = await reviewedQueue(page);
  const review: RunDetailDto = {
    ...detail, run: { ...detail.run, state: 'awaiting_approval' },
    plan: { revision: 1, summary: 'Review manifest', pieces: [], decision: null, feedback: null, documents: null, outsideFiles: null },
    pendingItems: [{ id: 'plan', kind: 'decision', type: 'plan_approval', label: 'Plan approval', detail: 'Plan v1',
      pieceId: null, pieceOrdinal: null, since: detail.run.updatedAt, actionLabel: 'Review plan', externalUrl: null }],
    actions: { ...detail.actions, requestChanges: { available: true } },
  };
  await page.route('**/api/runs/run-42', (route) => route.fulfill({ json: review }));
  await page.goto('/runs/run-42');
  await expect(page.getByRole('button', { name: 'Account: Owner' })).toBeVisible();
  const request = page.getByRole('button', { name: 'Request changes…' });
  await request.click();
  const feedback = page.getByLabel('What should the planner change?');
  await feedback.fill('Review the edge case');
  await page.getByRole('navigation', { name: 'Factory' }).getByRole('link', { name: 'Issues' }).click();
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.getByRole('button', { name: /Check manifest/ })).toBeVisible();
  await page.goBack();
  await expect(request).toBeVisible();
  await request.click();
  await expect(feedback).toHaveValue('');
});

test('restores Overview filters chosen before connection discovery', async ({ page }) => {
  await reviewedQueue(page);
  const connections = Promise.withResolvers<void>();
  await page.route('**/api/connections', async (route) => { await connections.promise; await route.fallback(); });
  await page.goto('/overview');
  await expect(page.getByRole('button', { name: 'Account: Owner' })).toBeVisible();
  const range = page.getByLabel('Date range');
  await range.selectOption('30d');
  await page.getByRole('button', { name: /^Build 1/ }).click();
  const run = page.getByRole('link', { name: /Check manifest/ });
  await run.click();
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
  const reports: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/runs') reports.push(url.search);
  });
  connections.resolve();
  await page.goBack();
  await expect(range).toHaveValue('30d');
  await expect(run).toBeFocused();
  expect(reports).toEqual(['?range=30d']);
});

test('applies Needs you on the already-open Runs page', async ({ page }) => {
  await reviewedQueue(page);
  await page.route('**/api/run-pulse', (route) => route.fulfill({ json: {
    repositories: [], uncheckedIds: [], uncheckedCount: 0, runs: [], summary: {
      runsInFlight: 1, needsYouRuns: 1, needsYouHasDecision: true, credits: { measured: null, unmeasuredSessions: 0 },
    },
  } }));
  await page.goto('/runs');
  const search = page.getByRole('searchbox', { name: 'Search runs' });
  await search.fill('filter that hides decisions');
  await page.getByRole('button', { name: '1 needs you', exact: true }).click();
  await expect(page).toHaveURL(/\/runs\?needs=1$/);
  await expect(search).toHaveValue('');
  await expect(page.getByRole('button', { name: /^Needs you \d/ })).toHaveAttribute('aria-pressed', 'true');
});

test('opens New work item from the palette on the already-open Issues page', async ({ page }) => {
  await reviewedQueue(page);
  await page.route('**/api/connections/c1/issue-create-options', (route) => route.fulfill({ json: { labels: [] } }));
  await page.goto('/issues');
  await expect(page.getByRole('button', { name: 'New work item', exact: true })).toBeVisible();
  await page.keyboard.press('Control+k');
  const search = page.getByRole('combobox', { name: 'Go to a page or repository' });
  await search.fill('New work item');
  await search.press('Enter');
  await expect(page).toHaveURL(/\/issues\?new=1$/);
  await expect(page.getByLabel('Title', { exact: true })).toBeVisible();
});

test('switches runs without retaining a pending pull or reloading the new detail', async ({ page }) => {
  await reviewedQueue(page);
  const opened = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requested: string[] = [];
  await page.route('**/api/runs/run-42/pull', async (route) => {
    opened.resolve();
    await release.promise;
    await route.fallback();
  });
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^\/api\/runs\/(?:run-43|[^/]+\/merge)$/.test(url.pathname)) requested.push(url.pathname);
  });
  await page.goto('/runs/run-42');
  await opened.promise;
  await page.evaluate(() => {
    const link = document.createElement('a');
    link.href = '/runs/run-43';
    document.body.append(link);
    link.click();
    link.remove();
  });
  await expect(page.getByRole('heading', { name: 'Sign in to open this run' })).toBeVisible();
  release.resolve();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('First revision')).toHaveCount(0);
  expect(requested).toEqual(['/api/runs/run-43']);
});

test('native reload protects a live draft even when the first account read fails', async ({ page }) => {
  await reviewedQueue(page);
  await page.route('**/api/me', (route) => route.fulfill({ status: 503 }));
  await page.route('**/issue-create-options', (route) => route.fulfill({ json: { labels: [] } }));
  let revision = 'a'.repeat(40);
  await page.route('**/api/build', (route) => route.fulfill({ json: { revision, builtAt: null, runUrl: null } }));
  await page.goto('/issues?repo=r1&new=1');
  const title = page.getByLabel('Title', { exact: true });
  await title.click();
  await title.fill('Pending issue');
  const prompts: string[] = [];
  page.on('dialog', async (dialog) => { prompts.push(dialog.type()); await dialog.dismiss(); });
  await page.evaluate(() => location.reload());
  await expect.poll(() => prompts).toEqual(['beforeunload']);
  await expect(title).toHaveValue('Pending issue');
  revision = 'b'.repeat(40);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.getByRole('button', { name: 'Reload when ready' }).click();
  await Promise.all([
    page.waitForEvent('load'),
    page.getByRole('button', { name: 'Reload and lose drafts' }).click(),
  ]);
  expect(prompts).toEqual(['beforeunload']);
  await expect(title).toHaveValue('');
});

test('contrast themes distinguish focus and the active tab', async ({ page }) => {
  await reviewedQueue(page);
  await page.emulateMedia({ forcedColors: 'active' });
  await page.goto('/runs/run-42#files');
  const files = page.getByRole('tab', { name: /^Files/ });
  await expect(files).toHaveAttribute('aria-selected', 'true');
  await expect(files).toHaveCSS('border-bottom-style', 'solid');
  await files.press('ArrowLeft');
  const plan = page.getByRole('tab', { name: /^Plan/ });
  await expect(plan).toBeFocused();
  await expect(plan).toHaveCSS('outline-style', 'solid');
  await page.setViewportSize({ width: 320, height: 600 });
  await plan.press('ArrowRight');
  await expect(files).toBeFocused();
  await expect(files).toBeInViewport();
  await expect(files).toHaveCSS('outline-style', 'solid');
  expect(await page.evaluate(scrollsSideways)).toBe(false);
});

test('opening work elsewhere preserves my queue', async ({ page }) => {
  const { connections, overview, detail } = await reviewedQueue(page);
  const shop = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/shop', repositoryUrl: 'https://github.com/contoso/shop' };
  connections.push(shop);
  overview.repositories.push({ id: 'r2', connectionId: 'c2', name: shop.name, provider: 'github' });
  const other = overview.runs[0]!;
  for (let i = 1; i <= 16; i++) {
    overview.runs.push({
      ...other, runId: `shop-${i}`, connectionId: 'c2', repoId: 'r2', repoName: shop.name,
      workItemKey: String(i), title: i === 1 ? 'Handle invoices' : `Catalog change ${i}`,
      issueUrl: `${shop.repositoryUrl}/issues/${i}`, pull: null,
    });
  }
  other.state = detail.run.state = 'needs_recovery';
  other.stage = 'held';
  other.pendingItems = detail.pendingItems = [{
    id: 'run-recovery', type: 'recheck', kind: 'action', label: 'Recovery', actionLabel: 'Recheck',
    pieceId: null, pieceOrdinal: null, since: other.updatedAt, detail: 'Change unconfirmed', externalUrl: null,
  }];
  const waiting = Array.from({ length: 13 }, (_, i) => {
    const number = 36 + i;
    return number === 42 ? other : {
      ...other, runId: `run-${number}`, workItemKey: String(number), title: `Review change ${number}`,
      issueUrl: `${connections[0]!.repositoryUrl}/issues/${number}`, pull: null,
    };
  });
  overview.runs.splice(0, 1, ...waiting);
  Object.assign(overview.summary, { runsInFlight: overview.runs.length, needsYouRuns: waiting.length, oldestWaitAt: other.updatedAt });
  await page.goto('/runs?repo=r2');
  const query = page.getByRole('searchbox', { name: 'Search runs' });
  await expect(page.getByRole('link', { name: /Handle invoices/ })).toBeVisible();
  await query.fill('catalog');
  const elsewhere = page.getByRole('button', { name: 'Elsewhere', exact: true });
  await elsewhere.press('Enter');
  const link = page.getByRole('link', { name: /contoso\/catalog-api.*#42.*Check manifest/ });
  await expect(link).toHaveAttribute('href', '/runs/run-42#pending-run-recovery');
  await expect(page).toHaveURL(/\/runs\?repo=r2$/);
  await expect(page.getByRole('button', { name: 'All active 16' })).toBeVisible();
  await link.focus();
  const list = page.getByRole('list', { name: 'Waiting runs in other repositories' });
  await list.evaluate((element) => { element.scrollTop = 137; });
  await expect(list).toHaveJSProperty('scrollTop', 137);
  await page.evaluate(() => scrollTo(0, 48));
  expect(await page.evaluate(() => scrollY)).toBe(48);
  await expect(link).toBeInViewport({ ratio: 1 });
  // A page that takes over 150 ms to load shows a message, which must not move this one.
  const showNextPage = await holdNextPage(page);
  await page.keyboard.press('Enter');
  await expect(page.getByText('Loading view…')).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => scrollY)).toBe(48);
  showNextPage();
  await expect(page).toHaveURL(/\/runs\/run-42#pending-run-recovery$/);
  await expect(page.getByRole('heading', { level: 1, name: /Check manifest/ })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/runs\?repo=r2$/);
  await expect(page.getByRole('button', { name: 'contoso/shop', exact: true })).toBeVisible();
  await expect(page.getByRole('searchbox').first()).toHaveValue('catalog');
  await expect(page.getByRole('link', { name: /Handle invoices/ })).toHaveCount(0);
  await expect(elsewhere).toHaveAttribute('aria-expanded', 'true');
  await expect(link).toBeFocused();
  await expect(list).toHaveJSProperty('scrollTop', 137);
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(48);
  expect(await page.evaluate(() => JSON.stringify([history.state, localStorage, sessionStorage]))).not.toMatch(/catalog|elsewhere|run-42|scrollTop|:137\b/i);
  await fitsEachWidth(page, 'Other repositories');
  await page.setViewportSize({ width: 540, height: 360 });
  expect(await page.evaluate(scrollsSideways)).toBe(false);
});

test('returns from a reviewed file to the same scoped queue', async ({ page }) => {
  const fixture = await reviewedQueue(page);
  await page.goto('/runs?repo=r1');
  const trigger = page.getByRole('link', { name: /#42 Check manifest/ });
  const query = page.getByRole('searchbox', { name: 'Search runs' });
  const checked = page.getByRole('checkbox', { name: 'Select run #42' });
  await query.fill('manifest');
  await page.getByLabel('Sort', { exact: true }).selectOption('updated');
  await checked.check();
  await fitsEachWidth(page, 'Runs');
  await page.setViewportSize({ width: 1080, height: 720 });
  await trigger.press('Enter');
  await page.getByRole('button', { name: fixture.path }).press('Enter');
  const files = page.getByRole('region', { name: 'Changed files' });
  await expect(files).toContainText('First revision');
  await fitsEachWidth(page, 'Reviewed file');
  fixture.advance();
  await page.getByRole('button', { name: 'Check GitHub status' }).press('Enter');
  await expect(files).toContainText('Second revision');
  await expect(files).not.toContainText('First revision');
  await page.goBack();
  await expect(page).toHaveURL(/\/runs\?repo=r1$/);
  await expect(trigger).toBeFocused();
  await expect(query).toHaveValue('manifest');
  await expect(page.getByLabel('Sort', { exact: true })).toHaveValue('updated');
  await expect(checked).toBeChecked();
  expect(await page.evaluate(scrollsSideways)).toBe(false);
  expect(await page.evaluate(() => JSON.stringify([history.state, localStorage, sessionStorage]))).not.toMatch(/manifest|revision/i);
});

test('returns to the chosen Overview range and stage', async ({ page }) => {
  await reviewedQueue(page);
  await page.goto('/overview?repo=r1');
  const range = page.getByLabel('Date range');
  await range.selectOption('30d');
  const stage = page.getByRole('button', { name: /^Build 1/ });
  await stage.click();
  const trigger = page.getByRole('link', { name: /Check manifest/ });
  await trigger.press('Enter');
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
  const urls: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/runs') urls.push(url.pathname + url.search);
  });
  await page.goBack();
  await expect(range).toHaveValue('30d');
  await expect(stage).toHaveAttribute('aria-pressed', 'true');
  await expect(trigger).toBeFocused();
  expect(urls).toEqual(['/api/runs?range=30d&repoId=r1']);
});

test('reopens the selected Insights contributions when returning from a run', async ({ page }) => {
  await reviewedQueue(page);
  await page.goto('/insights?repo=r1');
  await page.getByRole('button', { name: 'Drill into model gpt-5' }).click();
  const trigger = page.getByRole('link', { name: /Check manifest/ });
  const showNextPage = await holdNextPage(page);
  await trigger.press('Enter');
  const loading = page.getByText('Loading view…');
  await expect(loading).toBeInViewport({ ratio: 1 });
  // The filter bar sticks to the same place. The message lets clicks through, so make it hittable to see what's on top.
  expect(await loading.evaluate((message) => {
    message.style.pointerEvents = 'auto';
    const { left, top, width, height } = message.getBoundingClientRect();
    return document.elementFromPoint(left + width / 2, top + height / 2) === message;
  })).toBe(true);
  showNextPage();
  await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('button', { name: 'Remove model filter gpt-5' })).toBeVisible();
  await expect(trigger).toBeFocused();
  await fitsEachWidth(page, 'Insights evidence');
});

test('keeps the focused report control visible above the evidence grid at high zoom', async ({ page }) => {
  await reviewedQueue(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/insights?repo=r1');
  await page.getByRole('button', { name: 'Inspect runs (1)' }).click();
  const dock = page.getByRole('complementary', { name: /Matching runs/ });
  await expect(dock.getByRole('table', { name: 'Run contributions' })).toBeVisible();
  for (const [width, height] of [[1080, 720], [540, 360]] as const) {
    await page.setViewportSize({ width, height });
    const target = page.getByRole('button', { name: 'Drill into model gpt-5' });
    await target.evaluate((button) => {
      button.scrollIntoView({ block: 'end' });
      button.focus();
    });
    await expect(target).toBeFocused();
    await expect.poll(() => target.evaluate((button) => {
      const bounds = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(bounds.left + 12, bounds.top + 10));
    })).toBe(true);
    await dock.getByRole('button', { name: 'Fold evidence' }).focus();
  }
});

for (const queue of ['issues', 'pull-requests']) {
  test(`closed ${queue} restores without a default request or stealing focus`, async ({ page }) => {
    await reviewedQueue(page);
    await page.goto(`/${queue}?repo=r1`);
    const closed = page.getByRole('button', { name: 'Closed', exact: true });
    await closed.click();
    await page.getByRole('button', { name: /Check manifest/ }).click();
    await page.getByRole('link', { name: 'Open run', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
    const requestedStates: (string | null)[] = [];
    const release = Promise.withResolvers<void>();
    await page.route(`**/api/connections/c1/${queue}?*`, async (route) => {
      requestedStates.push(new URL(route.request().url()).searchParams.get('state'));
      await release.promise;
      await route.fallback();
    });
    await page.goBack();
    // The portal focuses the page it shows, so wait for the queue before moving focus elsewhere.
    await expect(closed).toBeVisible();
    const palette = page.getByRole('button', { name: 'Go to a page or repository' });
    await palette.focus();
    release.resolve();
    await expect(page.getByRole('link', { name: 'Open run', exact: true })).toBeVisible();
    await expect(palette).toBeFocused();
    expect(requestedStates).toEqual(['closed']);
  });

  test(`restores the filtered ${queue} disclosure and its run link on Back`, async ({ page }) => {
    await reviewedQueue(page);
    await page.goto(`/${queue}?repo=r1`);
    const query = page.getByRole('searchbox');
    await query.fill('manifest');
    const title = page.getByRole('button', { name: /Check manifest/ });
    await title.press('Enter');
    const trigger = page.getByRole('link', { name: 'Open run', exact: true });
    await trigger.press('Enter');
    await expect(page.getByRole('tab', { name: 'Overview' })).toBeVisible();
    await page.goBack();
    await expect(trigger).toBeFocused();
    await expect(title).toHaveAttribute('aria-expanded', 'true');
    if (queue === 'issues') await expect(page.getByRole('region', { name: 'Issue details' })).toContainText('Schema checks');
    await expect(query).toHaveValue('manifest');
    await fitsEachWidth(page, queue);
  });
}

test('generates and edits a skill before explicitly saving it', async ({ page }) => {
  const proposal = '---\nname: review-helper\ndescription: Review changes\n---\nReview the diff.';
  const edited = `${proposal}\nCheck the tests.`;
  const writes: { path: string; body: unknown }[] = [];
  const row = {
    id: 'review-helper-id', name: 'review-helper', origin: 'owner', archived: false, latestVersion: 1,
    description: 'Review changes', sourceRelease: null, hiddenCharacters: 0, updatedAt: '2026-11-28T09:30:00.000Z',
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path === '/api/build') return route.fulfill({ json: { revision: null, builtAt: null, runUrl: null } });
    if (path === '/api/me') return route.fulfill({ json: { user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] } });
    if (path === '/api/auth/csrf') return route.fulfill({ json: { csrfToken: 'fixture' } });
    if (path === '/api/settings/skills' && request.method() === 'GET') {
      return route.fulfill({ json: { items: writes.some((write) => write.path === path) ? [row] : [], nextCursor: null } });
    }
    if (path === '/api/settings/skills/generate' && request.method() === 'POST') {
      writes.push({ path, body: request.postDataJSON() });
      return route.fulfill({ json: { skillMd: proposal } });
    }
    if (path === '/api/settings/skills' && request.method() === 'POST') {
      writes.push({ path, body: request.postDataJSON() });
      return route.fulfill({ status: 201, json: {
        detail: { skill: row, versions: [] }, version: 1, created: true,
      } });
    }
    return route.fulfill({ status: 401 });
  });
  await page.goto('/settings/skills');
  await page.getByRole('button', { name: 'New skill' }).click();
  await page.getByLabel('Describe the skill you want Copilot to create').fill('Help review changes.');
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await expect(page.getByLabel('SKILL.md')).toHaveValue(proposal);
  expect(writes).toEqual([{ path: '/api/settings/skills/generate', body: { description: 'Help review changes.' } }]);
  await page.getByLabel('SKILL.md').fill(edited);
  await page.getByRole('link', { name: 'Information' }).click();
  const discard = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
  await discard.getByRole('button', { name: 'Keep editing' }).click();
  await expect(discard).toBeHidden();
  await expect(page.getByLabel('SKILL.md')).toHaveValue(edited);
  expect(writes).toHaveLength(1);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Saved review-helper v1.');
  expect(writes).toEqual([
    { path: '/api/settings/skills/generate', body: { description: 'Help review changes.' } },
    { path: '/api/settings/skills', body: { files: [{ path: 'SKILL.md', text: edited }] } },
  ]);
});

test('publishes the composer through real factory routes and a mocked private GitHub', async ({ page, context }) => {
      const listener = createServer();
      await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
      const port = (listener.address() as { port: number }).port;
      await new Promise<void>((done, reject) => listener.close((error) => error ? reject(error) : done()));
      const origin = `http://127.0.0.1:${port}`;
      const root = mkdtempSync(join(tmpdir(), 'factory-attachment-e2e-'));
      const db = openDatabase(join(root, 'factory.sqlite'));
      migrate(db);
      const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const blob = createHash('sha1').update(`blob ${image.length}\0`).update(image).digest('hex');
      const files = new Map<string, string>();
      const commits = ['a'.repeat(40), 'b'.repeat(40)];
      const baseCommit = 'c'.repeat(40);
      let headSha = baseCommit;
      const manifestBytes = Buffer.from(`${JSON.stringify({
        schemaVersion: 1,
        kind: 'software-factory-artifacts',
        ownerAlias: 'me',
        provider: 'github',
        repositoryId: '91',
        namespaces: {
          attachments: { path: 'attachments', immutability: 'append-only' },
          jobs: { path: 'jobs', immutability: 'versioned-reviewed' },
          workers: { path: 'workers', immutability: 'versioned-hash-pinned' },
        },
        createdAt: '2026-12-09T00:00:00.000Z',
      }, null, 2)}\n`, 'utf8');
      const manifestBlobSha = createHash('sha1').update(`blob ${manifestBytes.length}\0`).update(manifestBytes).digest('hex');
      let pendingPath: string | undefined;
      let pendingCommit: string | undefined;
      let published: unknown;
      const github: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        expect(url.origin).toBe('https://api.github.com');
        expect(new Headers(init?.headers).has('authorization')).toBe(true);
        if (url.pathname === '/user' && method === 'GET') {
          return Response.json({ id: 42, login: 'me' });
        }
        if (url.pathname === '/repos/me/disposable' && method === 'GET') {
          return Response.json({ id: 91, node_id: 'R_kgDO91', private: true, name: 'disposable', default_branch: 'main', owner: { id: 42, login: 'me' }, permissions: { push: true } });
        }
        if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
          return Response.json({ object: { sha: headSha } });
        }
        if (url.pathname === '/repos/me/disposable/git/blobs' && method === 'POST') {
          expect(JSON.parse(String(init?.body)).content).toBe(image.toString('base64'));
          return Response.json({ sha: blob }, { status: 201 });
        }
        if (url.pathname === '/repos/me/disposable/git/trees' && method === 'POST') {
          const body = JSON.parse(String(init?.body)) as { tree: { path: string }[] };
          pendingPath = body.tree[0]!.path;
          return Response.json({ sha: 'e'.repeat(40) }, { status: 201 });
        }
        if (url.pathname === '/repos/me/disposable/git/commits' && method === 'POST') {
          pendingCommit = commits[files.size]!;
          return Response.json({ sha: pendingCommit }, { status: 201 });
        }
        if (url.pathname === '/graphql' && method === 'POST') {
          const body = JSON.parse(String(init?.body)) as {
            variables: {
              input?: {
                expectedHeadOid: string;
                fileChanges: { additions: Array<{ path: string; contents: string }> };
              };
              beforeOid?: string;
              afterOid?: string;
            };
          };
          if (body.variables.input) {
            expect(body.variables.input.expectedHeadOid).toBe(headSha);
            const addition = body.variables.input.fileChanges.additions[0]!;
            expect(addition.contents).toBe(image.toString('base64'));
            const nextCommit = commits[files.size]!;
            headSha = nextCommit;
            files.set(addition.path, nextCommit);
            return Response.json({ data: { createCommitOnBranch: { commit: { oid: nextCommit } } } });
          }
          expect(body.variables.beforeOid).toBe(headSha);
          headSha = body.variables.afterOid!;
          if (pendingPath && pendingCommit) files.set(pendingPath, pendingCommit);
          return Response.json({ data: { updateRefs: { clientMutationId: null } } });
        }
        if (url.pathname.endsWith('/git/refs/heads/software-factory-artifacts-me') && method === 'PATCH') {
          const body = JSON.parse(String(init?.body)) as { sha: string; force: boolean };
          expect(body.force).toBe(false);
          headSha = body.sha;
          if (pendingPath && pendingCommit) files.set(pendingPath, pendingCommit);
          return Response.json({ object: { sha: headSha } });
        }
        const prefix = '/repos/me/disposable/contents/';
        if (url.pathname.startsWith(prefix) && method === 'GET') {
          const path = decodeURIComponent(url.pathname.slice(prefix.length));
          if (path === 'manifest.json') return Response.json({ type: 'file', sha: manifestBlobSha });
          if (files.get(path) === url.searchParams.get('ref')) return Response.json({ type: 'file', sha: blob });
          return new Response('', { status: 404 });
        }
        if (url.pathname.startsWith('/repos/me/disposable/git/commits/') && method === 'GET') {
          const cSha = url.pathname.slice('/repos/me/disposable/git/commits/'.length);
          return Response.json({ sha: cSha, tree: { sha: 'd'.repeat(40) }, parents: [] });
        }
        if (url.pathname === `/repos/me/disposable/git/trees/${'d'.repeat(40)}` && method === 'GET') {
          return Response.json({
            sha: 'd'.repeat(40),
            truncated: false,
            tree: [{ path: 'manifest.json', type: 'blob', sha: manifestBlobSha }],
          });
        }
        if (url.pathname === `/repos/me/disposable/git/blobs/${manifestBlobSha}`) {
          return Response.json({ sha: manifestBlobSha, size: manifestBytes.length, encoding: 'base64', content: manifestBytes.toString('base64') });
        }
        if (url.pathname === `/repos/me/disposable/git/blobs/${blob}`) {
          return Response.json({ sha: blob, size: image.length, encoding: 'base64', content: image.toString('base64') });
        }
        if (url.pathname === '/repos/me/disposable/issues' && method === 'POST') {
          published = JSON.parse(String(init?.body));
          return Response.json({ number: 42, title: 'Document screenshot', created_at: '2026-12-03T22:00:00Z' }, { status: 201 });
        }
        if (url.pathname === '/user/installations') {
          return Response.json({ installations: [{ id: 13, account: { id: 42 }, permissions: { issues: 'read', pull_requests: 'read' } }] });
        }
        if (url.pathname === '/user/installations/13/repositories') return Response.json({ repositories: [{ id: 91 }] });
        return new Response('', { status: 404 });
      };
      const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'fixture-app' }]);
      const auth = createConfiguredPortal(db, { origin, registry }, openCredentialVault(join(root, 'credentials.sqlite'), randomBytes(32)),
        randomBytes(32), github);
      const server = await buildApp({ db, staticRoot: resolve('dist/web'), build: { revision: null, builtAt: null, runUrl: null },
        portal: auth.portal });
      try {
        const { identity } = auth;
        const pre = identity.csrf(undefined).sessionId!;
        const person = { subject: '42', label: 'me', avatarUrl: null,
          tokens: { accessToken: 'fixture-access', refreshToken: null, expiresAt: null } };
        const signIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
        const signed = identity.persistAuthorization(pre, signIn.pending, signIn.registration, person).sessionId!;
        const principal = identity.resolveRequester(signed)!;
        const connect = identity.selectAuthorization('github', { intent: 'connect', repositoryUrl: 'https://github.com/me/disposable' }, signed, principal);
        identity.persistAuthorization(signed, connect.pending, connect.registration, {
          ...person, repo: { id: '91', scope: '42', name: 'disposable', host: 'github.com', url: 'https://github.com/me/disposable' },
        });
        const connection = identity.connections(principal).items[0]!;
        await server.listen({ host: '127.0.0.1', port });
        await context.addCookies([{ name: 'factory_session', value: signed, url: origin, httpOnly: true, sameSite: 'Lax' }]);
        const accessCheck = page.waitForResponse((response) => response.url() === `${origin}/api/access-checks`);
        await page.goto(`${origin}/issues`);
        await accessCheck;
        await page.getByRole('button', { name: 'New work item' }).click();
        await page.getByLabel('Title').fill('Document screenshot');
        const description = page.getByLabel('Description (Markdown)');
        await description.fill('Before after');
        const urls: string[] = [];
        const receipts: { id: string; url: string; previewUrl: string }[] = [];
        for (let index = 0; index < 2; index++) {
          await description.evaluate((element: HTMLTextAreaElement) => {
            const position = element.value.indexOf('after');
            element.setSelectionRange(position, position);
          });
          const response = page.waitForResponse((result) =>
            result.url() === `${origin}/api/connections/${connection.id}/attachments` && result.request().method() === 'POST');
          const chooser = page.waitForEvent('filechooser');
          await page.getByRole('button', { name: 'Attach screenshot' }).click();
          await (await chooser).setFiles({ name: 'screen.png', mimeType: 'image/png', buffer: image });
          const upload = await response;
          expect(upload.status()).toBe(201);
          const receipt = await upload.json() as { id: string; url: string; previewUrl: string };
          receipts.push(receipt);
          urls.push(receipt.url);
          await expect.poll(async () => (await description.inputValue()).includes(receipt.url)).toBe(true);
        }
        const current = await description.inputValue();
        await description.fill(current.replace(`![screenshot](${urls[0]})`, ''));
        const previewResponse = page.waitForResponse((response) => response.url().includes('/preview'));
        await page.getByRole('button', { name: 'Preview', exact: true }).click();
        const preview = page.getByRole('img', { name: 'screenshot' });
        await expect(preview).toHaveAttribute('src', receipts[1]!.previewUrl);
        await expect.poll(() => preview.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
        const response = await previewResponse;
        expect(response.status()).toBe(200);
        expect(response.headers()).toMatchObject({ 'content-type': 'image/png', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        expect((await server.inject({ url: receipts[1]!.previewUrl })).statusCode).toBe(401);
        const submit = page.waitForRequest((request) =>
          request.url() === `${origin}/api/connections/${connection.id}/issues` && request.method() === 'POST');
        const created = page.waitForResponse((response) =>
          response.url() === `${origin}/api/connections/${connection.id}/issues` && response.request().method() === 'POST');
        await page.getByRole('button', { name: 'Create work item', exact: true }).click();
        expect((await submit).postDataJSON()).toMatchObject({ attachmentReceiptIds: [receipts[1]!.id] });
        expect((await created).status()).toBe(201);
        await expect.poll(() => published).toEqual({ title: 'Document screenshot', body: `Before ![screenshot](${urls[1]})after` });
        const paths = [...files.keys()];
        expect(paths).toHaveLength(2);
        for (const path of paths) {
          expect(path).toMatch(/^attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/);
        }
        expect(headSha).toBe(commits[1]);
        expect(urls).toEqual(paths.map((path, index) => `https://github.com/me/disposable/raw/${commits[index]}/${path}`));
        expect(JSON.stringify(published)).not.toContain('fixture-access');
      } finally {
        await server.close();
        await auth.close();
        db.close();
        rmSync(root, { recursive: true, force: true });
      }
});

test('hydrates a Factory-created work item and mirrored active run across devices, then takes over locally', async ({ page, context }) => {
      const listener = createServer();
      await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
      const port = (listener.address() as { port: number }).port;
      await new Promise<void>((done, reject) => listener.close((error) => error ? reject(error) : done()));
      const origin = `http://127.0.0.1:${port}`;
      const root = mkdtempSync(join(tmpdir(), 'factory-metadata-sync-e2e-'));
      const db = openDatabase(join(root, 'factory.sqlite'));
      migrate(db);

      const gitBlobSha = (buf: Buffer) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
      const initialCommitSha = '1'.repeat(40);
      const takeoverCommitSha = '2'.repeat(40);
      const rootTreeSha = '3'.repeat(40);
      const runId = 'run-cross-42';

      const manifestBytes = Buffer.from(`${JSON.stringify(buildArtifactManifest({
        ownerAlias: 'me',
        provider: 'github',
        repositoryId: '91',
        createdAt: '2026-12-10T00:00:00.000Z',
      }), null, 2)}\n`, 'utf8');
      const manifestBlobSha = gitBlobSha(manifestBytes);

      const workItemBytes = Buffer.from(`${JSON.stringify({
        schemaVersion: 1,
        kind: 'software-factory-work-item',
        provider: 'github',
        repositoryId: '91',
        workItemKey: '42',
        issueUrl: 'https://github.com/me/disposable/issues/42',
        title: 'Cross-device hydrated work item',
        createdInFactory: true,
        origin: 'composer',
        createdAt: '2026-12-10T09:00:00.000Z',
        updatedAt: '2026-12-10T09:05:00.000Z',
        createdBy: {
          ownerAlias: 'me',
          deviceId: 'remote-work-laptop',
          deviceName: 'Work-Laptop',
        },
        draft: {
          enhancedWithCopilot: true,
          visualEvidenceIncluded: false,
        },
        attachments: [],
        runs: [{
          runId,
          relation: 'parent',
          state: 'working',
          startedAt: '2026-12-10T09:05:00.000Z',
        }],
      }, null, 2)}\n`, 'utf8');
      const workItemBlobSha = gitBlobSha(workItemBytes);

      const initialRunBytes = Buffer.from(`${JSON.stringify({
        schemaVersion: 1,
        kind: 'software-factory-run',
        runId,
        provider: 'github',
        repository: {
          repositoryId: '91',
          owner: 'me',
          name: 'disposable',
          defaultBranch: 'main',
        },
        ownership: {
          deviceId: 'remote-work-laptop',
          deviceName: 'Work-Laptop',
          epoch: 1,
          claimedAt: '2026-12-10T09:05:00.000Z',
          lastHeartbeatAt: '2026-12-10T09:10:00.000Z',
        },
        snapshotVersion: 3,
        updatedAt: '2026-12-10T09:10:00.000Z',
        createdAt: '2026-12-10T09:05:00.000Z',
        requester: {
          login: 'me',
          githubId: '42',
        },
        workItem: {
          key: '42',
          parentIssueNumber: 42,
          title: 'Cross-device hydrated work item',
          issueUrl: 'https://github.com/me/disposable/issues/42',
        },
        config: {
          workMode: 'github_managed',
          customInstructions: 'Verify cross-device takeover flow.',
          planner: { model: 'claude-sonnet-5', reasoningEffort: null },
          implementer: { model: 'gpt-5', reasoningEffort: null },
          reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
          merger: { model: 'gpt-5', reasoningEffort: null },
          conflictLimits: { maxAttempts: 3, timeoutMs: 1_800_000 },
        },
        status: {
          state: 'working',
          resumeState: null,
          attentionCode: null,
          attentionNote: null,
          pendingFeedback: null,
          planCorrectionUsed: false,
          pull: {
            number: 118,
            url: 'https://github.com/me/disposable/pull/118',
            headSha: 'a'.repeat(40),
            draft: true,
          },
        },
        revisions: [],
        pieces: [{
          pieceId: 'p1',
          ordinal: 1,
          title: 'Hydrate branch snapshots',
          scope: 'Implement metadata sync.',
          acceptanceChecks: ['Tests pass'],
          dependsOn: [],
          state: 'implementing',
          blocker: null,
          issueNumber: null,
          issueId: null,
          issueUrl: null,
          prNumber: 118,
          prUrl: 'https://github.com/me/disposable/pull/118',
          headSha: 'a'.repeat(40),
          headRef: 'copilot/hydrate-branch-snapshots',
          roundsUsed: 0,
          openFindings: 0,
          checks: 'pending',
          checksPassed: 0,
          checksTotal: 1,
          checksWaitStartedAt: null,
          assignedAt: '2026-12-10T09:05:00.000Z',
          attempts: 1,
          retryGuidance: null,
          closedPrs: [],
          updatedAt: '2026-12-10T09:10:00.000Z',
        }],
        sessions: [],
        reviewRounds: [],
        costCheckpoints: [],
        conflictStage: null,
        conflictAttempts: [],
        effects: [],
        activity: [{
          pieceId: null,
          kind: 'state',
          label: 'Run started on Work-Laptop',
          occurredAt: '2026-12-10T09:05:00.000Z',
        }],
      }, null, 2)}\n`, 'utf8');
      const blobs = new Map<string, Buffer>([
        [manifestBlobSha, manifestBytes],
        [workItemBlobSha, workItemBytes],
        [gitBlobSha(initialRunBytes), initialRunBytes],
      ]);
      const treeFiles = new Map<string, string>([
        ['manifest.json', manifestBlobSha],
        ['work-items/42.json', workItemBlobSha],
        [`runs/${runId}.json`, gitBlobSha(initialRunBytes)],
      ]);

      let headSha = initialCommitSha;
      let committedTakeoverSnapshot: Record<string, unknown> | null = null;

      const github: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        if (url.pathname === '/user' && method === 'GET') {
          return Response.json({ id: 42, login: 'me' });
        }
        if (url.pathname === '/repos/me/disposable' && method === 'GET') {
          return Response.json({
            id: 91,
            node_id: 'R_kgDO91',
            private: true,
            name: 'disposable',
            default_branch: 'main',
            owner: { id: 42, login: 'me' },
            permissions: { push: true },
          });
        }
        if (url.pathname === '/user/installations') {
          return Response.json({ installations: [{ id: 13, account: { id: 42 }, permissions: { issues: 'read', pull_requests: 'read' } }] });
        }
        if (url.pathname === '/user/installations/13/repositories') {
          return Response.json({ repositories: [{ id: 91 }] });
        }
        if (url.pathname.endsWith('/git/ref/heads/software-factory-artifacts-me') && method === 'GET') {
          return Response.json({ object: { sha: headSha } }, { headers: { etag: `"etag-${headSha.slice(0, 8)}"` } });
        }
        if (url.pathname.startsWith('/repos/me/disposable/git/commits/') && method === 'GET') {
          const sha = url.pathname.slice('/repos/me/disposable/git/commits/'.length);
          return Response.json({
            sha,
            tree: { sha: rootTreeSha },
            parents: sha === initialCommitSha ? [] : [{ sha: initialCommitSha }],
          });
        }
        if (url.pathname.startsWith('/repos/me/disposable/git/trees/') && method === 'GET') {
          if (url.searchParams.get('recursive') === '1') {
            return Response.json({
              sha: rootTreeSha,
              truncated: false,
              tree: [...treeFiles.entries()].map(([path, sha]) => ({
                path,
                type: 'blob',
                sha,
                size: blobs.get(sha)?.length ?? 0,
              })),
            });
          }
          return Response.json({
            sha: rootTreeSha,
            truncated: false,
            tree: [
              { path: 'manifest.json', type: 'blob', sha: manifestBlobSha },
              { path: 'work-items', type: 'tree', sha: '4'.repeat(40) },
              { path: 'runs', type: 'tree', sha: '5'.repeat(40) },
            ],
          });
        }
        if (url.pathname.startsWith('/repos/me/disposable/git/blobs/') && method === 'GET') {
          const sha = url.pathname.slice('/repos/me/disposable/git/blobs/'.length);
          const content = blobs.get(sha);
          if (!content) return new Response('', { status: 404 });
          return Response.json({
            sha,
            size: content.length,
            encoding: 'base64',
            content: content.toString('base64'),
          });
        }
        if (url.pathname.startsWith('/repos/me/disposable/contents/') && method === 'GET') {
          const path = decodeURIComponent(url.pathname.slice('/repos/me/disposable/contents/'.length));
          const sha = treeFiles.get(path);
          if (!sha) return new Response('', { status: 404 });
          return Response.json({ type: 'file', sha });
        }
        if (url.pathname === '/repos/me/disposable/commits' && method === 'GET') {
          return Response.json([{
            sha: headSha,
            author: { id: 42, login: 'me' },
            commit: { verification: { verified: true, reason: 'valid' } },
          }]);
        }
        if (url.pathname === '/graphql' && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            query?: string;
            variables?: {
              input?: {
                expectedHeadOid?: string;
                fileChanges?: { additions?: Array<{ path: string; contents: string }> };
              };
            };
          };
          if (body.query?.includes('createCommitOnBranch')) {
            const inputData = body.variables?.input;
            expect(inputData?.expectedHeadOid).toBe(headSha);
            for (const addition of inputData?.fileChanges?.additions ?? []) {
              const raw = Buffer.from(addition.contents, 'base64');
              const blobSha = gitBlobSha(raw);
              blobs.set(blobSha, raw);
              treeFiles.set(addition.path, blobSha);
              if (addition.path === `runs/${runId}.json`) {
                committedTakeoverSnapshot = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
              }
            }
            headSha = takeoverCommitSha;
            return Response.json({
              data: { createCommitOnBranch: { commit: { oid: takeoverCommitSha } } },
            });
          }
          return Response.json({ data: {} });
        }
        return new Response('', { status: 404 });
      };

      const registry = createRegistry([{
        hostname: 'github.com',
        label: 'GitHub',
        deviceClientId: 'fixture-app',
        copilotEnabled: true,
      }]);
      const auth = createConfiguredPortal(
        db,
        { origin, registry },
        openCredentialVault(join(root, 'credentials.sqlite'), randomBytes(32)),
        randomBytes(32),
        github,
        async () => ({ models: [], quota: [], credits: null }),
        { settings: () => ({ mode: 'all' }) },
      );
      const server = await buildApp({
        db,
        staticRoot: resolve('dist/web'),
        build: { revision: null, builtAt: null, runUrl: null },
        portal: auth.portal,
      });

      try {
        const { identity } = auth;
        const pre = identity.csrf(undefined).sessionId!;
        const person = {
          subject: '42',
          label: 'me',
          avatarUrl: null,
          tokens: { accessToken: 'fixture-access', refreshToken: null, expiresAt: null },
        };
        const signIn = identity.selectAuthorization('github', { intent: 'sign_in', hostId: 'github.com' }, pre, null);
        const signed = identity.persistAuthorization(pre, signIn.pending, signIn.registration, person).sessionId!;
        const principal = identity.resolveRequester(signed)!;
        const connect = identity.selectAuthorization(
          'github',
          { intent: 'connect', repositoryUrl: 'https://github.com/me/disposable' },
          signed,
          principal,
        );
        identity.persistAuthorization(signed, connect.pending, connect.registration, {
          ...person,
          repo: { id: '91', scope: '42', name: 'disposable', host: 'github.com', url: 'https://github.com/me/disposable' },
        });
        const copilotAuth = identity.selectAuthorization('github', { intent: 'link_copilot', hostId: 'github.com' }, signed, principal);
        identity.persistAuthorization(signed, copilotAuth.pending, copilotAuth.registration, person);

        const connection = identity.connections(principal).items[0]!;
        const now = Date.now();
        db.prepare(`INSERT OR REPLACE INTO repository_sources
          (connection_id, source, generation, revision, fetched_at, failed)
          VALUES (?, 'work_items', ?, 'rev-1', ?, 0)`).run(connection.id, 1, now);
        db.prepare(`INSERT OR REPLACE INTO repository_rows
          (connection_id, source, view_state, ordinal, payload)
          VALUES (?, 'work_items', 'open', 0, ?)`).run(
          connection.id,
          JSON.stringify({
            key: '42',
            title: 'Cross-device hydrated work item',
            url: 'https://github.com/me/disposable/issues/42',
            state: 'open',
            author: { id: '42', displayName: 'me' },
            createdAt: '2026-12-10T09:00:00.000Z',
            assignees: [],
            revision: 'rev-1',
            linkedPr: null,
            launch: { available: false, reasonCode: 'NOT_APPLICABLE' },
          }),
        );

        auth.initializeArtifactBranch(principal, connection.id);
        await auth.metadataSync.hydrateConnection(principal, connection.id, initialCommitSha);

        await server.listen({ host: '127.0.0.1', port });
        await context.addCookies([{ name: 'factory_session', value: signed, url: origin, httpOnly: true, sameSite: 'Lax' }]);

        await page.goto(`${origin}/issues`);
        await expect(page.getByText('Cross-device hydrated work item')).toBeVisible();
        await expect(page.locator('.factory-badge', { hasText: 'Created in Factory' })).toBeVisible();
        await page.getByRole('link', { name: 'Run in flight' }).click();
        await expect(page).toHaveURL(new RegExp(`/runs/${runId}$`));
        await expect(page.getByText('Active on Work-Laptop', { exact: true })).toBeVisible();
        await expect(page.getByText('Active on Work-Laptop — read-only on this device', { exact: true })).toBeVisible();

        const previewResponse = page.waitForResponse((response) =>
          response.url() === `${origin}/api/runs/${runId}/takeover-preview` && response.request().method() === 'GET');
        await page.getByRole('button', { name: 'Take over on this device' }).click();
        expect((await previewResponse).status()).toBe(200);

        await expect(page.getByRole('heading', { name: 'Take over run on this device' })).toBeVisible();
        await expect(page.getByText('Work-Laptop (epoch 1)')).toBeVisible();
        await expect(page.getByText('Verify cross-device takeover flow.')).toBeVisible();

        const takeoverResponse = page.waitForResponse((response) =>
          response.url() === `${origin}/api/runs/${runId}/takeover` && response.request().method() === 'POST');
        await page.getByRole('button', { name: 'Take over run' }).click();
        expect((await takeoverResponse).status()).toBe(200);

        await expect(page.getByRole('heading', { name: 'Take over run on this device' })).toBeHidden();
        await expect(page.getByRole('button', { name: 'Take over on this device' })).toBeHidden();
        await expect(page.getByText('Active on Work-Laptop — read-only on this device', { exact: true })).toBeHidden();

        const runRow = db.prepare('SELECT sync_mode, ownership_epoch FROM runs WHERE id = ?').get(runId) as {
          sync_mode: string;
          ownership_epoch: number;
        };
        expect(runRow).toEqual({ sync_mode: 'owned', ownership_epoch: 2 });
        expect(committedTakeoverSnapshot?.['ownership']).toMatchObject({ epoch: 2 });
      } finally {
        await server.close();
        await auth.close();
        db.close();
        rmSync(root, { recursive: true, force: true });
      }
});
