import { tick } from 'svelte';
import { expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { accessProblem, PortalReadError, problemCode, problemFields, readCopilotCatalog } from './http/client.js';

import {
revision, builtAt, runUrl, signedOut, rail, railLink, current, catalog, connected, where, picker, useShellFixture
} from './app-shell.test-helper.js';

const shellView = useShellFixture();
const { show, mountShell, unmountShell, footer, main, reads, scopeLabel, choose } = shellView;

// Three hours after the build, its time reads relative, with the exact UTC time in the title.
const later = Date.parse(builtAt) + 3 * 3_600_000;

function expectBuildTime(selector: string) {
  const time = footer()?.querySelector(selector);
  expect([time?.textContent, time?.getAttribute('datetime'), time?.getAttribute('title')])
    .toEqual(['3 h ago', builtAt, '2026-11-26 22:00:00 UTC']);
}

it("lists the rail's entries in order", async () => {
  show('/settings');
  await expect.element(rail()).toBeVisible();
  expect(rail().getByRole('link').elements().map((link) => link.textContent?.trim()))
    .toEqual(['Overview', 'Runs', 'Issues', 'Pull requests', 'Insights', 'Information', 'Jobs', 'Agents', 'Plugins', 'Skills', 'MCP servers', 'Runners', 'Settings']);
  expect(rail().element().textContent?.replace(/\s+/g, ' ').trim())
    .toBe('Overview Runs Issues Pull requests Insights Factory Information Jobs Agents Plugins Skills MCP servers Runners Settings');
});

it.each([
  ['/', 'Overview', 'Overview'],
  ['/overview', 'Overview', 'Overview'],
  ['/runs', 'Runs', 'Runs'],
  ['/issues', 'Issues', 'Issues'],
  ['/pull-requests', 'Pull requests', 'Pull requests'],
  ['/insights', 'Insights', 'Insights'],
  ['/connections/r.1/pull-requests?state=active', 'Pull requests', 'Pull requests'],
  ['/connections/r.1/runs', 'Runs', 'Active runs'],
  ['/active-sessions', 'Runs', 'Active Sessions'],
  ['/information', 'Information', 'Information'],
  ['/jobs', 'Jobs', 'Jobs'],
  ['/settings/plugins', 'Plugins', 'Plugins'],
  ['/statistics', 'Insights', 'Insights'],
  ['/setup', 'Settings', 'Settings'],
  ['/settings/copilot', 'Settings', 'Settings'],
  ['/settings/agents', 'Agents', 'Agents'],
  ['/settings/skills', 'Skills', 'Skills'],
  ['/settings/mcp-servers', 'MCP servers', 'MCP servers'],
  ['/settings/runners', 'Runners', 'Runners'],
  ['/nowhere', null, 'Page not found'],
] as const)('marks the rail entry for %s, and titles the page and the document', async (path, entry, title) => {
  show(path);
  await expect.element(rail()).toBeVisible();
  expect(current()).toEqual(entry ? [entry] : []);
  await expect.element(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
  expect(page.getByRole('heading', { level: 1 }).elements().map((heading) => heading.textContent)).toEqual([title]);
  await expect.poll(() => document.title).toBe(`${title} · Software Factory`);
});

it('restores scroll on return and keeps it out of history and web storage', async () => {
  const previous = history.scrollRestoration;
  history.scrollRestoration = 'manual';
  const filler = document.createElement('div');
  filler.style.height = '2500px';
  document.body.append(filler);
  try {
    show('/information', undefined, (url) => url === '/api/me'
      ? Response.json({ user: { id: 'u', displayName: 'Owner' }, accounts: [] }) : signedOut(url));
    await expect.element(page.getByRole('heading', { name: 'Information', exact: true })).toBeVisible();
    window.scrollTo(0, 739);
    (railLink('Overview').element() as HTMLAnchorElement).click();
    await expect.poll(() => scrollY).toBe(0);
    history.back();
    await expect.poll(() => scrollY).toBe(739);
    expect(JSON.stringify([history.state, localStorage, sessionStorage])).not.toContain('739');
  } finally { history.scrollRestoration = previous; filler.remove(); window.scrollTo(0, 0); }
});

it('moves between pages without reloading', async () => {
  const wire = show('/active-sessions');
  await expect.element(page.getByRole('heading', { name: 'Active Sessions', exact: true })).toBeVisible();
  expect(document.activeElement).not.toBe(main());
  await railLink('Insights').click();
  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  expect(location.pathname).toBe('/insights');
  expect(current()).toEqual(['Insights']);
  expect(document.title).toBe('Insights · Software Factory');
  expect(document.activeElement).toBe(main());
  history.back();
  await expect.element(page.getByRole('heading', { name: 'Active Sessions', exact: true })).toBeVisible();
  expect(location.pathname).toBe('/active-sessions');
  expect(current()).toEqual(['Runs']);
  expect(reads(wire, '/api/build')).toBe(1);
});

it('opens Information as a read-only page with active navigation', async () => {
  show('/settings');
  await expect.element(railLink('Information')).toBeVisible();
  await railLink('Information').click();
  await expect.element(page.getByRole('heading', { name: 'Information', exact: true, level: 1 })).toBeVisible();
  expect(location.pathname).toBe('/information');
  expect(current()).toEqual(['Information']);
  expect(document.title).toBe('Information · Software Factory');
  await expect.element(page.getByRole('heading', { name: 'Three runtimes share one contract.' })).toBeVisible();
  for (const name of ['GitHub-managed', 'Factory-managed', 'BYOC (Bring-Your-Own-Compute)']) {
    await expect.element(page.getByRole('rowheader', { name, exact: true })).toBeVisible();
  }
  await expect.element(page.getByRole('group', { name: 'Comparison fields' })).toBeVisible();
  expect(main()?.querySelectorAll('button[data-record]')).toHaveLength(15);
  expect(main()?.querySelectorAll('input:not([type=search]), select, textarea, a')).toHaveLength(0);
  await page.getByRole('searchbox', { name: 'Search information' }).fill('BYOC plan');
  expect(location.search).toBe('');
  await page.getByRole('list', { name: 'Matching records' }).getByRole('button', { name: /^BYOC plan / }).click();
  await expect.element(page.getByRole('heading', { name: /BYOC plans inside/ })).toBeVisible();
  expect(location.search).toBe('?record=byoc-plan');
  expect(current()).toEqual(['Information']);
});

it("follows the workbench's own view links", async () => {
  const repo = { id: 'r.1', name: 'Factory', provider: 'github', state: 'connected' };
  const wire = show('/connections/r.1/issues?state=open', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (/^\/api\/connections\/r\.1\/runs\?/.test(url)) return Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 });
    return Response.json({ items: [], fetchedAt: builtAt, freshness: 'current', nextCursor: null });
  });
  await expect.element(railLink('Issues')).toHaveAttribute('aria-current', 'page');
  const pulls = page.getByRole('link', { name: 'Active PRs' });
  await expect.element(pulls).toBeVisible();
  const connectionReads = reads(wire, '/api/connections');
  await pulls.click();
  await expect.element(railLink('Pull requests')).toHaveAttribute('aria-current', 'page');
  expect(current()).toEqual(['Pull requests']);
  expect(`${location.pathname}${location.search}`).toBe('/connections/r.1/pull-requests?state=active');
  expect(document.title).toBe('Pull requests · Software Factory');
  // The workbench stays mounted, so it doesn't read its connections again.
  expect(reads(wire, '/api/connections')).toBe(connectionReads);
});

