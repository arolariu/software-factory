import { pulseFixture } from './shell-pulse.test-helper.js';
import { tick } from 'svelte';
import { expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { AccessCheckRequestDto } from '../../shared/slices/repositories/schemas.js';

import { builtAt, rail, railLink, catalog, portal, connected, where, picker, useShellFixture } from './app-shell.test-helper.js';

const shellView = useShellFixture();
const { show, unmountShell, footer, main, reads, scopeLabel, choose } = shellView;

const unknownRepository = "That link's repository isn't one of your connections, so all repositories are shown.";

async function startOverlappingAccessChecks() {
  const background = Promise.withResolvers<Response>(), batch = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const unchecked = { ...catalog, access: 'unchecked' };
  show('/issues', undefined, (url, init) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') {
      if (init?.body === '{}') return background.promise;
      started.resolve();
      return batch.promise;
    }
    return connected([unchecked])(url);
  });
  await page.getByRole('button', { name: 'Check remaining repositories' }).click();
  await started.promise;
  return { background, batch, unchecked };
}

it('narrows to ?repo= and remembers it', async () => {
  show('/statistics?repo=rb', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  await expect.poll(() => sessionStorage.getItem('factory.scope')).toBe('rb');
  await expect.element(railLink('Runs')).toHaveAttribute('href', '/runs?repo=rb');
  await expect.element(railLink('Issues')).toHaveAttribute('href', '/issues?repo=rb');
  expect(where()).toBe('/statistics?repo=rb');
});

it.each(['issues', 'pull-requests'])('keeps focus with the owner on a slow %s return and withdraws revoked links', async (queue) => {
  const check = Promise.withResolvers<Response>();
  const returning = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let delayed = false;
  let items = [catalog, portal];
  const repositories = items.map(({ id: connectionId, repoId: id, name, provider }) => ({ id, connectionId, name, provider }));
  const runs = Array.from({ length: 13 }, (_, i) => ({
    runId: `waiting-${i + 1}`, repoId: portal.repoId, connectionId: portal.id, repoName: portal.name, state: 'awaiting_approval',
    workItemKey: String(i + 1), title: 'Check returns', pendingItems: [{ kind: 'decision', id: 'plan', label: 'Review plan', since: builtAt }],
  }));
  const path = `/${queue}?repo=ra`;
  show(path, undefined, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') return check.promise;
    if (url === '/api/connections' && delayed) { started.resolve(); return returning.promise; }
    if (url === '/api/run-pulse') return Response.json(pulseFixture({
      repositories, runs, summary: { credits: { measured: 0, unmeasuredSessions: 0 } },
    }));
    if (url === '/api/runs/waiting-7') return new Response(null, { status: 404 });
    return connected(items)(url);
  });
  const peek = page.getByRole('button', { name: 'Elsewhere' });
  await peek.click();
  const list = page.getByRole('list', { name: 'Waiting runs in other repositories' });
  const link = page.getByRole('link', { name: /web-portal.*#7.*Check returns/ });
  list.element().scrollTop = 137;
  await link.click();
  await expect.poll(where).toBe('/runs/waiting-7');
  delayed = true;
  history.back();
  await started.promise;
  await expect.poll(where).toBe(path);
  const next = page.getByRole('button', { name: 'Go to a page or repository' });
  (next.element() as HTMLButtonElement).focus();
  delayed = false;
  returning.resolve(Response.json({ items }));
  await expect.element(link).toBeVisible();
  expect(list.element().scrollTop).toBe(137);
  await expect.element(next).toHaveFocus();
  items = [catalog, { ...portal, access: 'unchecked' }];
  check.resolve(Response.json({ items }));
  await page.getByRole('button', { name: 'contoso/catalog-api', exact: true }).click();
  await expect.element(picker().getByText('Unchecked', { exact: true })).toBeVisible();
  await expect.element(picker().getByText('0 need you / 0 in flight')).toBeVisible();
  await expect.element(link).not.toBeInTheDocument();
  await expect.element(peek).not.toBeInTheDocument();
  expect(where()).toBe(path);
});

it('falls back to All for an unknown ?repo=, with a notice', async () => {
  sessionStorage.setItem('factory.scope', 'ra');
  show('/statistics?repo=nope', undefined, connected());
  const notice = page.getByText(unknownRepository, { exact: true });
  await expect.element(notice).toBeVisible();
  expect(notice.element().matches('main > p.notice[role="status"]')).toBe(true);
  expect(where()).toBe('/statistics');
  expect(sessionStorage.getItem('factory.scope')).toBeNull();
  expect(scopeLabel()).toBe('All repositories');
  await railLink('Runs').click();
  await expect.element(page.getByRole('heading', { name: 'Runs', exact: true })).toBeVisible();
  await expect.element(notice).not.toBeInTheDocument();
  const shared = document.createElement('a');
  shared.href = '/statistics?repo=nope';
  shared.textContent = 'A shared link';
  main()?.append(shared);
  await page.elementLocator(shared).click();
  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  await expect.element(notice).toBeVisible();
  expect(where()).toBe('/statistics');
});

it('applies the remembered scope to a link without ?repo=', async () => {
  sessionStorage.setItem('factory.scope', 'rb');
  const entries = history.length;
  show('/statistics', undefined, connected());
  await expect.poll(where).toBe('/statistics?repo=rb');
  expect(scopeLabel()).toBe('contoso/web-portal');
  // The canonical address replaces the entry it corrects.
  expect(history.length).toBe(entries);
});

it("drops a remembered repository that's gone, silently", async () => {
  sessionStorage.setItem('factory.scope', 'gone');
  const wire = show('/statistics', undefined, connected());
  await expect.poll(() => sessionStorage.getItem('factory.scope')).toBeNull();
  expect(reads(wire, '/api/connections')).toBe(1);
  expect(scopeLabel()).toBe('All repositories');
  expect(where()).toBe('/statistics');
  await expect.element(railLink('Runs')).toHaveAttribute('href', '/runs');
  expect(page.getByText(unknownRepository).elements()).toEqual([]);
});

it('moves the workbench when the scope changes, keeping its view', async () => {
  const wire = show('/connections/a/pull-requests?state=closed', undefined, connected());
  const tabs = page.getByRole('navigation', { name: 'Repositories' });
  await expect.element(tabs).toBeVisible();
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/connections/b%3A1/pull-requests?state=closed');
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  expect(sessionStorage.getItem('factory.scope')).toBe('rb');
  await vi.waitFor(() => expect(reads(wire, '/api/connections/b%3A1/pull-requests?state=closed')).toBe(1));
  await expect.element(page.getByText('web-portal only', { exact: true })).toBeVisible();
  await expect.element(tabs).not.toBeInTheDocument();
  await choose('All repositories');
  await expect.element(tabs).toBeVisible();
  expect(where()).toBe('/connections/b%3A1/pull-requests?state=closed');
  expect(sessionStorage.getItem('factory.scope')).toBeNull();
  await expect.element(page.getByText('All repositories · showing web-portal', { exact: true })).toBeVisible();
});

it('follows a workbench path into another repository while narrowed', async () => {
  sessionStorage.setItem('factory.scope', 'ra');
  show('/connections/b%3A1/issues?state=open', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  await expect.poll(() => sessionStorage.getItem('factory.scope')).toBe('rb');
  expect(where()).toBe('/connections/b%3A1/issues?state=open');
});

it("restores the workbench's repository and the scope with Back", async () => {
  sessionStorage.setItem('factory.scope', 'ra');
  show('/connections/a/issues?state=open', undefined, connected());
  await expect.element(page.getByText('catalog-api only', { exact: true })).toBeVisible();
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/connections/b%3A1/issues?state=open');
  await expect.element(page.getByText('web-portal only', { exact: true })).toBeVisible();
  history.back();
  await expect.poll(where).toBe('/connections/a/issues?state=open');
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  await expect.element(page.getByText('catalog-api only', { exact: true })).toBeVisible();
  expect(sessionStorage.getItem('factory.scope')).toBe('ra');
});

it('restores the scope with Back', async () => {
  show('/statistics?repo=ra', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/statistics?repo=rb');
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  history.back();
  await expect.poll(where).toBe('/statistics?repo=ra');
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  expect(sessionStorage.getItem('factory.scope')).toBe('ra');
  await choose('All repositories');
  await expect.poll(where).toBe('/statistics');
  expect(scopeLabel()).toBe('All repositories');
});

it('brings All back with Back, and the repository with Forward', async () => {
  show('/statistics', undefined, connected());
  await expect.element(railLink('Issues')).toHaveAttribute('href', '/issues');
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/statistics?repo=rb');
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  history.back();
  await expect.poll(scopeLabel).toBe('All repositories');
  expect(where()).toBe('/statistics');
  expect(sessionStorage.getItem('factory.scope')).toBeNull();
  history.forward();
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  expect(where()).toBe('/statistics?repo=rb');
  expect(sessionStorage.getItem('factory.scope')).toBe('rb');
});

it('brings back All on a workbench page seen under All', async () => {
  show('/connections/a/issues?state=open', undefined, connected());
  const tabs = page.getByRole('navigation', { name: 'Repositories' });
  await expect.element(tabs).toBeVisible();
  await expect.element(railLink('Issues')).toHaveAttribute('href', '/issues');
  await railLink('Insights').click();
  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/insights?repo=rb');
  history.back();
  await expect.poll(where).toBe('/insights');
  history.back();
  await expect.poll(where).toBe('/connections/a/issues?state=open');
  await expect.element(tabs).toBeVisible();
  await expect.element(page.getByText('All repositories · showing catalog-api', { exact: true })).toBeVisible();
  expect(scopeLabel()).toBe('All repositories');
});

it('keeps the narrow-window rail open while the scope settles', async () => {
  await page.viewport(700, 720);
  const reply = connected();
  let answer: (response: Response) => void = () => {};
  show('/statistics', undefined, (url) => url === '/api/connections' ? new Promise<Response>((resolve) => { answer = resolve; }) : reply(url));
  const menu = page.getByRole('button', { name: 'Menu', includeHidden: true });
  const insights = page.getByRole('link', { name: 'Insights', includeHidden: true });
  await menu.click();
  await expect.element(insights).toBeVisible();
  answer(Response.json({ items: [catalog, portal] }));
  await expect.poll(() => history.state).toEqual({ scope: null, queue: expect.any(String) });
  await expect.element(insights).toBeVisible();
});

it('remembers a scope chosen on a page the scope does not narrow', async () => {
  show('/settings/skills', undefined, connected());
  await expect.poll(scopeLabel).toBe('All repositories');
  await choose('contoso/catalog-api · GitHub');
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  expect(where()).toBe('/settings/skills');
  expect(sessionStorage.getItem('factory.scope')).toBe('ra');
  await expect.element(railLink('Insights')).toHaveAttribute('href', '/insights?repo=ra');
});

it('stays usable signed out', async () => {
  show('/statistics?repo=x');
  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  await page.elementLocator(shellView.target.querySelector('header [aria-haspopup="dialog"]')!).click();
  await expect.element(picker()).toBeVisible();
  expect(picker().getByRole('button').elements().map((button) => button.textContent?.trim())).toEqual(['All repositories']);
  expect(picker().getByRole('link').elements().map((link) => link.textContent?.trim())).toEqual(['Connect a repository']);
  expect(page.getByText(unknownRepository).elements()).toEqual([]);
  expect(where()).toBe('/statistics?repo=x');
});

it('stays usable when reading connections fails without 401', async () => {
  show('/statistics?repo=x', undefined, () => new Response(null, { status: 503 }));
  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  await page.elementLocator(shellView.target.querySelector('header [aria-haspopup="dialog"]')!).click();
  await expect.element(picker()).toBeVisible();
  expect(picker().getByRole('button').elements().map((button) => button.textContent?.trim())).toEqual(['All repositories']);
  expect(picker().getByRole('link').elements().map((link) => link.textContent?.trim())).toEqual(['Connect a repository']);
  expect(page.getByText(unknownRepository).elements()).toEqual([]);
  expect(where()).toBe('/statistics?repo=x');
});

it('clears the unknown-repository notice on scope change and same-page Back', async () => {
  show('/statistics?repo=ra', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  // Navigate to an unknown ?repo= on the same page.
  const link = document.createElement('a');
  link.href = '/statistics?repo=nope';
  shellView.target.append(link);
  link.click();
  link.remove();
  await expect.element(page.getByText(unknownRepository, { exact: true })).toBeVisible();
  await choose('contoso/web-portal · GitHub');
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  expect(page.getByText(unknownRepository).elements()).toEqual([]);
  // Return to an unknown ?repo=, then go Back to the earlier valid entry.
  const link2 = document.createElement('a');
  link2.href = '/statistics?repo=nope';
  shellView.target.append(link2);
  link2.click();
  link2.remove();
  await expect.element(page.getByText(unknownRepository, { exact: true })).toBeVisible();
  history.back();
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  expect(page.getByText(unknownRepository).elements()).toEqual([]);
});

it('closes the narrow-window rail across the 768px breakpoint and restores focus to Menu on same-page Back', async () => {
  await page.viewport(700, 720);
  show('/statistics?repo=ra', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/statistics?repo=rb');
  const menu = page.getByRole('button', { name: 'Menu', includeHidden: true });
  const overview = page.getByRole('link', { name: 'Overview', includeHidden: true });
  await menu.click();
  await expect.element(overview).toHaveFocus();
  history.back();
  await expect.poll(where).toBe('/statistics?repo=ra');
  await expect.element(overview).not.toBeVisible();
  await expect.element(menu).toHaveFocus();
  await menu.click();
  await expect.element(menu).toHaveAttribute('aria-expanded', 'true');
  await page.viewport(768, 720);
  await expect.element(menu).toHaveAttribute('aria-expanded', 'false');
  await page.viewport(700, 720);
  await expect.poll(() => matchMedia('(min-width: 768px)').matches).toBe(false);
  await expect.element(overview).not.toBeVisible();
});

it('rewrites legacy ?repository= on Active Sessions to ?repo=', async () => {
  show('/active-sessions?repository=rb', undefined, connected());
  await expect.poll(where).toBe('/active-sessions?repo=rb');
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  expect(sessionStorage.getItem('factory.scope')).toBe('rb');
});

it('checks access on load and every 10 minutes', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const posts: string[] = [];
    const reply = connected();
    show('/statistics', undefined, (url, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
      if (url === '/api/access-checks') {
        posts.push(String(init?.body ?? ''));
        return Response.json({ items: [catalog, portal] });
      }
      return reply(url);
    });
    await vi.waitFor(() => expect(posts).toEqual(['{}']));
    await vi.advanceTimersByTimeAsync(600_000);
    await vi.waitFor(() => expect(posts).toEqual(['{}', '{}']));
  } finally {
    vi.useRealTimers();
  }
});

it('refreshes Active Sessions when a check changes access', async () => {
  let checks = 0;
  let sessionReads = 0;
  const uncheckedCatalog = { ...catalog, access: 'unchecked' };
  show('/active-sessions', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [uncheckedCatalog, portal] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/access-checks') {
      checks += 1;
      return Response.json({ items: [catalog, portal] });
    }
    if (url === '/api/active-sessions') {
      sessionReads += 1;
      return Response.json({
        repositories: sessionReads === 1 ? [{ id: 'rb', name: 'web-portal', provider: 'github' }]
          : [{ id: 'ra', name: 'catalog-api', provider: 'github' }, { id: 'rb', name: 'web-portal', provider: 'github' }],
        unchecked: sessionReads === 1 ? [{ id: 'ra', connectionId: 'a', name: 'catalog-api', provider: 'github' }] : [],
        sessions: [],
      });
    }
    return new Response(null, { status: 401 });
  });
  await vi.waitFor(() => expect(checks).toBe(1));
  await vi.waitFor(() => expect(sessionReads).toBe(2));
  await expect.element(page.getByText('All repositories', { exact: true }).first()).toBeVisible();
});

it('stops checking when signed out and leaves connections intact after a failed check', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    let posts = 0;
    const reply = connected();
    show('/statistics', undefined, (url) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
      if (url === '/api/access-checks') {
        posts += 1;
        return new Response(null, { status: posts === 1 ? 503 : 401 });
      }
      return reply(url);
    });
    await vi.waitFor(() => expect(posts).toBe(1));
    await page.elementLocator(shellView.target.querySelector('header [aria-haspopup="dialog"]')!).click();
    await expect.element(picker().getByRole('button', { name: 'contoso/catalog-api · GitHub', exact: true })).toBeVisible();
    await vi.advanceTimersByTimeAsync(600_000);
    await vi.waitFor(() => expect(posts).toBe(2));
    await vi.advanceTimersByTimeAsync(600_000 * 2);
    expect(posts).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it('checks one connection from the repository picker', async () => {
  const bodies: string[] = [];
  const uncheckedCatalog = { ...catalog, access: 'unchecked' };
  show('/statistics', undefined, (url, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [uncheckedCatalog, portal] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/access-checks') {
      const body = String(init?.body ?? '');
      bodies.push(body);
      return Response.json({ items: body === '{}' ? [uncheckedCatalog, portal] : [catalog, portal] });
    }
    return new Response(null, { status: 401 });
  });
  await vi.waitFor(() => expect(bodies).toEqual(['{}']));
  await page.elementLocator(shellView.target.querySelector('header [aria-haspopup="dialog"]')!).click();
  const check = picker().getByRole('button', { name: 'Check access to contoso/catalog-api', exact: true });
  await check.click();
  await vi.waitFor(() => expect(bodies).toEqual(['{}', '{"connectionId":"a"}']));
  await expect.element(check).not.toBeInTheDocument();
});

it('check remaining survives a queue remount', async () => {
  const first = Promise.withResolvers<void>();
  const manual = Promise.withResolvers<Response>();
  const busy = { ...catalog, id: 'c', repoId: 'rc', name: 'docs', repositoryUrl: 'https://github.com/contoso/docs' };
  const previous = { ...catalog, id: 'd', repoId: 'rd', name: 'previous', repositoryUrl: 'https://github.com/contoso/previous' };
  let items = [catalog, portal, busy].map((repo) => ({ ...repo, access: 'unchecked' })).concat(previous);
  let duplicate = false, holdManual = false;
  let inFlight = 0, peakConcurrent = 0;
  const writes: string[] = [];
  const checks: string[] = [];
  show('/active-sessions', undefined, async (url, init) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/connections') return Response.json({ items });
    if (url === '/api/active-sessions') {
      const repositories = items.filter((item) => item.access === 'checked');
      const unchecked = items.filter((item) => item.access === 'unchecked')
        .map(({ id: connectionId, repoId: id, name, provider }) => ({ id, connectionId, name, provider }));
      if (duplicate) unchecked.push(unchecked[0]!);
      return Response.json({ repositories, unchecked, sessions: [] });
    }
    if (url === '/api/auth/csrf') {
      if (holdManual) { holdManual = false; return manual.promise; }
      return Response.json({ csrfToken: 'fixture' });
    }
    if (init?.method && init.method !== 'GET') writes.push(`${init.method} ${url}`);
    if (url === '/api/auth/logout') return new Response(null, { status: 204 });
    if (url !== '/api/access-checks') return new Response(null, { status: 401 });
    const { connectionId } = JSON.parse(String(init?.body)) as AccessCheckRequestDto;
    if (!connectionId) return Response.json({ items });
    checks.push(connectionId);
    peakConcurrent = Math.max(peakConcurrent, ++inFlight);
    try {
      if (connectionId === catalog.id) {
        await first.promise;
        // Losing another connection forces a real queue remount.
        items = items.filter((item) => item.id !== previous.id);
      }
      if (connectionId === portal.id) throw new Error('offline');
      items = items.map((item) => item.id === connectionId ? { ...item, access: 'checked' } : item);
      return Response.json({ items });
    } finally { inFlight--; }
  });
  const batch = page.getByRole('button', { name: 'Check remaining repositories', exact: true });
  await expect.element(batch).toBeEnabled();
  duplicate = true;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByText('Showing 1 of 4 repositories.')).toBeVisible();
  await page.getByRole('banner').getByRole('button', { name: 'All repositories' }).click();
  holdManual = true;
  await picker().getByRole('button', { name: 'Check access to contoso/docs' }).click();
  await userEvent.keyboard('{Escape}');
  const initial = batch.element() as HTMLButtonElement;
  initial.click();
  initial.click();
  const progress = page.getByRole('status').filter({ hasText: 'Access checks' });
  await expect.element(progress).toHaveTextContent('Access checks: 0 of 2 complete. 0 checked, 0 unconfirmed.');
  await expect.element(batch).toBeDisabled();
  await expect.element(page.getByRole('button', { name: 'Check access to catalog-api' })).toBeDisabled();
  await expect.element(page.getByText(/web-portal: waiting/i)).toBeVisible();
  await vi.waitFor(() => expect(checks).toEqual([catalog.id]));
  first.resolve();
  await expect.element(progress).toHaveTextContent('Access checks: 2 of 2 complete. 1 checked, 1 unconfirmed.');
  expect(initial.isConnected).toBe(false);
  expect(checks).toEqual([catalog.id, portal.id]);
  manual.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(page.getByText('Showing 2 of 3 repositories.')).toBeVisible();
  await expect.element(progress).toHaveTextContent('Access checks: 2 of 2 complete. 1 checked, 1 unconfirmed.');
  await expect.element(page.getByText(/catalog-api: access checked/i)).toBeVisible();
  const unresolved = page.getByRole('listitem').filter({ hasText: /access couldn't be confirmed/ });
  await expect.element(unresolved.getByRole('button', { name: 'Check access to web-portal' })).toBeEnabled();
  await expect.element(unresolved.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings');
  await expect.element(unresolved.getByRole('status')).toHaveTextContent(
    "web-portal: access couldn't be confirmed. Try again, or reconnect it in Settings.",
  );
  expect(unresolved.elements()).toHaveLength(1);
  expect(peakConcurrent).toBe(1);
  expect(checks).toEqual([catalog.id, portal.id, busy.id]);
  expect(writes).toEqual(Array(4).fill('POST /api/access-checks'));
  await page.getByRole('button', { name: 'Account: Owner' }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.poll(where).toBe('/settings');
  history.back();
  await expect.element(page.getByText('web-portal: access needs a check')).toBeVisible();
  await expect.element(progress).not.toBeInTheDocument();
  expect(unresolved.elements()).toHaveLength(0);
});

it.each(['during CSRF', 'after confirmation'])('reconciles a session refresh that finishes %s for a new access batch', async (when) => {
  const refresh = Promise.withResolvers<Response>(), csrf = Promise.withResolvers<Response>();
  const refreshingConnections = Promise.withResolvers<void>();
  const unchecked = { ...catalog, access: 'unchecked' };
  let refreshing = false, holdCsrf = false;
  const checks: string[] = [];
  show('/settings', undefined, (url, init) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', paired: true });
    if (url === '/api/settings/instance') return Response.json({
      version: 3, repositoryEnabled: true, copilotEnabled: true, teamRuns: 'off', visualEvidenceEnabled: false, deviceLabel: 'Host',
    });
    if (url === '/api/copilot/accounts') return Response.json({
      items: [{ id: 'work', host: 'github.com', accountLabel: 'work', state: 'connected', entitlement: 'verified' }],
      defaultAccountId: null,
    });
    if (url === '/api/copilot/accounts/default') {
      refreshing = true;
      return new Response(null, { status: 204 });
    }
    if (url === '/api/connections' && refreshing) {
      refreshing = false;
      refreshingConnections.resolve();
      return refresh.promise;
    }
    if (url === '/api/auth/csrf') return holdCsrf ? csrf.promise : Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') {
      const { connectionId } = JSON.parse(String(init?.body)) as AccessCheckRequestDto;
      if (!connectionId) return Response.json({ items: [unchecked] });
      checks.push(connectionId);
      return Response.json({ items: [catalog] });
    }
    return connected([unchecked])(url);
  });
  await page.getByRole('button', { name: 'Use work as default' }).click();
  await refreshingConnections.promise;
  await railLink('Issues').click();
  holdCsrf = when === 'during CSRF';
  await page.getByRole('button', { name: 'Check remaining repositories' }).click();
  const checked = page.getByText(/catalog-api: access checked/);
  if (holdCsrf) await expect.element(page.getByText('catalog-api: checking access')).toBeVisible();
  else await expect.element(checked).toBeVisible();

  refresh.resolve(Response.json({ items: [holdCsrf ? { ...unchecked, accountLabel: 'other' } : unchecked, portal] }));
  await page.getByRole('banner').getByRole('button', { name: 'All repositories' }).click();
  await expect.element(picker().getByRole('button', { name: 'contoso/web-portal · GitHub' })).toBeVisible();
  csrf.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(page.getByRole('button', { name: 'Dismiss access results' })).toBeVisible();
  const retry = picker().getByRole('button', { name: 'Check access to contoso/catalog-api' });
  if (holdCsrf) {
    await expect.element(retry).toBeEnabled();
    await expect.element(page.getByText(/A connection changed/)).toBeVisible();
  } else {
    await expect.element(checked).toBeVisible();
    await expect.element(retry).not.toBeInTheDocument();
  }
  expect(checks).toEqual(holdCsrf ? [] : [catalog.id]);
});

it.each(['background', 'manual'])('keeps a newer batch check when an older %s snapshot arrives last', async (source) => {
  const pending = Promise.withResolvers<Response>();
  const first = { ...catalog, access: 'unchecked' };
  const second = source === 'manual' ? { ...portal, access: 'unchecked' } : portal;
  const added = { ...catalog, id: 'c', repoId: 'rc', name: 'docs', repositoryUrl: 'https://github.com/contoso/docs' };
  let items = [first, second];
  const checks: string[] = [];
  show('/issues', undefined, (url, init) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') {
      const { connectionId } = JSON.parse(String(init?.body)) as AccessCheckRequestDto;
      if (!connectionId) return source === 'background' ? pending.promise : Response.json({ items: [first, second] });
      checks.push(connectionId);
      if (connectionId === portal.id) return pending.promise;
      return Response.json({ items: [catalog, second, added] });
    }
    return connected(items)(url);
  });
  const scope = page.getByRole('banner').getByRole('button', { name: 'All repositories' });
  const manual = picker().getByRole('button', { name: 'Check access to contoso/web-portal' });
  if (source === 'manual') {
    await scope.click();
    await manual.click();
    await vi.waitFor(() => expect(checks).toEqual([portal.id]));
    await userEvent.keyboard('{Escape}');
  }
  const batch = page.getByRole('button', { name: 'Check remaining repositories' });
  await batch.click();
  const progress = page.getByRole('status').filter({ hasText: 'Access checks:' });
  await expect.element(progress).toHaveTextContent('Access checks: 1 of 1 complete. 1 checked, 0 unconfirmed.');
  const other = source === 'manual' ? portal : { ...portal, state: 'needs_auth', access: 'denied' };
  items = [catalog, other, added];
  pending.resolve(Response.json({ items: [first, other] }));
  await scope.click();
  if (source === 'manual') await expect.element(manual).not.toBeInTheDocument();
  else await expect.element(picker().getByRole('link', { name: 'Reconnect contoso/web-portal' })).toBeVisible();
  await expect.element(picker().getByRole('button', { name: 'contoso/docs · GitHub' })).toBeVisible();
  expect(progress.element().textContent).toContain('1 checked, 0 unconfirmed.');
  await expect.element(picker().getByRole('button', { name: 'Check access to contoso/catalog-api' })).not.toBeInTheDocument();
  await expect.element(batch).not.toBeInTheDocument();
});

