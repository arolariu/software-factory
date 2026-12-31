import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { AccessCheckRequestDto, ConnectionItemDto } from '../../shared/slices/repositories/schemas.js';
import AppShell from '../routes/Portal.test-helper.svelte';
import { fakeDesktop } from './desktop.test-helper.js';
import type { PortalRouter } from './routing/navigation.svelte.js';
import { testRouter } from './routing/navigation.test-helper.js';
import { pulseFixture } from './shell-pulse.test-helper.js';
import { accessProblem, PortalReadError, problemCode, problemFields, readCopilotCatalog } from './http/client.js';
import { shortcuts, shortcutStorageKey } from './ui/preferences.svelte.js';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;
let originalUrl: string;
let originalTitle: string;
const revision = 'c'.repeat(40);
const builtAt = '2026-11-26T22:00:00.000Z';
const runUrl = 'https://github.com/arolariu/software-factory/actions/runs/13/attempts/2';
type Reply = (url: string, init?: RequestInit) => Response | Promise<Response>;
const signedOut: Reply = () => new Response(null, { status: 401 });

beforeEach(async () => {
  originalUrl = location.href;
  originalTitle = document.title;
  sessionStorage.removeItem('factory.scope');
  shortcuts.set('on');
  localStorage.removeItem(shortcutStorageKey);
  await page.viewport(1080, 720);
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.__factoryDesktop;
  history.replaceState(null, '', originalUrl);
  document.title = originalTitle;
  sessionStorage.removeItem('factory.scope');
  shortcuts.set('on');
  localStorage.removeItem(shortcutStorageKey);
  target.remove();
});

function show(path: string, build = Response.json({ revision: null, builtAt: null, runUrl: null }), reply = signedOut,
  router?: () => PortalRouter) {
  history.replaceState(null, '', path);
  const wire = vi.fn(async (url: string, init?: RequestInit) => url === '/api/build' ? build : reply(url, init));
  vi.stubGlobal('fetch', wire);
  app = mount(AppShell, { target, props: router ? { router: router() } : {} });
  return wire;
}

// Three hours after the build, its time reads relative, with the exact UTC time in the title.
const later = Date.parse(builtAt) + 3 * 3_600_000;
function expectBuildTime(selector: string) {
  const time = footer()?.querySelector(selector);
  expect([time?.textContent, time?.getAttribute('datetime'), time?.getAttribute('title')])
    .toEqual(['3 h ago', builtAt, '2026-11-26 22:00:00 UTC']);
}

const rail = () => page.getByRole('navigation', { name: 'Factory' });
const railLink = (name: string) => rail().getByRole('link', { name, exact: true });
const current = () => rail().getByRole('link').elements()
  .filter((link) => link.getAttribute('aria-current') === 'page').map((link) => link.textContent?.trim());
const footer = () => target.querySelector('#rail footer');
const main = () => target.querySelector('main');
const reads = (wire: ReturnType<typeof show>, url: string) => wire.mock.calls.filter(([called]) => called === url).length;

it("lists the rail's entries in order", async () => {
  show('/settings');
  await expect.element(rail()).toBeVisible();
  expect(rail().getByRole('link').elements().map((link) => link.textContent?.trim()))
    .toEqual(['Overview', 'Runs', 'Issues', 'Pull requests', 'Insights', 'Information', 'Repositories', 'Jobs', 'Agents', 'Plugins', 'Skills', 'MCP servers', 'Settings']);
  expect(rail().element().textContent?.replace(/\s+/g, ' ').trim())
    .toBe('Overview Runs Issues Pull requests Insights Factory Information Repositories Jobs Agents Plugins Skills MCP servers Settings');
});

it.each([
  ['/', 'Overview', 'Overview'],
  ['/overview', 'Overview', 'Overview'],
  ['/runs', 'Runs', 'Runs'],
  ['/issues', 'Issues', 'Issues'],
  ['/issues/brainstorming', 'Brainstorming', 'Brainstorming'],
  ['/issues/brainstorming/board.1', 'Brainstorming', 'Brainstorm'],
  ['/pull-requests', 'Pull requests', 'Pull requests'],
  ['/insights', 'Insights', 'Insights'],
  ['/information', 'Information', 'Information'],
  ['/repositories', 'Repositories', 'Repositories'],
  ['/settings/repository', 'Repositories', 'Repositories'],
  ['/jobs', 'Jobs', 'Jobs'],
  ['/settings/plugins', 'Plugins', 'Plugins'],
  ['/setup', 'Settings', 'Settings'],
  ['/settings/copilot', 'Settings', 'Settings'],
  ['/settings/agents', 'Agents', 'Agents'],
  ['/settings/skills', 'Skills', 'Skills'],
  ['/settings/mcp-servers', 'MCP servers', 'MCP servers'],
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
  const wire = show('/runs');
  await expect.element(page.getByRole('heading', { name: 'Runs', exact: true })).toBeVisible();
  expect(document.activeElement).not.toBe(main());
  await railLink('Insights').click();
  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  expect(location.pathname).toBe('/insights');
  expect(current()).toEqual(['Insights']);
  expect(document.title).toBe('Insights · Software Factory');
  expect(document.activeElement).toBe(main());
  history.back();
  await expect.element(page.getByRole('heading', { name: 'Runs', exact: true })).toBeVisible();
  expect(location.pathname).toBe('/runs');
  expect(current()).toEqual(['Runs']);
  expect(reads(wire, '/api/build')).toBe(1);
});

it('keeps the toast host outside the route tree while navigating', async () => {
  show('/runs');
  await expect.element(page.getByRole('region', { name: 'Notifications' })).toBeInTheDocument();
  const host = target.querySelector('[aria-label="Notifications"]');
  expect(host?.parentElement).toBe(target.querySelector('.shell'));
  expect(main()?.contains(host ?? null)).toBe(false);
  await railLink('Insights').click();
  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  expect(target.querySelector('[aria-label="Notifications"]')).toBe(host);
});

it('opens Information as a read-only page with active navigation', async () => {
  show('/settings');
  await expect.element(railLink('Information')).toBeVisible();
  await railLink('Information').click();
  await expect.element(page.getByRole('heading', { name: 'Information', exact: true, level: 1 })).toBeVisible();
  expect(location.pathname).toBe('/information');
  expect(current()).toEqual(['Information']);
  expect(document.title).toBe('Information · Software Factory');
  await expect.element(page.getByRole('heading', { name: 'Two runtimes share one contract.' })).toBeVisible();
  for (const name of ['GitHub-managed', 'Factory-managed']) {
    await expect.element(page.getByRole('rowheader', { name, exact: true })).toBeVisible();
  }
  await expect.element(page.getByRole('group', { name: 'Comparison fields' })).toBeVisible();
  expect(main()?.querySelectorAll('button[data-record]')).toHaveLength(11);
  expect(main()?.querySelectorAll('input:not([type=search]), select, textarea, a')).toHaveLength(0);
  await page.getByRole('searchbox', { name: 'Search information' }).fill('Factory plan');
  expect(location.search).toBe('');
  await page.getByRole('list', { name: 'Matching records' }).getByRole('button', { name: /^Factory plan / }).click();
  await expect.element(page.getByRole('heading', { name: /Factory-managed plans locally/ })).toBeVisible();
  expect(location.search).toBe('?record=factory-direct');
  expect(current()).toEqual(['Information']);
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
  await page.elementLocator(target.querySelector('.backdrop') as Element).click();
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
    [{ href: '/insights' }, { ctrlKey: true }],
    [{ href: '/insights' }, { metaKey: true }],
    [{ href: '/insights' }, { shiftKey: true }],
    [{ href: '/insights' }, { altKey: true }],
    [{ href: '/insights' }, { button: 1 }],
    [{ href: '/insights', target: '_blank' }, {}],
    [{ href: '/insights', download: '' }, {}],
    [{ href: '/api/build' }, {}],
    [{ href: '/auth/github/callback' }, {}],
    [{ href: '/assets/index.js' }, {}],
    [{ href: 'https://elsewhere.invalid/insights' }, {}],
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
      target.append(link);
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
  app = mount(AppShell, { target });
  await tick();
  expect(footer()?.textContent).toContain('Build provenance unavailable');
  await unmount(app);
  app = undefined;
  expect(signal?.aborted).toBe(true);
});

const catalog: ConnectionItemDto = {
  id: 'a', repoId: 'ra', name: 'catalog-api', provider: 'github', host: 'github.com',
  repositoryUrl: 'https://github.com/contoso/catalog-api', accountLabel: 'me', state: 'connected', access: 'checked',
};
const portal: ConnectionItemDto = { ...catalog, id: 'b:1', repoId: 'rb', name: 'web-portal', repositoryUrl: 'https://github.com/contoso/web-portal' };
const unknownRepository = "That link's repository isn't one of your connections, so all repositories are shown.";

// Signed in with these connections, each with an empty repository list; the reports stay signed out.
const connected = (items: object[] = [catalog, portal]): Reply => (url) => {
  if (url === '/api/connections') return Response.json({ items });
  if (/^\/api\/connections\/[^/]+\/runs\?/.test(url)) return Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 });
  if (url.startsWith('/api/connections/')) return Response.json({ items: [], fetchedAt: builtAt, freshness: 'current', nextCursor: null });
  return new Response(null, { status: 401 });
};
const where = () => `${location.pathname}${location.search}`;
const scopeLabel = () => target.querySelector('header [aria-haspopup="dialog"]')?.textContent?.trim();
const picker = () => page.getByRole('dialog', { name: 'Repository scope' });

async function choose(name: string) {
  await page.elementLocator(target.querySelector('header [aria-haspopup="dialog"]')!).click();
  await picker().getByRole('button', { name, exact: true }).click();
}