it('shows the missing page on unknown routes', async () => {
  show('/nowhere');
  const workspace = page.getByRole('main');
  await expect.element(workspace.getByRole('heading', { level: 1 })).toHaveTextContent('Page not found');
  await expect.element(workspace.getByText('This address has no page', { exact: true })).toBeVisible();
  await expect.element(workspace.getByText("There's no page at this address", { exact: true })).toBeVisible();
  expect(workspace.getByRole('link').elements().map((link) => [link.textContent?.trim(), link.getAttribute('href')]))
    .toEqual([['Overview', '/overview'], ['Runs', '/runs'], ['Issues', '/issues']]);
});

it('collapses the rail behind Menu below 768 CSS px', async () => {
  await page.viewport(700, 720);
  show('/settings');
  const menu = page.getByRole('button', { name: 'Menu', includeHidden: true });
  const overview = page.getByRole('link', { name: 'Overview', includeHidden: true });
  await expect.element(menu).toHaveAttribute('aria-expanded', 'false');
  await expect.element(overview).not.toBeVisible();
  await menu.click();
  await expect.element(overview).toBeVisible();
  await expect.element(overview).toHaveFocus();
  await expect.element(menu).toHaveAttribute('aria-expanded', 'true');
  await userEvent.tab();
  await expect.element(page.getByRole('link', { name: 'Runs', includeHidden: true })).toHaveFocus();
  await expect.element(overview).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(overview).not.toBeVisible();
  await expect.element(menu).toHaveFocus();
  await expect.element(menu).toHaveAttribute('aria-expanded', 'false');
  await page.viewport(768, 720);
  await expect.element(menu).not.toBeVisible();
  await expect.element(overview).toBeVisible();
});