it('keeps a batch reconfirmation when a late poll spans checked, unchecked and checked again', async () => {
  const poll = Promise.withResolvers<Response>(), started = Promise.withResolvers<void>();
  const expired = { ...catalog, access: 'unchecked' };
  let items = [catalog, { ...portal, access: 'unchecked' }];
  show('/issues', undefined, (url, init) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') {
      const { connectionId } = JSON.parse(String(init?.body)) as AccessCheckRequestDto;
      if (!connectionId) { started.resolve(); return poll.promise; }
      items = [connectionId === portal.id ? expired : catalog, portal];
      return Response.json({ items });
    }
    return connected(items)(url);
  });
  await started.promise;
  const batch = page.getByRole('button', { name: 'Check remaining repositories' });
  await batch.click();
  await expect.element(page.getByText('catalog-api: access needs a check')).toBeVisible();
  await batch.click();
  const confirmed = page.getByText(/catalog-api: access checked/);
  await expect.element(confirmed).toBeVisible();

  const denied = { ...portal, state: 'needs_auth', access: 'denied' };
  items = [catalog, denied];
  poll.resolve(Response.json({ items: [expired, denied] }));
  await page.getByRole('banner').getByRole('button', { name: 'All repositories' }).click();
  await expect.element(picker().getByRole('link', { name: 'Reconnect contoso/web-portal' })).toBeVisible();
  await expect.element(confirmed).toBeVisible();
  await expect.element(picker().getByRole('button', { name: 'Check access to contoso/catalog-api' })).not.toBeInTheDocument();
});