it('narrows to ?repo= and remembers it', async () => {
  show('/insights?repo=rb', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  await expect.poll(() => sessionStorage.getItem('factory.scope')).toBe('rb');
  await expect.element(railLink('Runs')).toHaveAttribute('href', '/runs?repo=rb');
  await expect.element(railLink('Issues')).toHaveAttribute('href', '/issues?repo=rb');
  expect(where()).toBe('/insights?repo=rb');
});

it('discloses Brainstorming under Issues without navigating and preserves the repository on either link', async () => {
  const wire = show('/insights?repo=rb', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  const toggle = rail().getByRole('button', { name: 'Expand Issues' });
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect.element(railLink('Brainstorming')).not.toBeInTheDocument();
  await toggle.click();
  const child = rail().getByRole('list', { name: 'Issues' }).getByRole('link', { name: 'Brainstorming' });
  await expect.element(child).toHaveAttribute('href', '/issues/brainstorming?repo=rb');
  expect(where()).toBe('/insights?repo=rb');
  expect(reads(wire, '/api/brainstorms?repo=rb')).toBe(0);
  await userEvent.keyboard('{Enter}');
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
  await userEvent.keyboard('{Space}{Tab}');
  await expect.element(child).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.poll(where).toBe('/issues/brainstorming?repo=rb');
  expect(current()).toEqual(['Brainstorming']);
  await railLink('Issues').click();
  await expect.poll(where).toBe('/issues?repo=rb');
  expect(current()).toEqual(['Issues']);
  history.back();
  await expect.element(child).toHaveAttribute('aria-current', 'page');
});

it.each(['issues', 'pull-requests'])('keeps focus with the owner on a slow %s return and withdraws revoked links', async (queue) => {
  const check = Promise.withResolvers<Response>();
  const returning = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let delayed = false;
  let items = [catalog, portal];
  const repositories = items.map(({ id: connectionId, repoId: id, name, provider }) => ({ id, connectionId, name, provider }));
  const runs = Array.from({ length: 13 }, (_, i) => ({
    runId: `waiting-${i + 1}`, repoId: portal.repoId, connectionId: portal.id, repoName: portal.name, state: 'awaiting_approval' as const,
    workItemKey: String(i + 1), title: 'Check returns', pendingItems: [{ kind: 'decision' as const, id: 'plan', label: 'Review plan', since: builtAt }],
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
  show('/insights?repo=nope', undefined, connected());
  const notice = page.getByText(unknownRepository, { exact: true });
  await expect.element(notice).toBeVisible();
  expect(notice.element().matches('main > p.notice[role="status"]')).toBe(true);
  expect(where()).toBe('/insights');
  expect(sessionStorage.getItem('factory.scope')).toBeNull();
  expect(scopeLabel()).toBe('All repositories');
  await railLink('Runs').click();
  await expect.element(page.getByRole('heading', { name: 'Runs', exact: true })).toBeVisible();
  await expect.element(notice).not.toBeInTheDocument();
  const shared = document.createElement('a');
  shared.href = '/insights?repo=nope';
  shared.textContent = 'A shared link';
  main()?.append(shared);
  await page.elementLocator(shared).click();
  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  await expect.element(notice).toBeVisible();
  expect(where()).toBe('/insights');
});

it('applies the remembered scope to a link without ?repo=', async () => {
  sessionStorage.setItem('factory.scope', 'rb');
  const entries = history.length;
  show('/insights', undefined, connected());
  await expect.poll(where).toBe('/insights?repo=rb');
  expect(scopeLabel()).toBe('contoso/web-portal');
  // The canonical address replaces the entry it corrects.
  expect(history.length).toBe(entries);
});

it("drops a remembered repository that's gone, silently", async () => {
  sessionStorage.setItem('factory.scope', 'gone');
  const wire = show('/insights', undefined, connected());
  await expect.poll(() => sessionStorage.getItem('factory.scope')).toBeNull();
  expect(reads(wire, '/api/connections')).toBe(1);
  expect(scopeLabel()).toBe('All repositories');
  expect(where()).toBe('/insights');
  await expect.element(railLink('Runs')).toHaveAttribute('href', '/runs');
  expect(page.getByText(unknownRepository).elements()).toEqual([]);
});

it('restores the scope with Back', async () => {
  show('/insights?repo=ra', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/insights?repo=rb');
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  history.back();
  await expect.poll(where).toBe('/insights?repo=ra');
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  expect(sessionStorage.getItem('factory.scope')).toBe('ra');
  await choose('All repositories');
  await expect.poll(where).toBe('/insights');
  expect(scopeLabel()).toBe('All repositories');
});

it('brings All back with Back, and the repository with Forward', async () => {
  show('/insights', undefined, connected());
  await expect.element(railLink('Issues')).toHaveAttribute('href', '/issues');
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/insights?repo=rb');
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  history.back();
  await expect.poll(scopeLabel).toBe('All repositories');
  expect(where()).toBe('/insights');
  expect(sessionStorage.getItem('factory.scope')).toBeNull();
  history.forward();
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  expect(where()).toBe('/insights?repo=rb');
  expect(sessionStorage.getItem('factory.scope')).toBe('rb');
});

it('keeps the narrow-window rail open while the scope settles', async () => {
  await page.viewport(700, 720);
  const reply = connected();
  let answer: (response: Response) => void = () => {};
  show('/insights', undefined, (url) => url === '/api/connections' ? new Promise<Response>((resolve) => { answer = resolve; }) : reply(url));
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
  show('/insights?repo=x');
  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  await page.elementLocator(target.querySelector('header [aria-haspopup="dialog"]')!).click();
  await expect.element(picker()).toBeVisible();
  expect(picker().getByRole('button').elements().map((button) => button.textContent?.trim())).toEqual(['All repositories']);
  expect(picker().getByRole('link').elements().map((link) => link.textContent?.trim())).toEqual(['Connect a repository']);
  expect(page.getByText(unknownRepository).elements()).toEqual([]);
  expect(where()).toBe('/insights?repo=x');
});

it('stays usable when reading connections fails without 401', async () => {
  show('/insights?repo=x', undefined, () => new Response(null, { status: 503 }));
  await expect.element(page.getByRole('heading', { name: 'Insights', exact: true })).toBeVisible();
  await page.elementLocator(target.querySelector('header [aria-haspopup="dialog"]')!).click();
  await expect.element(picker()).toBeVisible();
  expect(picker().getByRole('button').elements().map((button) => button.textContent?.trim())).toEqual(['All repositories']);
  expect(picker().getByRole('link').elements().map((link) => link.textContent?.trim())).toEqual(['Connect a repository']);
  expect(page.getByText(unknownRepository).elements()).toEqual([]);
  expect(where()).toBe('/insights?repo=x');
});

it('clears the unknown-repository notice on scope change and same-page Back', async () => {
  show('/insights?repo=ra', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  // Navigate to an unknown ?repo= on the same page.
  const link = document.createElement('a');
  link.href = '/insights?repo=nope';
  target.append(link);
  link.click();
  link.remove();
  await expect.element(page.getByText(unknownRepository, { exact: true })).toBeVisible();
  await choose('contoso/web-portal · GitHub');
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  expect(page.getByText(unknownRepository).elements()).toEqual([]);
  // Return to an unknown ?repo=, then go Back to the earlier valid entry.
  const link2 = document.createElement('a');
  link2.href = '/insights?repo=nope';
  target.append(link2);
  link2.click();
  link2.remove();
  await expect.element(page.getByText(unknownRepository, { exact: true })).toBeVisible();
  history.back();
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  expect(page.getByText(unknownRepository).elements()).toEqual([]);
});

it('closes the narrow-window rail across the 768px breakpoint and restores focus to Menu on same-page Back', async () => {
  await page.viewport(700, 720);
  show('/insights?repo=ra', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/insights?repo=rb');
  const menu = page.getByRole('button', { name: 'Menu', includeHidden: true });
  const overview = page.getByRole('link', { name: 'Overview', includeHidden: true });
  await menu.click();
  await expect.element(overview).toHaveFocus();
  history.back();
  await expect.poll(where).toBe('/insights?repo=ra');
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

it('checks access on load and every 10 minutes', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const posts: string[] = [];
    const reply = connected();
    show('/insights', undefined, (url, init?: RequestInit) => {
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

const runsRead = (repositories: object[], unchecked: object[] = []) => Response.json({
  days: 30, repositories, unchecked, runs: [], summary: {},
});

it('refreshes Runs when a check changes access', async () => {
  let checks = 0;
  let runReads = 0;
  show('/runs', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [{ ...catalog, access: 'unchecked' }, portal] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/access-checks') {
      checks += 1;
      return Response.json({ items: [catalog, portal] });
    }
    if (url === '/api/runs?range=30d') {
      runReads += 1;
      const listed = [{ id: 'rb', connectionId: 'b:1', name: 'web-portal', provider: 'github' }];
      const other = { id: 'ra', connectionId: 'a', name: 'catalog-api', provider: 'github' };
      return runReads === 1 ? runsRead(listed, [other]) : runsRead([other, ...listed]);
    }
    return new Response(null, { status: 401 });
  });
  await vi.waitFor(() => expect(checks).toBe(1));
  await vi.waitFor(() => expect(runReads).toBe(2));
  await expect.element(page.getByText(/^Showing 1 of 2/)).not.toBeInTheDocument();
});

it('stops checking when signed out and leaves connections intact after a failed check', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    let posts = 0;
    const reply = connected();
    show('/insights', undefined, (url) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
      if (url === '/api/access-checks') {
        posts += 1;
        return new Response(null, { status: posts === 1 ? 503 : 401 });
      }
      return reply(url);
    });
    await vi.waitFor(() => expect(posts).toBe(1));
    await page.elementLocator(target.querySelector('header [aria-haspopup="dialog"]')!).click();
    await expect.element(picker().getByRole('button', { name: 'contoso/catalog-api · GitHub', exact: true })).toBeVisible();
    await vi.advanceTimersByTimeAsync(600_000);
    await vi.waitFor(() => expect(posts).toBe(2));
    await vi.advanceTimersByTimeAsync(600_000 * 2);
    expect(posts).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it('forgets the listed repositories when a refresh finds the session expired', async () => {
  let expired = false;
  show('/settings', undefined, (url) => {
    if (url === '/api/connections' && expired) return new Response(null, { status: 401 });
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', paired: true });
    if (url === '/api/settings/instance') return Response.json({
      version: 3, repositoryEnabled: true, copilotEnabled: true, teamRuns: 'off', visualEvidenceEnabled: false, deviceLabel: 'Host',
    });
    if (url === '/api/copilot/accounts') return Response.json({
      items: [{ id: 'work', host: 'github.com', accountLabel: 'work', state: 'connected', entitlement: 'verified' }], defaultAccountId: null,
    });
    if (url === '/api/copilot/accounts/default') { expired = true; return new Response(null, { status: 204 }); }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') return Response.json({ items: [catalog, portal] });
    return connected()(url);
  });
  const trigger = page.elementLocator(target.querySelector('header [aria-haspopup="dialog"]')!);
  await trigger.click();
  await expect.element(picker().getByRole('button', { name: 'contoso/web-portal · GitHub', exact: true })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await page.getByRole('button', { name: 'Use work as default' }).click();
  await vi.waitFor(() => expect(expired).toBe(true));
  await trigger.click();
  await expect.poll(() => picker().getByRole('button').elements().map((button) => button.textContent?.trim())).toEqual(['All repositories']);
});

it('opens the shortcut reference from a link to it on the current Settings page', async () => {
  show('/settings');
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect.element(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  expect(dialog.query()).toBeNull();
  location.hash = 'keyboard-shortcuts';
  await expect.element(dialog).toBeVisible();
});

it('checks one connection from the repository picker', async () => {
  const bodies: string[] = [];
  const uncheckedCatalog = { ...catalog, access: 'unchecked' };
  show('/insights', undefined, (url, init?: RequestInit) => {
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
  await page.elementLocator(target.querySelector('header [aria-haspopup="dialog"]')!).click();
  const check = picker().getByRole('button', { name: 'Check access to contoso/catalog-api', exact: true });
  await check.click();
  await vi.waitFor(() => expect(bodies).toEqual(['{}', '{"connectionId":"a"}']));
  await expect.element(check).not.toBeInTheDocument();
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
  show('/runs', undefined, async (url, init) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/connections') return Response.json({ items });
    if (url === '/api/runs?range=30d') {
      const repositories = items.filter((item) => item.access === 'checked');
      const unchecked = items.filter((item) => item.access === 'unchecked')
        .map(({ id: connectionId, repoId: id, name, provider }) => ({ id, connectionId, name, provider }));
      if (duplicate) unchecked.push(unchecked[0]!);
      return runsRead(repositories, unchecked);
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
  await expect.element(unresolved.getByRole('link', { name: 'Repositories' })).toHaveAttribute('href', `/repositories?connection=${encodeURIComponent(portal.id)}`);
  await expect.element(unresolved.getByRole('status')).toHaveTextContent(
    "web-portal: access couldn't be confirmed. Try again, or reconnect it in Repositories.",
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
  const other: ConnectionItemDto = source === 'manual' ? portal : { ...portal, state: 'needs_auth', access: 'denied' };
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

  const denied: ConnectionItemDto = { ...portal, state: 'needs_auth', access: 'denied' };
  items = [catalog, denied];
  poll.resolve(Response.json({ items: [expired, denied] }));
  await page.getByRole('banner').getByRole('button', { name: 'All repositories' }).click();
  await expect.element(picker().getByRole('link', { name: 'Reconnect contoso/web-portal' })).toBeVisible();
  await expect.element(confirmed).toBeVisible();
  await expect.element(picker().getByRole('button', { name: 'Check access to contoso/catalog-api' })).not.toBeInTheDocument();
});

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
  const disconnected = { ...first, id: 'e', repoId: 're', name: 'legacy', state: 'needs_auth' };
  let items = [first, { ...portal, access: 'unchecked' }, denied, replaced, disconnected];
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
          disconnected, { ...first, id: 'f', repoId: 'rf', name: 'new' }];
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
  await expect.element(page.getByText(/docs: access couldn't be confirmed.*Repositories/)).toBeVisible();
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

it.each(['history', 'published'])('retires private brainstorm %s and the old draft on a checked-to-checked reconnect', async view => {
  const check = Promise.withResolvers<Response>();
  let generation = 1;
  const saved = { id: 'item', title: 'Old discussion', state: 'published', sequence: 9, updatedAt: builtAt };
  show('/issues?repo=ra&new=1', undefined, url => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') return check.promise;
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.startsWith('/api/brainstorms/item')) return Response.json({
      connectionId: 'a', repoId: 'ra', generation: 1, board: { ...saved, round: 1, remaining: 0, guidanceSequence: 1, problem: null, posts: [], nextCursor: null,
      roster: [1, 2].map(peer => ({ peer, model: 'gpt-5', credits: null, reasoningEffort: null })),
      current: null, previous: null, votes: [],
      publication: { key: '9', url: 'https://github.com/contoso/catalog-api/issues/9', missingLabels: [], unverified: [] } },
    });
    if (url.startsWith('/api/brainstorms')) return Response.json({
      items: generation === 1 ? [{ ...saved, connectionId: 'a', repoId: 'ra' }] : [], counts: {}, nextCursor: null,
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
  await expect.element(page.getByText('Old discussion')).not.toBeInTheDocument();
  await railLink('Issues').click();
  await page.getByRole('button', { name: 'New work item', exact: true }).click();
  await expect.element(title).toHaveValue('');
  await history.click();
  await expect.element(page.getByText(/No brainstorms yet/)).toBeVisible();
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
  await page.elementLocator(target.querySelector('header [aria-haspopup="dialog"]')!).click();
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

function editableSession(path: string, refreshedOwner?: () => Response | Promise<Response>, build?: Response) {
  let selected = false;
  let loggedOut = false;
  return show(path, build, (url, init) => {
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', paired: true });
    if (loggedOut) return new Response(null, { status: 401 });
    if (url === '/api/me') return selected && refreshedOwner
      ? refreshedOwner()
      : Response.json({ user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/settings/instance') return Response.json({
      version: 3, repositoryEnabled: true, copilotEnabled: true, teamRuns: 'off', visualEvidenceEnabled: false, deviceLabel: 'Host',
    });
    if (url === '/api/copilot/run-defaults') return new Response(null, { status: 409 });
    if (url === '/api/copilot/accounts') return Response.json({
      items: [{ id: 'work', host: 'github.com', accountLabel: 'work', state: 'connected', entitlement: 'verified' }],
      defaultAccountId: selected ? 'work' : null,
    });
    if (url === '/api/copilot/accounts/default') {
      selected = true;
      return new Response(null, { status: 204 });
    }
    if (url === '/api/auth/logout') {
      loggedOut = true;
      return new Response(null, { status: 204 });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') return Response.json({ items: [catalog] });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    return connected([catalog])(url, init);
  });
}

async function factoryDevice() {
  await page.getByRole('tab', { name: 'Managed Runtimes' }).click();
  await page.getByRole('tab', { name: 'Factory', exact: true }).click();
  return page.getByLabelText('Device name');
}

async function offerBuild(wire: ReturnType<typeof show>) {
  const reply = wire.getMockImplementation()!;
  wire.mockImplementation((url, init) => url === '/api/build'
    ? Promise.resolve(Response.json({ revision: 'd'.repeat(40), builtAt, runUrl })) : reply(url, init));
  document.dispatchEvent(new Event('visibilitychange'));
  const trigger = page.getByRole('button', { name: 'Reload when ready' });
  await expect.element(trigger).toBeVisible();
  return trigger;
}

it('guards a live issue when the initial account check failed without exposing a parked draft', async () => {
  const wire = show('/issues?repo=ra&new=1', Response.json({ revision, builtAt, runUrl }), (url) => {
    if (url === '/api/me') return new Response(null, { status: 503 });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    return connected([catalog])(url);
  });
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Unsaved issue');
  const trigger = await offerBuild(wire);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Review drafts' });
  await expect.element(dialog.getByRole('button', { name: 'Stay' })).toHaveFocus();
  expect(dialog.element().textContent).not.toContain('Unsaved issue');
  expect(dialog.getByRole('link').elements()).toHaveLength(0);
  await userEvent.keyboard('{Escape}');
  await railLink('Settings').click();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(title).toHaveValue('Unsaved issue');
  await title.fill('');
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
});

it('returns from review to a parked issue and exempts only the explicit build reload from native unload', async () => {
  const wire = editableSession('/issues?repo=ra&new=1', undefined, Response.json({ revision, builtAt, runUrl }));
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Unpublished change');
  const trigger = await offerBuild(wire);
  const dialog = page.getByRole('dialog', { name: 'Review drafts' });
  const issues = dialog.getByRole('link', { name: 'Issues' });
  const mayUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  expect(mayUnload()).toBe(false);
  await trigger.click();
  await expect.element(dialog.getByRole('button', { name: 'Stay' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveFocus();
  const discard = page.getByRole('button', { name: 'Discard draft', exact: true }).element() as HTMLButtonElement;
  const reload = trigger.element() as HTMLButtonElement;
  discard.click();
  await expect.element(page.getByRole('dialog', { name: 'Discard draft?' })).toBeVisible();
  reload.click();
  await expect.element(dialog).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await trigger.click();
  discard.click();
  await expect.element(page.getByRole('dialog', { name: 'Discard draft?' })).not.toBeInTheDocument();
  await issues.click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(title).toHaveValue('Unpublished change');
  expect(reads(wire, '/api/build')).toBe(2);
  await railLink('Settings').click();
  await expect.element(page.getByRole('tab', { name: 'Connections' })).toBeVisible();
  expect(mayUnload()).toBe(false);
  const device = await factoryDevice();
  await device.fill('Unsaved host');
  await trigger.click();
  await expect.element(dialog.getByRole('button', { name: 'Issues' })).toBeDisabled();
  await expect.element(issues).not.toBeInTheDocument();
  expect(dialog.element().textContent).not.toMatch(/Unpublished change|Unsaved host/);
  await dialog.getByRole('button', { name: 'Stay' }).click();
  await expect.element(device).toHaveValue('Unsaved host');
  await device.fill('Host');
  await trigger.click();
  await expect.element(issues).toHaveAttribute('href', '/issues?repo=ra');
  await issues.click();
  await expect.element(title).toHaveValue('Unpublished change');
  await expect.element(trigger).toBeVisible();

  await trigger.click();
  const accept = dialog.getByRole('button', { name: 'Reload and lose drafts' });
  await expect.element(accept).toBeVisible();
  const reloads: boolean[] = [];
  // Cancel the navigation itself so Chromium keeps this test document alive.
  window.navigation!.addEventListener('navigate', (event) => {
    event.preventDefault();
    reloads.push(mayUnload());
  }, { once: true });
  await accept.click();
  expect(reloads).toEqual([true]);
  expect(mayUnload()).toBe(false);
});

it.each(['owner', 'connection'])('closes the build review immediately on %s retirement', async (change) => {
  const deferred = Promise.withResolvers<Response>();
  const refreshOwner = vi.fn(() => deferred.promise);
  const build = Response.json({ revision, builtAt, runUrl });
  const path = '/issues?new=1';
  const wire = change === 'owner' ? editableSession(path, refreshOwner, build) : show(path, build, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', paired: true });
    if (url === '/api/settings/instance') return Response.json({
      version: 1, repositoryEnabled: true, teamRuns: 'all', visualEvidenceEnabled: false, deviceLabel: 'Host',
    });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') return deferred.promise;
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    return connected([catalog])(url);
  });
  await page.getByLabelText('Title', { exact: true }).fill('Pending issue');
  await railLink('Settings').click();
  if (change === 'owner') {
    await page.getByRole('tab', { name: 'Connections' }).click();
    await page.getByRole('button', { name: 'Use work as default' }).click();
    await vi.waitFor(() => expect(refreshOwner).toHaveBeenCalled());
  }
  const trigger = await offerBuild(wire);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Review drafts' });
  await expect.element(dialog).toBeVisible();
  deferred.resolve(Response.json(change === 'owner'
    ? { user: { id: 'u2', displayName: 'Other' }, accounts: [] } : { items: [] }));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  await expect.element(trigger).toBeVisible();
});

it.each([
  ['unavailable', () => new Response(null, { status: 503 })],
  ['missing an owner ID', () => Response.json({ user: { displayName: 'Unknown' }, accounts: [] })],
  ['missing a display name', () => Response.json({ user: { id: 'other' }, accounts: [] })],
] as const)('keeps active and parked edits when an owner refresh is %s', async (_, reply) => {
  const refresh = vi.fn(reply);
  editableSession('/issues?repo=ra&new=1', refresh);
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Unpublished change');
  await railLink('Settings').click();
  const device = await factoryDevice();
  await device.fill('Unsaved host');
  await page.getByRole('tab', { name: 'Connections' }).click();
  await page.getByRole('button', { name: 'Use work as default' }).click();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
  await expect.element(await factoryDevice()).toHaveValue('Unsaved host');
  await expect.element(page.getByRole('button', { name: 'Account: Owner' })).toBeVisible();
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await device.fill('Host');
  await railLink('Issues').click();
  await expect.element(title).toHaveValue('Unpublished change');
});

it('retires editor state on a confirmed unauthenticated owner refresh', async () => {
  editableSession('/settings', () => new Response(null, { status: 401 }));
  await (await factoryDevice()).fill('Unsaved host');
  await page.getByRole('tab', { name: 'Connections' }).click();
  await page.getByRole('button', { name: 'Use work as default' }).click();
  await expect.element(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible();
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
});

it('holds a notification behind the command palette but retires it on owner change', async () => {
  const owner = Promise.withResolvers<Response>();
  const refresh = vi.fn(() => owner.promise);
  editableSession('/settings', refresh);
  await page.getByRole('tab', { name: 'Managed Runtimes' }).click();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await page.getByRole('button', { name: 'Save team runs' }).click();
  await expect.element(page.getByText('Settings saved.')).toBeVisible();
  await page.getByRole('tab', { name: 'Connections' }).click();
  await page.getByRole('button', { name: 'Use work as default' }).click();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  const notifications = target.querySelector('[aria-label="Notifications"]')!;
  expect(notifications.textContent).toContain('Settings saved.');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(notifications.textContent).toContain('Settings saved.');
  owner.resolve(Response.json({ user: { id: 'u2', displayName: 'Other' }, accounts: [] }));
  await vi.waitFor(() => expect(target.querySelector('[data-toast]')).toBeNull());
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('button', { name: 'Account: Other' })).toBeVisible();
  expect(target.querySelector('[data-toast]')).toBeNull();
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

it('shows freshness in the top bar for Runs, marks Stale on failed refresh, and omits it on Settings', async () => {
  let reads = 0;
  show('/runs', undefined, (url) => {
    if (url === '/api/runs?range=30d') return reads++ === 0 ? runsRead([]) : new Response(null, { status: 503 });
    return new Response(null, { status: 401 });
  });
  const header = page.getByRole('banner');
  await expect.element(header.getByText('Synced at', { exact: true })).toBeVisible();
  const time = target.querySelector('header time');
  expect(time?.getAttribute('title')).toMatch(/ UTC$/);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(header.getByText('Stale since', { exact: true })).toBeVisible();
  await railLink('Settings').click();
  await expect.element(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  expect(target.querySelector('header .freshness')).toBeNull();
});

it('opens and closes the command palette on Ctrl+K and the search button, and runs page, scope, and check-access commands', async () => {
  const checked: string[] = [];
  const uncheckedCatalog = { ...catalog, access: 'unchecked' };
  show('/settings/skills', undefined, (url, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [uncheckedCatalog, portal] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/access-checks') {
      const body = String(init?.body ?? '');
      checked.push(body);
      return Response.json({ items: body === '{}' ? [uncheckedCatalog, portal] : [catalog, portal] });
    }
    return new Response(null, { status: 401 });
  });
  await vi.waitFor(() => expect(checked).toEqual(['{}']));
  const dialog = page.getByRole('dialog', { name: 'Command palette' });
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(dialog).not.toBeInTheDocument();

  await page.getByRole('button', { name: /Go to a page or repository/ }).click();
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole('option', { name: 'contoso/web-portal' }).click();
  await expect.poll(scopeLabel).toBe('contoso/web-portal');

  await userEvent.keyboard('{Control>}k{/Control}');
  await dialog.getByRole('option', { name: 'Check access to contoso/catalog-api' }).click();
  await vi.waitFor(() => expect(checked).toEqual(['{}', '{"connectionId":"a"}']));

  await userEvent.keyboard('{Control>}k{/Control}');
  await dialog.getByRole('option', { name: 'Insights' }).click();
  await expect.poll(where).toBe('/insights?repo=rb');
});

it('advertises search scopes and resets the palette only on reopening or editing', async () => {
  show('/information');
  const trigger = page.getByRole('button', { name: 'Go to a page or repository', exact: true });
  await expect.element(trigger).toHaveAttribute('aria-keyshortcuts', 'Control+K Meta+K');
  await expect.element(trigger).toHaveAccessibleDescription(/pages.*runs.*repositories.*actions/i);
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Command palette' });
  const input = dialog.getByRole('combobox', { name: 'Go to a page or repository', exact: true });
  await expect.element(input).toHaveAccessibleDescription(/run:.*repo:.*>/);
  for (const [width, height, zoom] of [[1080, 720, 1], [1440, 900, 1], [616, 720, 1], [390, 844, 1], [320, 640, 1], [1080, 720, 2]] as const) {
    await page.viewport(width, height);
    target.style.zoom = String(zoom);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
    expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth);
  }
  target.style.zoom = '';
  await input.fill('> keyboard');
  await expect.element(dialog.getByRole('option', { name: 'Keyboard shortcuts' })).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveFocus();
  await trigger.click();
  await expect.element(input).toHaveValue('');
  await expect.element(dialog.getByRole('option', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
});

it('changes the shortcut mode from the signed-out footer and restores focus', async () => {
  show('/issues');
  const trigger = page.getByRole('button', { name: 'Keyboard shortcuts', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect.element(dialog.getByText('Open the command palette')).toBeVisible();
  expect(dialog.element().textContent).not.toMatch(/On this page|Choose repositories|New work item|Sync issues|Move between rows/);
  await dialog.getByRole('radio', { name: /^Require Alt/ }).click();
  expect(shortcuts.mode).toBe('modifier');
  await expect.element(dialog.getByText('Alt ?', { exact: true })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveFocus();
});

it('opens legacy shortcut links without requiring a settings account', async () => {
  show('/settings#keyboard-shortcuts');
  await expect.element(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
});

it('cancels pending chord destinations on shortcut policy, dialog and route changes', async () => {
  show('/information', undefined, connected());
  await expect.element(page.getByRole('heading', { name: 'Information', exact: true })).toBeVisible();
  const guide = page.getByRole('status').getByText('Go to a page', { exact: true });
  await userEvent.keyboard('g');
  await expect.element(guide).toBeVisible();
  shortcuts.set('modifier');
  await expect.element(guide).not.toBeInTheDocument();
  await userEvent.keyboard('{Alt>}i{/Alt}');
  expect(where()).toBe('/information');
  shortcuts.set('on');
  await userEvent.keyboard('g');
  await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();
  const shortcutsDialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect.element(shortcutsDialog).toBeVisible();
  await expect.element(guide).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  await expect.element(shortcutsDialog).not.toBeInTheDocument();
  await userEvent.keyboard('i');
  expect(where()).toBe('/information');
  await userEvent.keyboard('g');
  await railLink('Overview').click();
  await expect.element(guide).not.toBeInTheDocument();
  await userEvent.keyboard('i');
  expect(where()).toBe('/overview');
});

it('supports R, G then I, ?, palette typing isolation, Off mode, and Require Alt mode', async () => {
  show('/settings/skills', undefined, connected());
  await expect.poll(scopeLabel).toBe('All repositories');

  // R opens the scope picker.
  await userEvent.keyboard('r');
  await expect.element(picker()).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(picker()).not.toBeInTheDocument();

  // ? lists the shortcuts.
  await userEvent.keyboard('?');
  const shortcutsDialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect.element(shortcutsDialog).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(shortcutsDialog).not.toBeInTheDocument();

  // Typing in the palette doesn't navigate.
  await userEvent.keyboard('/');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect.element(palette).toBeVisible();
  await userEvent.keyboard('gi');
  expect(where()).toBe('/settings/skills');
  await userEvent.keyboard('{Escape}');
  await expect.element(palette).not.toBeInTheDocument();

  // G then I goes to Issues.
  const guide = page.getByRole('status').getByText('Go to a page', { exact: true });
  await userEvent.keyboard('g');
  await expect.element(guide).toBeVisible();
  expect(guide.element().closest('dialog')).toBeNull();
  expect(guide.element().parentElement?.textContent).toContain('Issues');
  await userEvent.keyboard('{Escape}i');
  await expect.element(guide).not.toBeInTheDocument();
  expect(where()).toBe('/settings/skills');
  await userEvent.keyboard('g');
  (page.getByRole('searchbox', { name: 'Search skills' }).element() as HTMLInputElement).focus();
  await expect.element(guide).not.toBeInTheDocument();
  (document.activeElement as HTMLElement).blur();
  await userEvent.keyboard('g');
  document.dispatchEvent(new CompositionEvent('compositionstart'));
  await expect.element(guide).not.toBeInTheDocument();
  await userEvent.keyboard('gi');
  await expect.poll(where).toBe('/issues');
  await expect.element(guide).not.toBeInTheDocument();

  // Turning single keys off still leaves Ctrl K.
  shortcuts.set('off');
  await userEvent.keyboard('gr');
  await expect.element(guide).not.toBeInTheDocument();
  await expect.element(picker()).not.toBeInTheDocument();
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(palette).toBeVisible();
  await userEvent.keyboard('{Escape}');

  // Requiring Alt ignores R alone, and opens on Alt+R.
  shortcuts.set('modifier');
  await userEvent.keyboard('{Alt>}g{/Alt}');
  await expect.element(guide).toBeVisible();
  expect(guide.element().parentElement?.textContent).toMatch(/Alt I|⌥I/);
  await expect.element(guide).not.toBeInTheDocument();
  await userEvent.keyboard('r');
  await expect.element(picker()).not.toBeInTheDocument();
  await userEvent.keyboard('{Alt>}r{/Alt}');
  await expect.element(picker()).toBeVisible();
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

  await unmount(app!);
  show('/settings/skills', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog, portal, third] });
    return new Response(null, { status: 503 });
  });
  await vi.waitFor(() => expect(footer()?.textContent).toContain('3 repositories'));
  expect(footer()?.textContent).not.toContain('Copilot');

  await unmount(app!);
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

it('keeps an issue draft on Escape, cancel or competing confirmation and returns focus on discard', async () => {
  show('/issues?new=1', undefined, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'test' });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url.endsWith('/issues/draft')) return Response.json({ title: 'Suggested', body: 'Details', labels: [] });
    return connected([catalog])(url);
  });
  const title = page.getByLabelText('Title', { exact: true });
  const discard = page.getByRole('main').getByRole('button', { name: 'Discard draft', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Discard draft?' });
  const keep = dialog.getByRole('button', { name: 'Keep editing' });
  await title.fill('Kept');
  await discard.click();
  await expect.element(keep).toHaveFocus();
  expect(dialog.element().textContent).toContain(catalog.name);
  await userEvent.keyboard('{Escape}');
  await expect.element(discard).toHaveFocus();
  await discard.click();
  await keep.click();
  await expect.element(discard).toHaveFocus();
  await expect.element(title).toHaveValue('Kept');

  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(title).toHaveValue('Suggested');
  await title.fill('Edited');
  const trigger = discard.element() as HTMLButtonElement;
  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  trigger.click();
  await page.getByRole('dialog', { name: 'Undo AI changes?' }).getByRole('button', { name: 'Discard changes' }).click();
  await expect.element(title).toHaveValue('Kept');
  await discard.click();
  await dialog.getByRole('button', { name: 'Discard draft', exact: true }).click();
  const open = page.getByRole('button', { name: 'New work item', exact: true });
  await expect.element(open).toHaveFocus();
  await open.click();
  await expect.element(title).toHaveValue('');
});

it('restores only the original issue draft, never an enhancement or a signed-out owner’s draft', async () => {
  const response = Promise.withResolvers<Response>();
  let owner = 'owner-a';
  let signal: AbortSignal | null | undefined;
  show('/issues?new=1', undefined, (url, init) => {
    if (url === '/api/me') return Response.json({ user: { id: owner, displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: ['bug'], hasMore: false });
    if (url.endsWith('/brainstorms/options')) return Response.json({
      availability: { available: false, reasonCode: 'COPILOT_REAUTH_REQUIRED' },
      accountId: null, models: [], available: 0, total: 3,
    });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issues/draft')) {
      signal = init?.signal;
      return response.promise;
    }
    if (url === '/api/auth/logout') {
      owner = 'owner-b';
      return new Response(null, { status: 204 });
    }
    return connected([catalog])(url);
  });
  const title = page.getByLabelText('Title', { exact: true });
  const body = page.getByLabelText('Description (Markdown)');
  const bug = page.getByRole('checkbox', { name: 'bug' });
  await title.fill('Unpublished change');
  await body.fill('Original description');
  await bug.click();
  await page.getByRole('button', { name: 'Brainstorm with AI' }).click();
  const setup = page.getByRole('main');
  await expect.poll(where).toContain('/issues/brainstorming');
  await expect.element(setup.getByRole('alert')).toMatchTextContent(/Copilot account/);
  await setup.getByRole('button', { name: 'Back to issues' }).click();
  await expect.element(title).toHaveValue('Unpublished change');
  await page.getByRole('button', { name: /Enhance with AI/ }).click();
  await vi.waitFor(() => expect(signal?.aborted).toBe(false));
  await railLink('Information').click();
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  response.resolve(Response.json({ title: 'Late', body: 'Late', labels: [] }));
  await railLink('Issues').click();
  await expect.element(title).toHaveValue('Unpublished change');
  await expect.element(body).toHaveValue('Original description');
  await expect.element(bug).toBeChecked();
  expect(JSON.stringify(history.state)).not.toMatch(/Unpublished|Original|receipt/i);
  await page.getByRole('button', { name: 'Account: Owner' }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.poll(where).toBe('/settings');
  await railLink('Issues').click();
  await page.getByRole('button', { name: /New work item/ }).click();
  await expect.element(title).toHaveValue('');
  await expect.element(body).toHaveValue('');
  await expect.element(bug).not.toBeChecked();
});

it.each(['the account menu', 'Settings'])('checks the leave guard before signing out from %s and prompts only once', async (source) => {
  const wire = editableSession('/settings');
  const signOut = async () => {
    if (source === 'Settings') await page.getByRole('tab', { name: 'Connections' }).click();
    else await page.getByRole('button', { name: 'Account: Owner' }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  };
  await (await factoryDevice()).fill('Unsaved host');
  await signOut();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  expect(reads(wire, '/api/auth/logout')).toBe(0);
  await expect.element(await factoryDevice()).toHaveValue('Unsaved host');
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  await signOut();
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect.element(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible();
  expect(reads(wire, '/api/auth/logout')).toBe(1);
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  expect(location.pathname + location.hash).toBe('/settings');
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

it('switches density on the live workspace and expands the rail from the palette', async () => {
  const reply = connected([catalog]);
  show('/information', undefined, (url) => url === '/api/me'
    ? Response.json({ user: { id: 'owner', displayName: 'Owner', avatarUrl: null }, accounts: [] }) : reply(url));
  const account = page.getByRole('button', { name: /^Account:/ });
  await account.click();
  const density = page.getByRole('combobox', { name: 'List density' });
  const shell = target.querySelector('.shell')!;
  await density.selectOptions('comfortable');
  expect(shell.getAttribute('data-density')).toBe('comfortable');
  await density.selectOptions('compact');
  expect(shell.getAttribute('data-density')).toBe('compact');
  await userEvent.keyboard('{Escape}');
  for (const state of [true, false]) {
    await userEvent.keyboard('{Control>}k{/Control}');
    await page.getByRole('combobox', { name: 'Go to a page or repository' }).fill('sidebar');
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => shell.classList.contains('collapsed')).toBe(state);
  }
  expect(location.pathname).toBe('/information');
});

it('keeps a long repository name inside 320 CSS px', async () => {
  await page.viewport(320, 640);
  const name = 'catalog'.repeat(9).slice(0, 60);
  show('/insights?repo=rl', undefined, connected([{ ...catalog, id: 'l', repoId: 'rl', name, repositoryUrl: `https://github.com/contoso/${name}` }]));
  await expect.poll(scopeLabel).toBe(`contoso/${name}`);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
  await page.elementLocator(target.querySelector('header [aria-haspopup="dialog"]')!).click();
  await expect.element(picker()).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
  const box = picker().element().getBoundingClientRect();
  expect(box.left).toBeGreaterThanOrEqual(0);
  expect(box.right).toBeLessThanOrEqual(320);
});

it('discovers and retires new decisions while hidden through the same summary timer', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let decisions = 0;
  const wire = show('/settings', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/run-pulse') return Response.json({ runs: [], repositories: [], uncheckedIds: ['other'], uncheckedCount: 1, summary: {
      runsInFlight: 2, needsYouRuns: decisions, needsYouHasDecision: decisions > 0,
      credits: { measured: null, unmeasuredSessions: 0 },
    } });
    return new Response(null, { status: 401 });
  });
  await vi.waitFor(() => expect(reads(wire, '/api/run-pulse')).toBe(1));
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  try {
    document.dispatchEvent(new Event('visibilitychange'));
    decisions = 2;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads(wire, '/api/run-pulse')).toBe(2);
    expect(reads(wire, '/api/runs?range=7d')).toBe(0);
    await expect.poll(() => document.title).toBe('(≥2) Settings · Software Factory');
    expect(document.head.querySelector('link[rel=icon][href^="data:image/svg+xml"]')).not.toBeNull();
    decisions = 0;
    await vi.advanceTimersByTimeAsync(30_000);
    await expect.poll(() => document.title).toBe('Settings · Software Factory');
    expect(reads(wire, '/api/run-pulse')).toBe(3);
  } finally { visibility.mockRestore(); hidden.mockRestore(); }
});

const busyShell = (needsYouRuns: number, measured: number, uncheckedCount = 0) => (url: string): Response => {
  if (url === '/api/connections') return Response.json({ items: [catalog, portal] });
  if (url === '/api/settings/skills?archived=false') return Response.json({ items: Array(20).fill({}), nextCursor: 'more' });
  if (url === '/api/settings/plugins?archived=false') return Response.json({
    items: [{ needsSecret: false }, { needsSecret: true }, { needsSecret: true }], nextCursor: 'more',
  });
  if (url === '/api/settings/mcp-servers?archived=false') return Response.json({ items: [{ name: 'm1' }], nextCursor: null });
  if (url === '/api/run-pulse') return Response.json({
    repositories: [], uncheckedIds: Array.from({ length: uncheckedCount }, (_, i) => `unchecked-${i}`), uncheckedCount, runs: [], summary: {
      runsInFlight: 3, needsYouRuns, needsYouHasDecision: true, credits: { measured, unmeasuredSessions: 1 },
    },
  });
  if (url.startsWith('/api/runs')) {
    return Response.json({
      days: 7, repositories: [], unchecked: [], runs: [],
      summary: {
        runsInFlight: 3, activeSessions: 1, needsYouRuns, needsYouHasDecision: true, oldestWaitAt: null,
        prsOpened: 2, prsMerged: 1, prsClosedUnmerged: 0,
        credits: { measured, unmeasuredSessions: 1, premiumRequests: 2 },
        medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
        dailyCredits: [], dailyRunsInFlight: [], models: [],
        friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
      },
    });
  }
  return new Response(null, { status: 401 });
};

it('keeps the phone header on two lines when its counts grow', async () => {
  const busy = busyShell(128, 1146.2, 1);
  show('/overview?repo=rb', undefined, (url) => url === '/api/me'
    ? Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] }) : busy(url));
  await expect.element(page.getByRole('button', { name: 'Account: Owner' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: '≥ 128 need you', exact: true })).toBeVisible();
  await page.viewport(360, 780);
  expect(target.querySelector('header')!.getBoundingClientRect().height).toBeLessThanOrEqual(84);
  await expect.element(page.getByRole('link', { name: '≥ 1,146.2 AI credits this week', exact: true })).toBeVisible();
});

it('shows top-bar needs-you and weekly credits pills plus rail counts, and clears scope when opening needs-you', async () => {
  show('/overview?repo=rb', undefined, busyShell(2, 46.2));
  const pill = page.getByRole('button', { name: '2 need you', exact: true });
  await expect.element(pill).toBeVisible();
  await expect.element(rail().getByRole('link', { name: /Plugins.*2\+ needing secret/ })).toBeVisible();
  await expect.element(pill).toHaveAttribute('data-decision', 'true');
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  await expect.poll(() => document.title).toBe('(2) Overview · Software Factory');
  const badge = 'link[rel=icon][href^="data:image/svg+xml"]';
  expect(document.head.querySelector(badge)).not.toBeNull();
  hidden.mockRestore();
  document.dispatchEvent(new Event('visibilitychange'));
  await expect.poll(() => document.title).toBe('Overview · Software Factory');
  expect(document.head.querySelector(badge)).toBeNull();
  const creditsLink = page.getByRole('link', { name: '≥ 46.2 AI credits this week', exact: true });
  const tooltipText = 'Estimated ≈ $0.46 USD (1 AI credit = $0.01)';
  await expect.element(creditsLink).toBeVisible();
  await expect.element(creditsLink).toHaveAttribute('href', '/insights?repo=rb');
  await expect.element(creditsLink).toHaveAccessibleDescription(tooltipText);
  (creditsLink.element() as HTMLElement).focus();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await expect.element(page.getByRole('tooltip')).toHaveTextContent(tooltipText);
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  expect(document.activeElement).toBe(creditsLink.element());
  (creditsLink.element() as HTMLElement).blur();
  await creditsLink.hover();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await page.getByRole('tooltip').hover();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  const details = page.getByRole('button', { name: 'Weekly credit details' });
  await details.click();
  const panel = page.getByRole('dialog', { name: 'Weekly credit details' });
  await expect.element(panel).toMatchTextContent(tooltipText);
  await expect.element(panel).toMatchTextContent('Unmeasured sessions: 1');
  await userEvent.keyboard('{Tab}');
  await expect.element(panel.getByRole('link', { name: 'Open Insights' })).toHaveFocus();
  await expect.element(panel.getByRole('link')).toHaveAttribute('href', '/insights?repo=rb');
  await details.click();
  await expect.element(panel).not.toBeInTheDocument();
  await details.click();
  (creditsLink.element() as HTMLElement).focus();
  await expect.element(panel).not.toBeInTheDocument();
  await expect.element(rail().getByText('2', { exact: true }).first()).toBeVisible();
  await expect.element(railLink('Skills 20+')).toBeVisible();
  await expect.element(railLink('MCP servers 1')).toBeVisible();
  await page.viewport(390, 844);
  expect(target.querySelector('header')!.getBoundingClientRect().height).toBeLessThanOrEqual(84);
  await pill.click();
  await expect.poll(where).toBe('/runs?needs=1');
  await expect.poll(scopeLabel).toBe('All repositories');
  await unmount(app!);

  // Action-only needs-you pill with unchecked repos, then calm in-flight muted rail count
  await page.viewport(1080, 720);
  show('/overview', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/run-pulse') return Response.json({ repositories: [], uncheckedIds: ['other'], uncheckedCount: 1, runs: [], summary: {
      runsInFlight: 1, needsYouRuns: 1, needsYouHasDecision: false, credits: { measured: null, unmeasuredSessions: 1 },
    } });
    if (url.startsWith('/api/runs')) {
      return Response.json({
        days: 7, repositories: [], unchecked: [{ id: 'ru', connectionId: 'cu', name: 'unchecked', provider: 'github' }], runs: [],
        summary: {
          runsInFlight: 1, activeSessions: 0, needsYouRuns: 1, needsYouHasDecision: false, oldestWaitAt: null,
          prsOpened: 0, prsMerged: 0, prsClosedUnmerged: 0,
          credits: { measured: null, unmeasuredSessions: 1, premiumRequests: null },
          medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
          dailyCredits: [], dailyRunsInFlight: [], models: [],
          friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
        },
      });
    }
    return new Response(null, { status: 401 });
  });
  await expect.element(page.getByRole('button', { name: '≥ 1 needs you', exact: true })).toHaveAttribute('data-decision', 'false');
  await expect.element(page.getByRole('link', { name: '— AI credits this week', exact: true })).toBeVisible();
  expect(target.querySelector('[role="tooltip"]')).toBeNull();
  await unmount(app!);

  show('/overview', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/run-pulse') return Response.json({ repositories: [], uncheckedIds: [], uncheckedCount: 0, runs: [], summary: {
      runsInFlight: 3, needsYouRuns: 0, needsYouHasDecision: false, credits: { measured: null, unmeasuredSessions: 0 },
    } });
    if (url.startsWith('/api/runs')) {
      return Response.json({
        days: 7, repositories: [], unchecked: [], runs: [],
        summary: {
          runsInFlight: 3, activeSessions: 1, needsYouRuns: 0, needsYouHasDecision: false, oldestWaitAt: null,
          prsOpened: 0, prsMerged: 0, prsClosedUnmerged: 0,
          credits: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
          medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
          dailyCredits: [], dailyRunsInFlight: [], models: [],
          friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
        },
      });
    }
    return new Response(null, { status: 401 });
  });
  await expect.element(rail().getByText('3', { exact: true })).toBeVisible();
});

it('refreshes the top bar avatar and repository scope immediately when signing in through Settings', async () => {
  let signedIn = false;
  show('/settings', undefined, (url, init?: RequestInit) => {
    if (url === '/api/setup/status') return Response.json({ state: 'claimed', pairingAvailable: false, paired: false, signInAvailable: true });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/authorization/flows' && init?.method === 'POST') {
      return Response.json({ flowId: 'f1', target: { purpose: 'portal' }, expiresAt: Date.now() + 60_000,
        browserInstructions: { url: 'https://github.com/login/device', userCode: 'ABCD-1234' } });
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
    if (/^\/api\/settings\/(skills|plugins|mcp-servers)\?archived=false$/.test(url)) return Response.json({ items: [], nextCursor: null });
    if (url.startsWith('/api/runs')) return new Response(null, { status: 404 });
    if (url === '/api/access-checks') return Response.json({ items: [catalog] });
    return new Response(null, { status: 404 });
  });
  await expect.element(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Sign in with GitHub', exact: true }).click();
  await page.getByRole('button', { name: 'Check approval', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Account: Alex Olariu', exact: true })).toBeVisible();
  await page.elementLocator(target.querySelector('header [aria-haspopup="dialog"]')!).click();
  await expect.element(picker().getByRole('button', { name: 'contoso/catalog-api · GitHub', exact: true })).toBeVisible();
});

it.each([['j', '/jobs'], ['k', '/settings/skills']] as const)('finishes G %s before moving a focused queue row', async (key, destination) => {
  show('/pull-requests', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url.includes('/pull-requests?')) return Response.json({
      freshness: 'current', fetchedAt: builtAt, nextCursor: null,
      items: [{ key: '84', title: 'Linked PR', url: 'https://github.com/contoso/catalog-api/pull/84',
        sourceBranch: 'change', targetBranch: 'main', state: 'active', draft: false, author: null, origin: 'factory', session: null }],
    });
    return new Response(null, { status: 401 });
  });
  const row = page.getByRole('button', { name: 'Linked PR' });
  await expect.element(row).toBeVisible();
  (row.element() as HTMLButtonElement).focus();
  await userEvent.keyboard(`g${key}`);
  await expect.poll(() => location.pathname).toBe(destination);
});

it('opens the newest pull request run with the keyboard and updates shortcut help for Files', async () => {
  const pullUrl = 'https://github.com/contoso/catalog-api/pull/84';
  const connection = {
    id: 'c1', repoId: 'r1', name: 'contoso/catalog-api', provider: 'github', host: 'github.com',
    repositoryUrl: 'https://github.com/contoso/catalog-api', accountLabel: 'owner', state: 'connected', access: 'checked',
  };
  const unavailable = { available: false, reasonCode: 'NOT_NEEDED' };
  const detail = {
    run: {
      runId: 'new:run', workItemKey: '42', title: 'Newest run detail',
      issueUrl: 'https://github.com/contoso/catalog-api/issues/42', state: 'completed', workMode: 'github_managed',
      pieceCounts: {}, liveSessions: 0, usage: { measured: null, unmeasuredSessions: 0 }, updatedAt: builtAt,
    },
    pull: null, planner: { model: 'model', reasoningEffort: null }, implementer: { model: 'model', reasoningEffort: null },
    reviewer: { model: 'model', reasoningEffort: null, sameFamily: false }, attention: null, plan: null, previousPlan: null,
    revisionsLeft: 0, pieces: [], sessions: [], activity: [], observedAt: null,
    actions: { approve: unavailable, requestChanges: unavailable, reject: unavailable, retryPlanning: unavailable, recheck: unavailable, stop: unavailable },
  };
  const wire = show('/pull-requests', undefined, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/connections') return Response.json({ items: [connection] });
    if (url === '/api/runs?range=10y') return Response.json({ runs: [
      { runId: 'old', connectionId: 'c1', pull: { number: 84, url: pullUrl }, createdAt: '2026-12-01', updatedAt: '2026-12-01' },
      { runId: 'new:run', connectionId: 'c1', pull: { number: 84, url: pullUrl }, createdAt: '2026-12-02', updatedAt: '2026-12-02' },
    ] });
    if (url === '/api/connections/c1/pull-requests?state=active') return Response.json({
      freshness: 'current', fetchedAt: builtAt, nextCursor: null,
      items: [{ key: '84', title: 'Linked PR', url: pullUrl, sourceBranch: 'change', targetBranch: 'main', state: 'active', draft: false, author: null, origin: 'factory', session: null }],
    });
    if (url === '/api/runs/new%3Arun') return Response.json(detail);
    return new Response(null, { status: 404 });
  });
  const link = page.getByRole('link', { name: 'Open run for PR contoso/catalog-api#84' });
  await expect.element(link).toHaveAttribute('href', '/runs/new%3Arun');
  (link.element() as HTMLAnchorElement).focus();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('heading', { name: /Newest run detail/ })).toBeVisible();
  expect(location.pathname).toBe('/runs/new%3Arun');
  expect(reads(wire, '/api/runs/new%3Arun')).toBe(1);
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await page.getByRole('tab', { name: 'Files' }).click();
  await userEvent.keyboard('?');
  await expect.element(dialog).toBeVisible();
  expect(dialog.element().textContent).toContain('Previous or next changed file');
  await userEvent.keyboard('{Escape}');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await userEvent.keyboard('?');
  await expect.element(dialog).toBeVisible();
  expect(dialog.element().textContent).not.toContain('Previous or next changed file');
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
  await unmount(app!);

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
    const el = target.querySelector('form.team-runs');
    expect(el).not.toBeNull();
    return el!;
  });
  await page.elementLocator(form.querySelector('button[type="submit"]')!).click();
  await expect.element(page.getByText('Settings saved.')).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss notification: Settings saved.' }).click();
  await expect.element(page.getByText('Settings saved.')).not.toBeInTheDocument();
});

it('handles non-Escape on credits tooltip, blurred narrow rail back, and signed-out summary timer', async () => {
  // Narrow-window rail closes on Back without moving focus to Menu when focus was blurred outside #rail
  await page.viewport(700, 720);
  show('/insights?repo=ra', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/catalog-api');
  await choose('contoso/web-portal · GitHub');
  await expect.poll(where).toBe('/insights?repo=rb');
  const menu = page.getByRole('button', { name: 'Menu', includeHidden: true });
  const overview = page.getByRole('link', { name: 'Overview', includeHidden: true });
  await menu.click();
  await expect.element(overview).toHaveFocus();
  (document.activeElement as HTMLElement).blur();
  history.back();
  await expect.poll(where).toBe('/insights?repo=ra');
  await expect.element(overview).not.toBeVisible();
  expect(document.activeElement).not.toBe(menu.element());
  await unmount(app!);
  await page.viewport(1080, 720);

  // Credits tooltip ignores non-Escape keydowns.
  show('/settings/skills', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [catalog] });
    if (url === '/api/run-pulse') return Response.json({ repositories: [], uncheckedIds: [], uncheckedCount: 0, runs: [], summary: {
      runsInFlight: 0, needsYouRuns: 0, needsYouHasDecision: false, credits: { measured: 10, unmeasuredSessions: 0 },
    } });
    return new Response(null, { status: 401 });
  });
  const creditsLink = page.getByRole('link', { name: '10 AI credits this week', exact: true });
  await expect.element(creditsLink).toBeVisible();
  (creditsLink.element() as HTMLElement).focus();
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await userEvent.keyboard('a');
  await expect.element(page.getByRole('tooltip')).toBeVisible();
  await unmount(app!);

  // Signed-out summary polling timer skips fetch when connections is null
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const wire = show('/overview');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reads(wire, '/api/run-pulse')).toBe(0);
});

it('handles malformed or failing session, summary, skills, MCP, access-check, and post-unmount responses', async () => {
  // Malformed /api/connections payload and rejecting /api/copilot/accounts
  show('/overview', undefined, (url) => {
    if (url === '/api/connections') return Response.json({});
    if (url === '/api/copilot/accounts') return Promise.reject(new Error('network'));
    return new Response(null, { status: 401 });
  });
  await expect.element(page.getByText('Credits unavailable', { exact: true })).toBeVisible();
  await unmount(app!);

  // Rejecting summary and catalog reads, non-array background & manual access checks, and manual check 503/401
  const uncheckedCatalog = { ...catalog, access: 'unchecked' };
  let accessCall = 0;
  show('/insights', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [uncheckedCatalog] });
    if (url === '/api/run-pulse' || url === '/api/settings/skills?archived=false' || url === '/api/settings/mcp-servers?archived=false') {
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
  await page.elementLocator(target.querySelector('header [aria-haspopup="dialog"]')!).click();
  const check = picker().getByRole('button', { name: 'Check access to contoso/catalog-api', exact: true });
  await check.click();
  await vi.waitFor(() => expect(accessCall).toBe(2));
  await check.click();
  await vi.waitFor(() => expect(accessCall).toBe(3));
  await check.click();
  await vi.waitFor(() => expect(accessCall).toBe(4));
  await unmount(app!);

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
  await unmount(app!);
  app = undefined;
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
  await unmount(app!);
  app = undefined;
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

it('stays idle on Information without repositories', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const wire = show('/information', undefined, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Test User', avatarUrl: null }, accounts: [] });
    if (url === '/api/connections' || url === '/api/copilot/accounts') return Response.json({ items: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    return new Response(null, { status: 401 });
  });
  await vi.waitFor(() => expect(current()).toEqual(['Information']));
  await vi.advanceTimersByTimeAsync(60_000);
  const expected = ['/api/build', '/api/auth/csrf', '/api/me', '/api/connections', '/api/copilot/accounts', '/api/updates'];
  expect(wire.mock.calls.map(([url]) => url).filter((url) => !expected.includes(url))).toEqual([]);
});

const releaseOf = (version: string) => `https://github.com/arolariu/software-factory/releases/tag/v${version}`;
const newer = { kind: 'container', current: '0.3.1', latest: '0.4.0', available: true, releaseUrl: releaseOf('0.4.0'), command: null, checkedAt: builtAt };
const upToDate = { ...newer, latest: '0.3.1', available: false, releaseUrl: null };

it('asks for an update check from the command palette, and shows what it found', async () => {
  let found: object = upToDate;
  const wire = show('/information', undefined, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Test User', avatarUrl: null }, accounts: [] });
    if (url === '/api/connections' || url === '/api/copilot/accounts') return Response.json({ items: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/updates') return Response.json(upToDate);
    if (url === '/api/updates/check') return Response.json(found);
    return new Response(null, { status: 401 });
  });
  await expect.poll(() => reads(wire, '/api/updates')).toBe(1);
  const check = async () => {
    await userEvent.keyboard('{Control>}k{/Control}');
    await page.getByRole('dialog', { name: 'Command palette' }).getByRole('option', { name: 'Check for updates' }).click();
  };
  await check();
  await expect.element(page.getByText('Up to date (0.3.1).')).toBeVisible();
  expect(page.getByText('Version 0.4.0 is available. You have 0.3.1.').elements()).toEqual([]);

  found = newer;
  await check();
  await expect.element(page.getByText('Version 0.4.0 is available.', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Version 0.4.0 is available. You have 0.3.1.')).toBeVisible();
  await expect.element(page.getByRole('link', { name: "What's new" })).toHaveAttribute('href', releaseOf('0.4.0'));
  expect(reads(wire, '/api/updates/check')).toBe(2);

  found = { ...upToDate, latest: null, checkedAt: null };
  await check();
  await expect.element(page.getByText('Could not check for updates. Try again later.')).toBeVisible();
});

it('says so when the check cannot be made', async () => {
  show('/information', undefined, (url) => {
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Test User', avatarUrl: null }, accounts: [] });
    if (url === '/api/connections' || url === '/api/copilot/accounts') return Response.json({ items: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/updates/check') return Response.json({ code: 'INTERNAL_ERROR' }, { status: 500 });
    return new Response(null, { status: 401 });
  });
  await userEvent.keyboard('{Control>}k{/Control}');
  await page.getByRole('dialog', { name: 'Command palette' }).getByRole('option', { name: 'Check for updates' }).click();
  await expect.element(page.getByText('Could not check for updates. Try again later.')).toBeVisible();
});

it('has no update banner and no update check before the owner has signed in', async () => {
  const wire = show('/information');
  await expect.element(rail()).toBeVisible();
  await userEvent.keyboard('{Control>}k{/Control}');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect.element(palette).toBeVisible();
  await expect.element(palette.getByRole('option', { name: 'Check for updates' })).not.toBeInTheDocument();
  expect(reads(wire, '/api/updates')).toBe(0);
});

const openInApp = (href: string) => ({ v: 1, type: 'open', data: { href } });

it('opens what the app asks for in this window, and asks first if that would lose an edit', async () => {
  // The first one was chosen before the portal had started.
  const desktop = fakeDesktop('windows', openInApp('/settings'));
  editableSession('/overview');
  const device = await factoryDevice();
  const unsaved = () => (JSON.parse(desktop.drafts!()) as { data: unknown }).data;
  expect(unsaved()).toEqual({ unsaved: false });
  await device.fill('Unsaved host');
  expect(unsaved()).toEqual({ unsaved: true });
  desktop.receive(openInApp('/insights?repo=ra'));
  await page.getByRole('button', { name: 'Keep editing' }).click();
  expect(where()).toBe('/settings');
  await expect.element(device).toHaveValue('Unsaved host');
  desktop.receive(openInApp('/insights?repo=ra'));
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect.poll(where).toBe('/insights?repo=ra');
  expect(current()).toEqual(['Insights']);
  history.back();
  await expect.poll(where).toBe('/settings');
  await unmount(app!);
  app = undefined;
  desktop.receive(openInApp('/jobs'));
  expect(where()).toBe('/settings');
});

it.each([['Command palette', 'Control'], ['Keyboard shortcuts', 'Shift']])('closes the %s when the app opens a page', async (name, modifier) => {
  const desktop = fakeDesktop('windows');
  show('/overview');
  await userEvent.keyboard(modifier === 'Control' ? '{Control>}k{/Control}' : '{Shift>}?{/Shift}');
  const dialog = page.getByRole('dialog', { name });
  await expect.element(dialog).toBeVisible();
  desktop.receive(openInApp('/jobs'));
  await expect.poll(where).toBe('/jobs');
  await expect.element(dialog).not.toBeInTheDocument();
});

it.each<[string, () => unknown]>([
  ['question', () => railLink('Issues').click()],
  ['list of drafts', () => press({ key: 'F5' })],
])('opens a page from the app in place of an open %s', async (_name, openDialog) => {
  const desktop = fakeDesktop('windows');
  editableSession('/settings');
  await (await factoryDevice()).fill('Unsaved host');
  await openDialog();
  await expect.element(page.getByRole('dialog')).toBeVisible();
  desktop.receive(openInApp('/insights?repo=ra'));
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect.poll(where).toBe('/insights?repo=ra');
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
});

it('says at once when the server of the app stops, and when it is back', async () => {
  const desktop = fakeDesktop('windows');
  let isUp = true;
  show('/overview', undefined, (url) => url === '/healthz'
    ? isUp ? Response.json({ status: 'ok' }) : new Response(null, { status: 503 }) : connected()(url));
  await expect.element(page.getByRole('heading', { level: 1 })).toBeVisible();
  const notice = page.getByText(/restarting or unavailable/i);
  await expect.element(notice).not.toBeInTheDocument();
  isUp = false;
  desktop.receive({ v: 1, type: 'server', data: {} });
  await expect.element(notice).toBeVisible();
  isUp = true;
  desktop.receive({ v: 1, type: 'server', data: {} });
  await expect.element(notice).not.toBeInTheDocument();
});

// Kit takes a moment to load a page, and a later navigation takes its place.
function slowRouter(loaded: Promise<void>) {
  const { router } = testRouter();
  const { goto } = router;
  let latest = {};
  router.goto = async (url, options) => {
    const mine = latest = {};
    if (!options.shallow) await loaded;
    if (mine === latest) await goto(url, options);
  };
  return router;
}

it.each([true, false])('leads to the settings of the app only in the app: %s', async (inApp) => {
  if (inApp) fakeDesktop('windows');
  show('/overview', undefined, (url) => url === '/api/me'
    ? Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] }) : connected()(url));
  await page.getByRole('button', { name: 'Account: Owner' }).click();
  await expect.element(page.getByRole('link', { name: 'Agentic Runs', exact: true })).toBeVisible();
  expect(page.getByRole('link', { name: 'Desktop', exact: true }).query()?.getAttribute('href') ?? null).toBe(inApp ? '/settings#desktop' : null);
});

/** Presses a key, and says whether the page kept it from the web view. */
const press = (init: KeyboardEventInit) =>
  !document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
/** Counts reloads and keeps this document alive. */
function countReloads() {
  const reloads = vi.fn();
  const stop = new AbortController();
  window.navigation!.addEventListener('navigate', (event) => {
    if (event.navigationType !== 'reload') return;
    event.preventDefault();
    reloads();
  }, { signal: stop.signal });
  onTestFinished(() => stop.abort());
  return reloads;
}

it('leaves going back, reloading and zooming to a browser', async () => {
  show('/settings');
  await expect.element(rail()).toBeVisible();
  for (const name of ['Back', 'Forward', 'Reload']) await expect.element(page.getByRole('button', { name, exact: true })).not.toBeInTheDocument();
  expect(press({ key: 'r', ctrlKey: true })).toBe(false);
  expect(window.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, ctrlKey: true, cancelable: true }))).toBe(true);
});

it('reloads in the app, but shows drafts first', async () => {
  fakeDesktop('windows');
  const reloads = countReloads();
  editableSession('/issues?repo=ra&new=1');
  const title = page.getByLabelText('Title', { exact: true });
  await expect.element(title).toBeVisible();
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  expect(reloads).toHaveBeenCalledOnce();
  expect(press({ key: 'F5' })).toBe(true);
  expect(reloads).toHaveBeenCalledTimes(2);
  // Holding the key isn't asking again.
  expect(press({ key: 'F5', repeat: true })).toBe(true);
  expect(reloads).toHaveBeenCalledTimes(2);

  await title.fill('Unpublished change');
  expect(press({ key: 'r', ctrlKey: true })).toBe(true);
  const dialog = page.getByRole('dialog', { name: 'Review drafts' });
  await dialog.getByRole('button', { name: 'Stay' }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(reloads).toHaveBeenCalledTimes(2);
  press({ key: 'r', ctrlKey: true });
  await dialog.getByRole('button', { name: 'Reload and lose drafts' }).click();
  expect(reloads).toHaveBeenCalledTimes(3);
});

it('goes back and forward in the app, with keys, buttons and the menu', async () => {
  const desktop = fakeDesktop('linux');
  editableSession('/overview');
  await railLink('Settings').click();
  await expect.poll(where).toBe('/settings');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect.poll(where).toBe('/overview');
  expect(press({ key: 'ArrowRight', altKey: true })).toBe(true);
  await expect.poll(where).toBe('/settings');
  desktop.receive({ v: 1, type: 'command', data: { name: 'back' } });
  await expect.poll(where).toBe('/overview');
  await page.getByRole('button', { name: 'Forward', exact: true }).click();
  await expect.poll(where).toBe('/settings');
});

it('zooms and quits in the app', async () => {
  fakeDesktop('windows');
  const sent: unknown[] = [];
  let percent = 100;
  show('/settings', undefined, (url, init) => {
    if (url !== '/__factory_desktop_window') return signedOut(url);
    const { type, data } = JSON.parse(String(init?.body)) as { type: string; data: object };
    sent.push([type, data]);
    percent += 10;
    return Response.json(type === 'zoom' ? { v: 1, type: 'zoomed', data: { percent } } : { v: 1, type: 'done', data: {} });
  });
  await expect.element(rail()).toBeVisible();
  expect(press({ key: '+', ctrlKey: true })).toBe(true);
  await expect.element(page.getByText('Zoom 110%')).toBeVisible();
  // A touchpad sends many small steps where a wheel sends one.
  const wheel = (deltaY: number) => window.dispatchEvent(new WheelEvent('wheel', { deltaY, ctrlKey: true, cancelable: true }));
  for (let step = 0; step < 10; step++) expect(wheel(6)).toBe(false);
  await expect.element(page.getByText('Zoom 120%')).toBeVisible();
  await expect.element(page.getByText('Zoom 110%')).not.toBeInTheDocument();
  expect(window.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, cancelable: true }))).toBe(true);
  expect(sent).toEqual([['zoom', { step: 'in' }], ['zoom', { step: 'out' }]]);

  await userEvent.keyboard('{Control>}k{/Control}');
  await page.getByRole('combobox').fill('quit');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => sent.at(-1)).toEqual(['quit', {}]);
});

it.each(['linux', 'macos'] as const)('finds text on the page on %s', async (platform) => {
  const desktop = fakeDesktop(platform);
  show('/settings');
  await expect.element(rail()).toBeVisible();
  if (platform === 'linux') expect(press({ key: 'f', ctrlKey: true })).toBe(true);
  else desktop.receive({ v: 1, type: 'command', data: { name: 'find' } });
  const field = page.getByRole('searchbox', { name: 'Find on this page' });
  await expect.element(field).toHaveFocus();
  await field.fill('settings');
  await expect.element(page.getByText(/^1 of \d+$/)).toBeVisible();
  (document.activeElement as HTMLElement).blur();
  desktop.receive({ v: 1, type: 'command', data: { name: 'find' } });
  await expect.element(field).toHaveFocus();
  await page.getByRole('search').getByRole('button', { name: 'Close' }).click();
  await expect.element(field).not.toBeInTheDocument();
});

it('finds nothing while a dialog is open, and starts from the palette', async () => {
  const desktop = fakeDesktop('linux');
  show('/settings');
  await expect.element(rail()).toBeVisible();
  const field = page.getByRole('searchbox', { name: 'Find on this page' });
  const find = () => { desktop.receive({ v: 1, type: 'command', data: { name: 'find' } }); };
  // From then on it's loaded, so it could open at once.
  find();
  await page.getByRole('search').getByRole('button', { name: 'Close' }).click();
  await expect.element(field).not.toBeInTheDocument();
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(page.getByRole('combobox')).toHaveFocus();
  find();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(document.querySelector('.find')).toBeNull();
  await page.getByRole('combobox').fill('find on this page');
  await userEvent.keyboard('{Enter}');
  await expect.element(field).toHaveFocus();
});

it('says where a file went, and shows it there', async () => {
  const desktop = fakeDesktop('windows');
  const sent: unknown[] = [];
  let answer = () => Response.json({ v: 1, type: 'done', data: {} });
  show('/overview', undefined, (url, init) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/desktop/reveal') { sent.push(JSON.parse(String(init?.body))); return answer(); }
    return connected()(url);
  });
  const saved = (id: string, name: string) => desktop.receive({ v: 1, type: 'saved', data: { id, name, folder: 'Downloads' } });
  await expect.element(page.getByRole('heading', { level: 1 })).toBeVisible();
  saved('file-7', 'insights.csv');
  await expect.element(page.getByText('insights.csv saved to Downloads')).toBeVisible();
  await page.getByRole('button', { name: 'Show in Explorer' }).click();
  await expect.poll(() => sent).toEqual([{ target: 'saved', id: 'file-7' }]);

  answer = () => Response.json({ code: 'NOT_FOUND' }, { status: 404 });
  saved('file-8', 'moved.csv');
  await page.getByRole('button', { name: 'Show in Explorer' }).click();
  await expect.element(page.getByText('Could not show moved.csv in Explorer.')).toBeVisible();

  desktop.receive({ v: 1, type: 'saveFailed', data: { name: 'big.csv' } });
  await expect.element(page.getByText('big.csv could not be saved.')).toBeVisible();
});

it('opens a list from the app for all repositories, whichever one is chosen', async () => {
  const desktop = fakeDesktop('windows');
  show('/insights?repo=rb', undefined, connected());
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  desktop.receive(openInApp('/overview?repo=*'));
  await expect.poll(where).toBe('/overview');
  await expect.poll(scopeLabel).toBe('All repositories');
});

it('opens what the app asked for before the start, although the shell records the scope meanwhile', async () => {
  const loaded = Promise.withResolvers<void>();
  fakeDesktop('linux', openInApp('/settings'));
  show('/overview?repo=rb', undefined, connected(), () => slowRouter(loaded.promise));
  await expect.poll(scopeLabel).toBe('contoso/web-portal');
  loaded.resolve();
  await expect.poll(where).toBe('/settings');
});

// The session ends while the owner writes, so the text exists only on this page.
async function refusedWorkItem() {
  let expired = false;
  show('/issues?repo=ra&new=1', undefined, (url, init) => {
    if (expired) return new Response(null, { status: 401 });
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (url === '/api/access-checks') return Response.json({ items: [catalog] });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    return connected([catalog])(url, init);
  });
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Not sent yet');
  expired = true;
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Copy unsaved text' })).toBeVisible();
  return title;
}

it('asks in the app before sign-in takes the place of unsent text', async () => {
  const desktop = fakeDesktop('macos');
  const title = await refusedWorkItem();
  await expect.element(page.getByRole('link', { name: 'Open sign-in', exact: true })).toHaveAttribute('href', '/settings');
  desktop.receive(openInApp('/settings'));
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(title).toHaveValue('Not sent yet');
  await expect.element(page.getByRole('button', { name: 'Copy unsaved text' })).toBeVisible();
});

it('leaves sign-in to a new tab in a browser, and asks nothing', async () => {
  await refusedWorkItem();
  await expect.element(page.getByRole('link', { name: 'Open sign-in in a new tab', exact: true })).toHaveAttribute('target', '_blank');
  await railLink('Settings').click();
  await expect.poll(where).toBe('/settings');
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
});