it('closes the narrow-window rail on navigation, from its backdrop, and when focus leaves it', async () => {
  await page.viewport(700, 720);
  show('/settings');
  const menu = page.getByRole('button', { name: 'Menu', includeHidden: true });
  const insights = page.getByRole('link', { name: 'Insights', includeHidden: true });
  await menu.click();
  await insights.click();
  await expect.element(insights).not.toBeVisible();
  expect(location.pathname).toBe('/insights');
  expect(document.activeElement).toBe(main());
  await menu.click();
  await expect.element(insights).toBeVisible();
  await page.elementLocator(shellView.target.querySelector('.backdrop') as Element).click();
  await expect.element(insights).not.toBeVisible();
  await expect.element(menu).toHaveFocus();
  await menu.click();
  await expect.element(insights).toBeVisible();
  main()?.focus();
  await expect.element(insights).not.toBeVisible();
  expect(document.activeElement).toBe(main());
});

it('leaves modified, targeted, download, same-page, server and other-origin links to the browser', async () => {
  show('/settings');
  await expect.element(rail()).toBeVisible();
  const prevented: boolean[] = [];
  const guard = (event: MouseEvent) => {
    prevented.push(event.defaultPrevented);
    event.preventDefault();
  };
  const clicks: [Record<string, string>, MouseEventInit][] = [
    [{ href: '/statistics' }, { ctrlKey: true }],
    [{ href: '/statistics' }, { metaKey: true }],
    [{ href: '/statistics' }, { shiftKey: true }],
    [{ href: '/statistics' }, { altKey: true }],
    [{ href: '/statistics' }, { button: 1 }],
    [{ href: '/statistics', target: '_blank' }, {}],
    [{ href: '/statistics', download: '' }, {}],
    [{ href: '/api/build' }, {}],
    [{ href: '/auth/github/callback' }, {}],
    [{ href: '/assets/index.js' }, {}],
    [{ href: 'https://elsewhere.invalid/statistics' }, {}],
    [{ href: 'http://[' }, {}],
  ];
  const failures: unknown[] = [];
  const failed = (event: ErrorEvent) => {
    failures.push(event.error);
    event.preventDefault();
  };
  addEventListener('error', failed);
  addEventListener('click', guard);
  try {
    for (const [attributes, init] of clicks) {
      const link = document.createElement('a');
      for (const [name, value] of Object.entries(attributes)) link.setAttribute(name, value);
      shellView.target.append(link);
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
      link.remove();
    }
    page.getByRole('link', { name: 'Skip to workspace' }).element().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  } finally {
    removeEventListener('click', guard);
    removeEventListener('error', failed);
  }
  expect(failures).toEqual([]);
  expect(prevented).toEqual([...clicks.map(() => false), false, false]);
  expect(location.pathname).toBe('/settings');
});

it('links the exact full revision and producing run for a stamped artifact', async () => {
  vi.setSystemTime(later);
  show('/', Response.json({ revision, builtAt, runUrl }));
  await vi.waitFor(() => {
    expect(footer()?.querySelector(`a[href="https://github.com/arolariu/software-factory/commit/${revision}"]`)?.textContent).toBe('ccccccc');
    expectBuildTime(`a[href="${runUrl}"] time`);
  });
});

it('renders local provenance as plain text instead of inventing links', async () => {
  vi.setSystemTime(later);
  show('/', Response.json({ revision, builtAt, runUrl: null }));
  await vi.waitFor(() => {
    expectBuildTime('time');
    expect(footer()?.textContent).toContain('ccccccc');
    expect(footer()?.querySelector('a')).toBeNull();
  });
});