it('keeps a batch confirmation after an overlapping poll returns duplicate unchecked rows', async () => {
  const { background, batch, unchecked } = await startOverlappingAccessChecks();
  background.resolve(Response.json({ items: [unchecked, unchecked, portal] }));
  await page.getByRole('banner').getByRole('button', { name: 'All repositories' }).click();
  await expect.element(picker().getByRole('button', { name: 'contoso/web-portal · GitHub' })).toBeVisible();
  const retry = picker().getByRole('button', { name: 'Check access to contoso/catalog-api' });
  expect(retry.elements()).toHaveLength(1);
  batch.resolve(Response.json({ items: [catalog] }));
  await expect.element(page.getByText(/catalog-api: access checked/)).toBeVisible();
  await expect.element(retry).not.toBeInTheDocument();
});

it('applies a confirmed revocation even if another access check has already confirmed the batch', async () => {
  const { background, batch } = await startOverlappingAccessChecks();
  background.resolve(Response.json({ items: [catalog] }));
  await expect.element(page.getByText(/catalog-api: access checked/)).toBeVisible();
  batch.resolve(Response.json({ items: [{ ...catalog, state: 'needs_auth', access: 'denied' }] }));
  await page.getByRole('banner').getByRole('button', { name: 'All repositories' }).click();
  await expect.element(picker().getByRole('link', { name: 'Reconnect contoso/catalog-api' })).toBeVisible();
  await expect.element(page.getByText(/catalog-api: access checked/)).not.toBeInTheDocument();
});

