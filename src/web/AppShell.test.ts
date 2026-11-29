import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import AppShell from './AppShell.svelte';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;
let originalUrl: string;
let originalTitle: string;
const revision = 'c'.repeat(40);
const builtAt = '2026-11-26T22:00:00.000Z';
const runUrl = 'https://github.com/arolariu/software-factory/actions/runs/13/attempts/2';
type Reply = (url: string) => Response | Promise<Response>;
const signedOut: Reply = () => new Response(null, { status: 401 });

beforeEach(async () => {
  originalUrl = location.href;
  originalTitle = document.title;
  sessionStorage.removeItem('factory.last-workbench');
  await page.viewport(1080, 720);
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  history.replaceState(null, '', originalUrl);
  document.title = originalTitle;
  sessionStorage.removeItem('factory.last-workbench');
  target.remove();
});

function show(path: string, build = Response.json({ revision: null, builtAt: null, runUrl: null }), reply = signedOut) {
  history.replaceState(null, '', path);
  const wire = vi.fn(async (url: string) => url === '/api/build' ? build : reply(url));
  vi.stubGlobal('fetch', wire);
  app = mount(AppShell, { target });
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
    .toEqual(['Overview', 'Runs', 'Issues', 'Pull requests', 'Insights', 'Skills', 'MCP servers', 'Settings']);
  expect(rail().element().textContent?.replace(/\s+/g, ' ').trim())
    .toBe('Overview Runs Issues Pull requests Insights Factory Skills MCP servers Settings');
});

it.each([
  ['/', 'Issues', 'Issues'],
  ['/connections/r.1/pull-requests?state=active', 'Pull requests', 'Pull requests'],
  ['/connections/r.1/runs', 'Runs', 'Active runs'],
  ['/active-sessions', 'Runs', 'Active Sessions'],
  ['/statistics', 'Insights', 'Statistics'],
  ['/setup', 'Settings', 'Settings'],
  ['/settings/copilot', 'Settings', 'Settings'],
  ['/overview', 'Overview', 'Overview'],
  ['/settings/skills', 'Skills', 'Skills'],
  ['/settings/mcp-servers', 'MCP servers', 'MCP servers'],
  ['/nowhere', null, 'Page not found'],
] as const)('marks the rail entry for %s, and titles the page and the document', async (path, entry, title) => {
  show(path);
  await expect.element(rail()).toBeVisible();
  expect(current()).toEqual(entry ? [entry] : []);
  await expect.poll(() => page.getByRole('heading', { level: 1 }).elements().map((heading) => heading.textContent)).toEqual([title]);
  await expect.poll(() => document.title).toBe(`${title} · Software Factory`);
});

it('moves between pages without reloading', async () => {
  const wire = show('/active-sessions');
  await expect.element(page.getByRole('heading', { name: 'Active Sessions', exact: true })).toBeVisible();
  expect(document.activeElement).not.toBe(main());
  await railLink('Insights').click();
  await expect.element(page.getByRole('heading', { name: 'Statistics', exact: true })).toBeVisible();
  expect(location.pathname).toBe('/statistics');
  expect(current()).toEqual(['Insights']);
  expect(document.title).toBe('Statistics · Software Factory');
  expect(document.activeElement).toBe(main());
  history.back();
  await expect.element(page.getByRole('heading', { name: 'Active Sessions', exact: true })).toBeVisible();
  expect(location.pathname).toBe('/active-sessions');
  expect(current()).toEqual(['Runs']);
  expect(reads(wire, '/api/build')).toBe(1);
});

it("follows the workbench's own view links", async () => {
  const repo = { id: 'r.1', name: 'Factory', provider: 'github', state: 'connected' };
  const wire = show('/connections/r.1/issues?state=open', undefined, (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (/^\/api\/connections\/r\.1\/runs\?/.test(url)) return Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 });
    return Response.json({ items: [], fetchedAt: builtAt, freshness: 'current', nextCursor: null });
  });
  await expect.element(railLink('Issues')).toHaveAttribute('aria-current', 'page');
  await page.getByRole('link', { name: 'Active PRs' }).click();
  await expect.element(railLink('Pull requests')).toHaveAttribute('aria-current', 'page');
  expect(current()).toEqual(['Pull requests']);
  expect(`${location.pathname}${location.search}`).toBe('/connections/r.1/pull-requests?state=active');
  expect(document.title).toBe('Pull requests · Software Factory');
  expect(reads(wire, '/api/connections')).toBe(1);
});

it.each([
  ['/overview', 'Overview', "The Overview isn't here yet",
    "It will show what needs you, what's moving and what it cost, once runs are tracked across repositories. Until then, Runs lists the sessions that need you, and Insights shows outcomes and credits.",
    [['Runs', '/active-sessions'], ['Insights', '/statistics']]],
  ['/settings/skills', 'Skills', "Skills aren't available yet",
    "The skill store, where you'll keep the skills that runs on your own compute receive, isn't on this instance yet.",
    [['Settings', '/settings']]],
  ['/settings/mcp-servers', 'MCP servers', "MCP servers aren't available yet",
    "The MCP server store, where you'll keep the tool servers that runs on your own compute receive, isn't on this instance yet.",
    [['Settings', '/settings']]],
  ['/nowhere', 'Page not found', "There's no page at this address", 'Check the link, or choose a page from the rail.',
    [['Issues', '/']]],
] as const)('shows the placeholders and the missing page (%s)', async (path, title, heading, text, links) => {
  show(path);
  const workspace = page.getByRole('main');
  await expect.element(workspace.getByRole('heading', { level: 1 })).toHaveTextContent(title);
  await expect.element(workspace.getByText(heading, { exact: true })).toBeVisible();
  await expect.element(workspace.getByText(text, { exact: true })).toBeVisible();
  expect(workspace.getByRole('link').elements().map((link) => [link.textContent?.trim(), link.getAttribute('href')])).toEqual(links);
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
  expect(location.pathname).toBe('/statistics');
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
  ];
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
  }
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
  await vi.waitFor(() => expect(main()?.textContent).toContain('Signed out. Use Settings to sign in.'));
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