it('shows signed-out state and unavailable provenance when the artifact is unstamped', async () => {
  show('/');
  await vi.waitFor(() => expect(main()?.textContent).toContain('Sign in to open your control room'));
  expect(footer()?.textContent).toContain('Build provenance unavailable');
  expect(footer()?.querySelector('a')).toBeNull();
});

it('does not render a time link if the producing run has no timestamp', async () => {
  show('/', Response.json({ revision, builtAt: null, runUrl }));
  await vi.waitFor(() => {
    expect(footer()?.querySelector('a')?.textContent).toBe('ccccccc');
    expect(footer()?.querySelector('time')).toBeNull();
    expect(footer()?.textContent).toContain('Build provenance unavailable');
  });
});

it('links known build time even if the revision is unavailable', async () => {
  show('/', Response.json({ revision: null, builtAt, runUrl }));
  await vi.waitFor(() => {
    expect(footer()?.querySelector(`a[href="${runUrl}"] time`)?.getAttribute('datetime')).toBe(builtAt);
    expect(footer()?.querySelectorAll('a')).toHaveLength(1);
  });
});

it('keeps the shell available when build metadata returns an HTTP error', async () => {
  show('/', new Response(null, { status: 503 }));
  await tick();
  await expect.element(rail()).toBeVisible();
  expect(footer()?.textContent).toContain('Build provenance unavailable');
});

it('cancels its request on removal without surfacing a metadata transport failure', async () => {
  let signal: AbortSignal | undefined;
  history.replaceState(null, '', '/overview');
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url === '/api/build') signal = init.signal ?? undefined;
    return Promise.reject(new Error('offline'));
  });
  mountShell();
  await tick();
  expect(footer()?.textContent).toContain('Build provenance unavailable');
  await unmountShell();
  expect(signal?.aborted).toBe(true);
});

it('keeps a long repository name inside 320 CSS px', async () => {
  await page.viewport(320, 640);
  const name = 'catalog'.repeat(9).slice(0, 60);
  show('/statistics?repo=rl', undefined, connected([{ ...catalog, id: 'l', repoId: 'rl', name, repositoryUrl: `https://github.com/contoso/${name}` }]));
  await expect.poll(scopeLabel).toBe(`contoso/${name}`);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
  await page.elementLocator(shellView.target.querySelector('header [aria-haspopup="dialog"]')!).click();
  await expect.element(picker()).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
  const box = picker().element().getBoundingClientRect();
  expect(box.left).toBeGreaterThanOrEqual(0);
  expect(box.right).toBeLessThanOrEqual(320);
});