it('revalidates the original access targets and does not mistake a resolved request for checked access', async () => {
  const first = { ...catalog, access: 'unchecked' };
  const denied = { ...first, id: 'c', repoId: 'rc', name: 'docs' };
  const replaced = { ...first, id: 'd', repoId: 'rd', name: 'archive' };
  const removing = { ...first, id: 'e', repoId: 're', name: 'legacy', state: 'removing' };
  let items = [first, { ...portal, access: 'unchecked' }, denied, replaced, removing];
  const checks: string[] = [];
  show('/issues', undefined, (url, init) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') {
      const { connectionId } = JSON.parse(String(init?.body)) as AccessCheckRequestDto;
      if (connectionId) {
        checks.push(connectionId);
        const replacement = checks.length === 1 ? 'replacement' : 'updated';
        items = [first, portal, { ...denied, access: 'denied' }, { ...replaced, repoId: replacement, name: replacement },
          removing, { ...first, id: 'f', repoId: 'rf', name: 'new' }];
      }
      return Response.json({ items });
    }
    return connected(items)(url);
  });
  const batch = page.getByRole('button', { name: 'Check remaining repositories' });
  await batch.click();
  await expect.element(page.getByRole('button', { name: 'Dismiss access results' })).toBeVisible();
  expect(checks).toEqual([catalog.id]);
  await expect.element(page.getByText(/catalog-api: access couldn't be confirmed/)).toBeVisible();
  await expect.element(page.getByText(/web-portal: access checked/)).toBeVisible();
  await expect.element(page.getByText(/docs: access couldn't be confirmed.*Settings/)).toBeVisible();
  await expect.element(page.getByText('replacement: access needs a check')).toBeVisible();
  await expect.element(page.getByText('new: access needs a check')).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss access results' }).click();
  await expect.element(page.getByText(/web-portal: access checked/)).not.toBeInTheDocument();
  // Only the binding changes on the second pass. Refresh labels, not the confirmed repository.
  await batch.click();
  await expect.element(page.getByRole('button', { name: 'Dismiss access results' })).toBeVisible();
  expect(checks).toEqual([catalog.id, catalog.id, 'f']);
  await expect.element(page.getByText('updated: access needs a check')).toBeVisible();
});

it('stops the access batch on authentication loss and retires its results', async () => {
  const items = [catalog, portal].map((repo) => ({ ...repo, access: 'unchecked' }));
  let checks = 0;
  show('/issues', undefined, (url, init) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') {
      if (init?.body === '{}') return Response.json({ items });
      checks++;
      return new Response(null, { status: 401 });
    }
    return connected(items)(url);
  });
  const batch = page.getByRole('button', { name: 'Check remaining repositories' });
  await batch.click();
  await expect.element(page.getByRole('alert').filter({ hasText: 'Access checks stopped' })).toHaveTextContent(
    'Access checks stopped. Sign in again in Settings.',
  );
  await expect.element(page.getByText(/Access checks:/)).not.toBeInTheDocument();
  await expect.element(page.getByText(/access couldn't be confirmed/)).not.toBeInTheDocument();
  expect(checks).toBe(1);
});

it('keeps unrelated Settings edits and only retires drafts for the repository that lost access', async () => {
  const check = Promise.withResolvers<Response>();
  let items = [catalog, portal];
  show('/issues?repo=ra&new=1', undefined, (url, init) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', paired: true });
    if (url === '/api/settings/instance') return Response.json({
      version: 3, repositoryEnabled: true, teamRuns: 'off', visualEvidenceEnabled: false, deviceLabel: 'Host',
    });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') return init?.body === '{}' ? check.promise : Response.json({ items });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    return connected(items)(url, init);
  });
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Draft for catalog');
  await choose('contoso/web-portal · GitHub');
  await expect.element(title).toHaveValue('');
  await title.fill('Draft for portal');
  await railLink('Settings').click();
  await page.getByRole('tab', { name: 'Managed Runtimes' }).click();
  await page.getByRole('tab', { name: 'Factory', exact: true }).click();
  const device = page.getByLabelText('Device name');
  await device.fill('Unsaved host');
  items = [{ ...catalog, access: 'unchecked' }, portal];
  check.resolve(Response.json({ items }));
  await page.elementLocator(shellView.target.querySelector('header [aria-haspopup="dialog"]')!).click();
  const restore = picker().getByRole('button', { name: 'Check access to contoso/catalog-api' });
  await expect.element(restore).toBeVisible();
  await expect.element(device).toBeVisible();
  await expect.element(device).toHaveValue('Unsaved host');
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  items = [catalog, portal];
  await restore.click();
  await expect.element(restore).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  await device.fill('Host');
  await railLink('Issues').click();
  await expect.element(title).toHaveValue('Draft for portal');
  await choose('contoso/catalog-api · GitHub');
  await expect.element(title).toHaveValue('');
});

it('ignores a pending manual access check when Settings refreshes to a different owner', async () => {
  const pending = Promise.withResolvers<Response>();
  const unchecked = { ...catalog, access: 'unchecked' };
  let switched = false;
  let checkSignal: AbortSignal | null | undefined;
  show('/settings', undefined, (url, init) => {
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', paired: true });
    if (url === '/api/me') return Response.json({
      user: { id: switched ? 'second' : 'first', displayName: switched ? 'Second' : 'First', avatarUrl: null }, accounts: [],
    });
    if (url === '/api/settings/instance') return Response.json({ version: 1, repositoryEnabled: true, teamRuns: 'off', copilotEnabled: true });
    if (url === '/api/copilot/accounts') return Response.json({
      items: [{ id: 'work', host: 'github.com', accountLabel: 'work', state: 'connected', entitlement: 'verified' }],
      defaultAccountId: switched ? 'work' : null,
    });
    if (url === '/api/copilot/accounts/default') {
      switched = true;
      return new Response(null, { status: 204 });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url === '/api/access-checks' && init?.body !== '{}') {
      checkSignal = init?.signal;
      return pending.promise;
    }
    if (url === '/api/connections' || url === '/api/access-checks') return Response.json({ items: [switched ? portal : unchecked] });
    return new Response(null, { status: 409 });
  });
  const scope = page.getByRole('banner').getByRole('button', { name: 'All repositories' });
  await scope.click();
  await picker().getByRole('button', { name: 'Check access to contoso/catalog-api' }).click();
  await vi.waitFor(() => expect(checkSignal?.aborted).toBe(false));
  await userEvent.keyboard('{Escape}');
  await page.getByRole('button', { name: 'Use work as default' }).click();
  await expect.element(page.getByRole('button', { name: 'Account: Second' })).toBeVisible();
  pending.resolve(Response.json({ items: [catalog] }));
  await scope.click();
  expect(picker().element().textContent).toContain('contoso/web-portal');
  expect(picker().element().textContent).not.toContain('contoso/catalog-api');
  expect(checkSignal?.aborted).toBe(true);
});

it('summarises the connections and Copilot accounts in the rail foot', async () => {
  const third = { ...catalog, id: 'c', repoId: 'rc', name: 'import-service', repositoryUrl: 'https://github.com/contoso/import-service' };
  show('/settings/skills', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog, portal, third] });
    if (url === '/api/copilot/accounts') {
      return Response.json({ items: [{ id: 'cp1', host: 'github.com', accountLabel: 'work', state: 'connected', entitlement: 'active' }], defaultAccountId: 'cp1' });
    }
    return new Response(null, { status: 401 });
  });
  await vi.waitFor(() => expect(footer()?.textContent).toContain('3 repositories · 1 Copilot account'));

  await unmountShell();
  show('/settings/skills', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog, portal, third] });
    return new Response(null, { status: 503 });
  });
  await vi.waitFor(() => expect(footer()?.textContent).toContain('3 repositories'));
  expect(footer()?.textContent).not.toContain('Copilot');

  await unmountShell();
  show('/settings/skills');
  await tick();
  expect(footer()?.querySelector('.summary')).toBeNull();
});

it('loads credits for the default account and refreshes them after Settings selects another account', async () => {
  let defaultAccountId: string | null = 'work';
  const accounts = () => ({
    items: [
      { id: 'work', host: 'github.com', accountLabel: 'work', state: 'connected', entitlement: 'verified' },
      { id: 'personal', host: 'github.com', accountLabel: 'personal', state: 'connected', entitlement: 'verified' },
    ],
    defaultAccountId,
  });
  const catalogReads: string[] = [];
  show('/settings', undefined, (url, init) => {
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', signInAvailable: false, paired: true });
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/settings/instance') {
      return Response.json({ version: 1, repositoryEnabled: true, githubClientId: 'app', teamRuns: 'off', copilotEnabled: true });
    }
    if (url === '/api/connections') return Response.json({ items: [] });
    if (url === '/api/copilot/accounts') return Response.json(accounts());
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'credits-csrf' });
    if (url === '/api/copilot/accounts/default' && init?.method === 'PUT') {
      defaultAccountId = (JSON.parse(String(init.body)) as { accountId: string }).accountId;
      return new Response(null, { status: 204 });
    }
    const selected = /^\/api\/copilot\/accounts\/([^/]+)\/catalog$/.exec(url)?.[1];
    if (selected && init?.method === 'POST') {
      catalogReads.push(decodeURIComponent(selected));
      return Response.json(selected === 'work'
        ? { models: [], quota: [], credits: { unit: 'ai_credits', used: 12, limit: 100, unlimited: false, resetsAt: null } }
        : { models: [], quota: [], credits: { unit: 'ai_credits', used: 7, limit: 20, unlimited: false, resetsAt: null } });
    }
    if (url === '/api/copilot/run-defaults') return new Response(null, { status: 409 });
    if (url.startsWith('/api/copilot/default-loadouts')) return Response.json({
      version: 0, roles: { planner: { skills: [], tools: [] }, implementer: { skills: [], tools: [] }, reviewer: { skills: [], tools: [] } },
    });
    return Response.json({ items: [], nextCursor: null });
  });

  await expect.element(page.getByText('12 / 100 AI credits', { exact: true })).toBeVisible();
  const summary = footer()?.querySelector('.summary');
  expect(summary?.textContent).toBe('0 repositories · 2 Copilot accounts');
  expect(summary?.nextElementSibling?.classList.contains('credits')).toBe(true);
  await page.getByRole('button', { name: 'Use personal as default', exact: true }).click();
  await expect.element(page.getByText('7 / 20 AI credits', { exact: true })).toBeVisible();
  expect(catalogReads).toEqual(['work', 'personal']);
});