it('loads RunDetailPage for /runs/:id, opens shortcuts from command palette, and dismisses a Settings toast', async () => {
  show('/runs/run-42', undefined, (url) => {
    if (url === '/api/runs/run-42') return new Response(null, { status: 404 });
    return new Response(null, { status: 401 });
  });
  await expect.poll(() => document.title).toBe('Run · Software Factory');
  await expect.element(page.getByText('Run unavailable', { exact: true })).toBeVisible();

  await userEvent.keyboard('{Control>}k{/Control}');
  const dialog = page.getByRole('dialog', { name: 'Command palette' });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole('option', { name: 'Keyboard shortcuts' }).click();
  await expect.element(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await unmountShell();

  show('/settings', undefined, (url, init?: RequestInit) => {
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', signInAvailable: false, paired: true });
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/settings/instance' && init?.method === 'PUT') {
      return Response.json({ version: 2, repositoryEnabled: true, githubClientId: 'app', teamRuns: 'all', copilotEnabled: false, deviceLabel: 'Workstation' });
    }
    if (url === '/api/settings/instance') {
      return Response.json({ version: 1, repositoryEnabled: true, githubClientId: 'app', teamRuns: 'off', copilotEnabled: false, deviceLabel: 'Workstation' });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections') return Response.json({ items: [] });
    if (url === '/api/copilot/accounts') return Response.json({ items: [], defaultAccountId: null });
    return Response.json({ items: [], nextCursor: null });
  });
  await page.getByRole('tab', { name: /Managed Runtimes/ }).click();
  const form = await vi.waitFor(() => {
    const el = shellView.target.querySelector('form.team-runs');
    expect(el).not.toBeNull();
    return el!;
  });
  await page.elementLocator(form.querySelector('button[type="submit"]')!).click();
  await expect.element(page.getByText('Settings saved.')).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss notification: Settings saved.' }).click();
  await expect.element(page.getByText('Settings saved.')).not.toBeInTheDocument();
});

it('handles workbench scope switches without ?state=, non-Escape on credits tooltip, blurred narrow rail back, and signed-out summary timer', async () => {
  // Workbench scope switch without ?state= query param
  show('/connections/a/pull-requests', undefined, connected());
  await expect.element(page.getByRole('navigation', { name: 'Repositories' })).toBeVisible();
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/connections/b%3A1/pull-requests');
  await unmountShell();

  // Narrow-window rail closes on Back without moving focus to Menu when focus was blurred outside #rail
  await page.viewport(700, 720);
  show('/statistics?repo=ra', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/statistics?repo=rb');
  const menu = page.getByRole('button', { name: 'Menu', includeHidden: true });
  const overview = page.getByRole('link', { name: 'Overview', includeHidden: true });
  await menu.click();
  await expect.element(overview).toHaveFocus();
  (document.activeElement as HTMLElement).blur();
  history.back();
  await expect.poll(where).toBe('/statistics?repo=ra');
  await expect.element(overview).not.toBeVisible();
  expect(document.activeElement).not.toBe(menu.element());
  await unmountShell();
  await page.viewport(1080, 720);

  // Credits tooltip ignores non-Escape keydowns, and missing unchecked array defaults to 0
  show('/settings/skills', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url.startsWith('/api/runs')) {
      return Response.json({
        days: 7, repositories: [], runs: [],
        summary: {
          runsInFlight: 0, activeSessions: 0, needsYouRuns: 1, needsYouHasDecision: false, oldestWaitAt: null,
          prsOpened: 0, prsMerged: 0, prsClosedUnmerged: 0,
          credits: { measured: 10, unmeasuredSessions: 0, premiumRequests: 1 },
          medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
          dailyCredits: [], dailyRunsInFlight: [], models: [],
          friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
        },
      });
    }
    return new Response(null, { status: 401 });
  });
  const creditsLink = page.getByRole('link', { name: '10 AI credits this week', exact: true });
  await expect.element(creditsLink).toBeVisible();
  (creditsLink.element() as HTMLElement).focus();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await userEvent.keyboard('a');
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await unmountShell();

  // Signed-out summary polling timer skips fetch when connections is null
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const wire = show('/overview');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reads(wire, '/api/runs?range=7d')).toBe(0);
});

it('handles malformed or failing session, summary, skills, MCP, access-check, and post-unmount responses', async () => {
  // Malformed /api/connections payload and rejecting /api/copilot/accounts
  show('/overview', undefined, (url) => {
    if (url === '/api/connections') return Response.json({});
    if (url === '/api/copilot/accounts') return Promise.reject(new Error('network'));
    return new Response(null, { status: 401 });
  });
  await expect.element(page.getByText('Credits unavailable', { exact: true })).toBeVisible();
  await unmountShell();

  // Rejecting summary and catalog reads, non-array background & manual access checks, and manual check 503/401
  const uncheckedCatalog = { ...catalog, access: 'unchecked' };
  let accessCall = 0;
  show('/statistics', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [uncheckedCatalog] });
    if (url === '/api/runs?range=7d' || url === '/api/settings/skills' || url === '/api/settings/mcp-servers') {
      return Promise.reject(new Error('offline'));
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/access-checks') {
      accessCall += 1;
      if (accessCall === 1 || accessCall === 2) return Response.json({});
      if (accessCall === 3) return new Response(null, { status: 503 });
      return new Response(null, { status: 401 });
    }
    return new Response(null, { status: 401 });
  });
  await vi.waitFor(() => expect(accessCall).toBe(1));
  await page.elementLocator(shellView.target.querySelector('header [aria-haspopup="dialog"]')!).click();
  const check = picker().getByRole('button', { name: 'Check access to contoso/catalog-api', exact: true });
  await check.click();
  await vi.waitFor(() => expect(accessCall).toBe(2));
  await check.click();
  await vi.waitFor(() => expect(accessCall).toBe(3));
  await check.click();
  await vi.waitFor(() => expect(accessCall).toBe(4));
  await unmountShell();

  // Unmount while /api/me resolves and catalog rejects after abort
  const delayedMe = Promise.withResolvers<Response>();
  const delayedCatalog = Promise.withResolvers<Response>();
  let catalogStarted = false;
  show('/settings/skills', undefined, (url) => {
    if (url === '/api/me') return delayedMe.promise;
    if (url === '/api/copilot/accounts') {
      return Response.json({
        items: [{ id: 'work', host: 'github.com', accountLabel: 'work', state: 'connected', entitlement: 'verified' }],
        defaultAccountId: 'work',
      });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/copilot/accounts/work/catalog') {
      catalogStarted = true;
      return delayedCatalog.promise;
    }
    return new Response(null, { status: 401 });
  });
  await vi.waitFor(() => expect(catalogStarted).toBe(true));
  await unmountShell();
  delayedMe.resolve(Response.json({ user: { id: 'u1', displayName: 'Late', avatarUrl: null }, accounts: [] }));
  delayedCatalog.reject(new DOMException('aborted', 'AbortError'));
  await tick();

  // Now unmount mid-signOut so the logout catch observes signal.aborted === true
  const logoutPending = Promise.withResolvers<Response>();
  let logoutStarted = false;
  show('/settings/skills', undefined, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Test User', avatarUrl: null }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/auth/logout') {
      logoutStarted = true;
      return logoutPending.promise;
    }
    return new Response(null, { status: 401 });
  });
  await page.getByRole('button', { name: 'Account: Test User', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await vi.waitFor(() => expect(logoutStarted).toBe(true));
  await unmountShell();
  logoutPending.reject(new DOMException('aborted', 'AbortError'));
  await tick();
});