it('ignores an old account balance and shows an unavailable fallback for catalog failures', async () => {
  const old = Promise.withResolvers<Response>();
  let defaultAccountId: string | null = 'work';
  show('/settings', undefined, (url, init) => {
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', signInAvailable: false, paired: true });
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/settings/instance') {
      return Response.json({ version: 1, repositoryEnabled: true, githubClientId: 'app', teamRuns: 'off', copilotEnabled: true });
    }
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/copilot/accounts') return Response.json({
      items: [
        { id: 'work', host: 'github.com', accountLabel: 'work', state: 'connected', entitlement: 'verified' },
        { id: 'personal', host: 'github.com', accountLabel: 'personal', state: 'connected', entitlement: 'verified' },
      ],
      defaultAccountId,
    });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'credits-csrf' });
    if (url === '/api/copilot/accounts/default' && init?.method === 'PUT') {
      defaultAccountId = (JSON.parse(String(init.body)) as { accountId: string }).accountId;
      return new Response(null, { status: 204 });
    }
    if (url === '/api/copilot/accounts/work/catalog' && init?.method === 'POST') return old.promise;
    if (url === '/api/copilot/accounts/personal/catalog' && init?.method === 'POST') return new Response(null, { status: 503 });
    if (url === '/api/copilot/run-defaults') return new Response(null, { status: 409 });
    if (url.startsWith('/api/copilot/default-loadouts')) return Response.json({
      version: 0, roles: { planner: { skills: [], tools: [] }, implementer: { skills: [], tools: [] }, reviewer: { skills: [], tools: [] } },
    });
    return Response.json({ items: [], nextCursor: null });
  });

  await expect.element(page.getByRole('button', { name: 'Use personal as default', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Use personal as default', exact: true }).click();
  await expect.element(page.getByText('Credits unavailable', { exact: true })).toBeVisible();
  old.resolve(Response.json({
    models: [], quota: [], credits: { unit: 'ai_credits', used: 99, limit: 100, unlimited: false, resetsAt: null },
  }));
  await vi.waitFor(() => expect(footer()?.textContent).not.toContain('99 / 100 AI credits'));
  expect(footer()?.textContent).toContain('Credits unavailable');
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
});

it('shows the unavailable rail state when no Copilot account is selected', async () => {
  show('/overview', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [] });
    if (url === '/api/copilot/accounts') return Response.json({ items: [], defaultAccountId: null });
    return new Response(null, { status: 401 });
  });
  await expect.element(page.getByText('Credits unavailable', { exact: true })).toBeVisible();
  expect(footer()?.textContent).toContain('0 repositories · 0 Copilot accounts');
});