it('classifies portal errors and deduplicates/aborts concurrent copilot catalog reads', async () => {
  expect(accessProblem(new Error('other'))).toBeUndefined();
  expect(accessProblem(new PortalReadError('AUTH_REQUIRED', 401))).toBe('AUTH_REQUIRED');
  expect(accessProblem(new PortalReadError('ACCESS_UNVERIFIED', 403))).toBe('ACCESS_UNVERIFIED');
  expect(accessProblem(new PortalReadError('CSRF_INVALID', 403))).toBeUndefined();
  expect(accessProblem(new PortalReadError('ACCESS_DENIED', 403))).toBe('ACCESS_DENIED');
  expect(accessProblem(new PortalReadError('OTHER', 500))).toBeUndefined();
  expect(problemCode(new PortalReadError('BAD', 400))).toBe('BAD');
  expect(problemCode(new Error('plain'))).toBeUndefined();
  expect(problemFields(new PortalReadError('BAD', 400, [{ field: 'name', code: 'REQUIRED' }]))).toEqual([{ field: 'name', code: 'REQUIRED' }]);
  expect(problemFields(new Error('plain'))).toEqual([]);

  let csrfCalls = 0;
  let catalogSignal: AbortSignal | undefined;
  const pendingCatalog = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') {
      csrfCalls += 1;
      return Response.json({ csrfToken: 'tok' });
    }
    catalogSignal = init?.signal ?? undefined;
    return pendingCatalog.promise;
  }));

  // Concurrent callers share one request; same signal is ignored; aborting one keeps the request alive.
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = readCopilotCatalog('acct-1', c1.signal);
  const p2 = readCopilotCatalog('acct-1', c2.signal);
  const p3 = readCopilotCatalog('acct-1', c1.signal);
  expect(p1).toBe(p2);
  expect(p1).toBe(p3);
  await vi.waitFor(() => expect(catalogSignal).toBeDefined());
  expect(csrfCalls).toBe(1);

  c1.abort();
  expect(catalogSignal?.aborted).toBe(false);
  pendingCatalog.resolve(Response.json({ models: [], quota: [], credits: null }));
  await expect(p2).resolves.toEqual({ models: [], quota: [], credits: null });

  // An already-aborted signal aborts the underlying controller immediately.
  let abortedSignal: AbortSignal | undefined;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    abortedSignal = init?.signal ?? undefined;
    throw new DOMException('aborted', 'AbortError');
  }));
  const preAborted = new AbortController();
  preAborted.abort();
  await expect(readCopilotCatalog('acct-2', preAborted.signal)).rejects.toThrow();
  expect(abortedSignal?.aborted).toBe(true);
});