it('does not let an older account-list refresh replace a newer default selection', async () => {
  let defaultAccountId: string | null = 'work';
  let deferNextAccounts = false;
  const delayedAccounts = Promise.withResolvers<Response>();
  const items = [
    { id: 'work', host: 'github.com', accountLabel: 'work', state: 'connected', entitlement: 'verified' },
    { id: 'personal', host: 'github.com', accountLabel: 'personal', state: 'connected', entitlement: 'verified' },
  ];
  show('/settings', undefined, (url, init) => {
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', signInAvailable: false, paired: true });
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/settings/instance') {
      return Response.json({ version: 1, repositoryEnabled: true, githubClientId: 'app', teamRuns: 'off', copilotEnabled: true });
    }
    if (url === '/api/connections') return Response.json({ items: [] });
    if (url === '/api/copilot/accounts') {
      if (deferNextAccounts) {
        deferNextAccounts = false;
        return delayedAccounts.promise;
      }
      return Response.json({ items, defaultAccountId });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'credits-csrf' });
    if (url === '/api/copilot/accounts/default' && init?.method === 'PUT') {
      defaultAccountId = (JSON.parse(String(init.body)) as { accountId: string | null }).accountId;
      deferNextAccounts = defaultAccountId === 'personal';
      return new Response(null, { status: 204 });
    }
    if (url === '/api/copilot/accounts/work/catalog' && init?.method === 'POST') {
      return Response.json({ models: [], quota: [], credits: {
        unit: 'ai_credits', used: 1, limit: 10, unlimited: false, resetsAt: null,
      } });
    }
    if (url === '/api/copilot/accounts/personal/catalog' && init?.method === 'POST') {
      return Response.json({ models: [], quota: [], credits: {
        unit: 'ai_credits', used: 8, limit: 10, unlimited: false, resetsAt: null,
      } });
    }
    if (url === '/api/copilot/run-defaults') return new Response(null, { status: 409 });
    if (url.startsWith('/api/copilot/default-loadouts')) return Response.json({
      version: 0, roles: { planner: { skills: [], tools: [] }, implementer: { skills: [], tools: [] }, reviewer: { skills: [], tools: [] } },
    });
    return Response.json({ items: [], nextCursor: null });
  });

  await expect.element(page.getByText('1 / 10 AI credits', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Use personal as default', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Clear default', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Clear default', exact: true }).click();
  await expect.element(page.getByText('1 / 10 AI credits', { exact: true })).toBeVisible();
  delayedAccounts.resolve(Response.json({ items, defaultAccountId: 'personal' }));
  await vi.waitFor(() => expect(footer()?.textContent).not.toContain('8 / 10 AI credits'));
});

it('signs out through the account menu, stops access checks, and goes to Settings', async () => {
  const logouts: (HeadersInit | undefined)[] = [];
  const pending = Promise.withResolvers<Response>();
  const access = Promise.withResolvers<Response>();
  let checkSignal: AbortSignal | null | undefined;
  let signal: AbortSignal | null | undefined;
  show('/settings/skills', undefined, (url, init?: RequestInit) => {
    if (url === '/api/settings/mcp-servers?archived=false') {
      signal = init?.signal;
      return pending.promise;
    }
    if (url === '/api/settings/agents') return new Response(null, { status: 503 });
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Test User', avatarUrl: null }, accounts: [] });
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/copilot/accounts') return Response.json({ items: [], defaultAccountId: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'logout-tok' });
    if (url === '/api/access-checks') {
      checkSignal = init?.signal;
      return access.promise;
    }
    if (url === '/api/auth/logout') {
      logouts.push(init?.headers);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 401 });
  });
  const account = page.getByRole('button', { name: 'Account: Test User', exact: true });
  await expect.element(account).toBeVisible();
  await vi.waitFor(() => expect(footer()?.textContent).toContain('1 repository · 0 Copilot accounts'));
  await expect.element(rail().getByRole('link', { name: /Agents.*count unavailable/ })).toBeVisible();
  await account.click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await vi.waitFor(() => expect(logouts).toEqual([{ 'X-CSRF-Token': 'logout-tok' }]));
  await expect.poll(where).toBe('/settings');
  expect(signal?.aborted).toBe(true);
  pending.resolve(Response.json({ items: [{}], nextCursor: null }));
  access.resolve(Response.json({ items: [catalog] }));
  await expect.element(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible();
  await expect.element(railLink('MCP servers')).toBeVisible();
  await page.getByRole('banner').getByRole('button', { name: 'All repositories' }).click();
  expect(picker().element().textContent).not.toContain('contoso/catalog-api');
  expect(checkSignal?.aborted).toBe(true);
  expect(footer()?.querySelector('.summary')).toBeNull();
});

it('shows an alert when signing out fails', async () => {
  show('/overview', undefined, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Test User', avatarUrl: null }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'logout-tok' });
    if (url === '/api/auth/logout') return new Response(null, { status: 503 });
    return new Response(null, { status: 401 });
  });
  await page.getByRole('button', { name: 'Account: Test User', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent("Sign out didn't go through. Try again.");
});

it('refreshes the top bar avatar and repository scope immediately when signing in through Settings', async () => {
  let signedIn = false;
  show('/settings', undefined, (url, init?: RequestInit) => {
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', pairingAvailable: false, paired: false, signInAvailable: true });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/authorization/flows' && init?.method === 'POST') {
      return Response.json({ flowId: 'f1', expiresAt: Date.now() + 60_000, browserInstructions: { url: 'https://github.com/login/device', userCode: 'ABCD-1234' } });
    }
    if (url === '/api/authorization/flows') return Response.json({ flow: null });
    if (url === '/api/authorization/flows/f1') return Response.json({ state: 'ready' });
    if (url === '/api/authorization/flows/f1/complete' && init?.method === 'POST') {
      signedIn = true;
      return new Response(null, { status: 204 });
    }
    if (!signedIn) return new Response(null, { status: 401 });
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Alex Olariu', avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4' }, accounts: [] });
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/copilot/accounts') return Response.json({ items: [], defaultAccountId: null });
    if (url === '/api/settings/instance') return Response.json({ version: 0, repositoryEnabled: true, githubClientId: 'app', teamRuns: 'all', copilotEnabled: false });
    if (url === '/api/copilot/default-loadouts') return Response.json({ version: 0, roles: { planner: { skills: [], tools: [] }, implementer: { skills: [], tools: [] }, reviewer: { skills: [], tools: [] } } });
    if (url === '/api/copilot/default-loadouts/preview') return Response.json({ roles: { planner: { ready: true, toolCount: 0, warnings: [], skills: [], tools: [], secrets: [], problems: [] }, implementer: { ready: true, toolCount: 0, warnings: [], skills: [], tools: [], secrets: [], problems: [] }, reviewer: { ready: true, toolCount: 0, warnings: [], skills: [], tools: [], secrets: [], problems: [] } } });
    if (/^\/api\/settings\/(skills|plugins|mcp-servers)\?archived=false$/.test(url)) return Response.json({ items: [], nextCursor: null });
    if (url.startsWith('/api/runs')) return new Response(null, { status: 404 });
    if (url === '/api/access-checks') return Response.json({ items: [catalog] });
    return new Response(null, { status: 404 });
  });
  await expect.element(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Sign in with GitHub', exact: true }).click();
  await page.getByRole('button', { name: 'Check approval', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Account: Alex Olariu', exact: true })).toBeVisible();
  await page.elementLocator(shellView.target.querySelector('header [aria-haspopup="dialog"]')!).click();
  await expect.element(picker().getByRole('button', { name: 'contoso/catalog-api · GitHub', exact: true })).toBeVisible();
});

it('shares the pending owner read between layout and Settings, even if the account list fails', async () => {
  const owner = Promise.withResolvers<Response>();
  const wire = show('/settings', undefined, (url) => {
    if (url === '/api/me') return owner.promise;
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', paired: true });
    return new Response(null, { status: 503 });
  });
  await expect.element(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  owner.resolve(new Response(null, { status: 401 }));
  await expect.element(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible();
  expect(reads(wire, '/api/me')).toBe(1);
});

it('keeps sign-in usable when the session expires before entering Settings', async () => {
  let expired = false;
  const wire = show('/information', undefined, (url) => {
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', paired: false, pairingAvailable: false, signInAvailable: true });
    if (url === '/api/authorization/flows') return Response.json({ flow: null });
    if (expired) return new Response(null, { status: 401 });
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    return Response.json({ items: [] });
  });
  const account = page.getByRole('button', { name: 'Account: Owner' });
  await expect.element(account).toBeVisible();
  expired = true;
  await railLink('Settings').click();
  await expect.element(page.getByRole('button', { name: 'Sign in with GitHub' })).toBeEnabled();
  await expect.element(account).not.toBeInTheDocument();
  expect(reads(wire, '/api/settings/instance')).toBe(1);
  expect(wire.mock.calls.some(([url, init]) => url === '/api/authorization/flows' && init?.method === 'POST')).toBe(false);
});

it.each(['unavailable', 'changed', 'signed out'])('reconciles the layout when returning to Settings after an account was %s', async (state) => {
  let returned = false;
  const wire = show('/settings', undefined, (url) => {
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', paired: true, signInAvailable: true });
    if (url === '/api/authorization/flows') return Response.json({ flow: null });
    if (url === '/api/me') {
      if (state === 'signed out') return new Response(null, { status: 401 });
      if (!returned && state === 'unavailable') return new Response(null, { status: 503 });
      const name = returned ? 'Second' : 'First';
      return Response.json({ user: { id: name, displayName: name, avatarUrl: null }, accounts: [] });
    }
    if (url === '/api/settings/instance') return Response.json({
      version: 1, repositoryEnabled: true, teamRuns: 'all', visualEvidenceEnabled: false, deviceLabel: 'Factory',
    });
    return Response.json({ items: [] });
  });
  const settings = page.getByRole('region', { name: 'Settings workspace' });
  const signIn = settings.getByRole('button', { name: 'Sign in with GitHub' });
  await expect.element(state === 'changed' ? settings.getByText('Signed in as First') : signIn).toBeVisible();
  await railLink('Information').click();
  await expect.element(page.getByRole('heading', { name: 'Information', level: 1 })).toBeVisible();
  returned = true;
  await railLink('Settings').click();
  if (state === 'signed out') {
    await expect.element(signIn).toBeEnabled();
    expect(reads(wire, '/api/setup/status')).toBe(2);
  } else {
    await expect.element(settings.getByText('Signed in as Second')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Account: Second' })).toBeVisible();
  }
});

it.each(['history', 'published'])('retires private brainstorm %s and the old draft on a checked-to-checked reconnect', async view => {
  const check = Promise.withResolvers<Response>();
  let generation = 1;
  const saved = { id: 'item', title: 'Old discussion', state: 'published', sequence: 9, updatedAt: builtAt };
  show('/issues?repo=ra&new=1', undefined, url => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') return check.promise;
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.endsWith('/brainstorms')) return Response.json({ items: generation === 1 ? [saved] : [], nextCursor: null });
    if (url.includes('/brainstorms/item?')) return Response.json({
      ...saved, round: 1, remaining: 0, guidanceSequence: 1, problem: null, posts: [], nextCursor: null,
      roster: [1, 2].map(peer => ({ peer, model: 'gpt-5', credits: null, reasoningEffort: null })),
      current: null, previous: null, votes: [],
      publication: { key: '9', url: 'https://github.com/contoso/catalog-api/issues/9', missingLabels: [], unverified: [] },
    });
    return connected([{ ...catalog, generation }])(url);
  });
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Old private draft');
  const history = page.getByRole('button', { name: 'Brainstorms', exact: true });
  await history.click();
  const discussion = page.getByRole('button', { name: /Old discussion/ });
  await expect.element(discussion).toBeVisible();
  if (view === 'published') {
    await discussion.click();
    await expect.element(page.getByRole('link', { name: 'GitHub issue #9' })).toBeVisible();
  }
  generation++;
  check.resolve(Response.json({ items: [{ ...catalog, generation }] }));
  await expect.element(page.getByRole('dialog', { name: /Brainstorm/ })).not.toBeInTheDocument();
  await expect.element(title).toHaveValue('');
  await history.click();
  await expect.element(page.getByText(/No brainstorms yet/)).toBeVisible();
});
