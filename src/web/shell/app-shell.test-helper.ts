import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, vi } from 'vitest';
import { page } from 'vitest/browser';
import Portal from '../routes/Portal.test-helper.svelte';
import { shortcuts, shortcutStorageKey } from './ui/preferences.svelte.js';

export const revision = 'c'.repeat(40);

export const builtAt = '2026-11-26T22:00:00.000Z';

export const runUrl = 'https://github.com/arolariu/software-factory/actions/runs/13/attempts/2';

export type Reply = (url: string, init?: RequestInit) => Response | Promise<Response>;

export const signedOut: Reply = () => new Response(null, { status: 401 });

export const rail = () => page.getByRole('navigation', { name: 'Factory' });

export const railLink = (name: string) => rail().getByRole('link', { name, exact: true });

export const current = () => rail().getByRole('link').elements()
  .filter((link) => link.getAttribute('aria-current') === 'page').map((link) => link.textContent?.trim());

export const catalog = {
  id: 'a', repoId: 'ra', name: 'catalog-api', provider: 'github', host: 'github.com',
  repositoryUrl: 'https://github.com/contoso/catalog-api', accountLabel: 'me', state: 'connected', access: 'checked',
};

export const portal = { ...catalog, id: 'b:1', repoId: 'rb', name: 'web-portal', repositoryUrl: 'https://github.com/contoso/web-portal' };

// Signed in with these connections, each with an empty repository list; the reports stay signed out.
export const connected = (items: object[] = [catalog, portal]): Reply => (url) => {
  if (url === '/api/connections') return Response.json({ items });
  if (/^\/api\/connections\/[^/]+\/runs\?/.test(url)) return Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 });
  if (url.startsWith('/api/connections/')) return Response.json({ items: [], fetchedAt: builtAt, freshness: 'current', nextCursor: null });
  return new Response(null, { status: 401 });
};

export const where = () => `${location.pathname}${location.search}`;

export const picker = () => page.getByRole('dialog', { name: 'Repository scope' });

export function useShellFixture() {
  let target: HTMLDivElement;
  let app: ReturnType<typeof mount> | undefined;
  let originalUrl: string;
  let originalTitle: string;

  async function resetViewport() {
    if (window.innerWidth !== 1080 || window.innerHeight !== 720) await page.viewport(1080, 720);
  }

  function mountShell() {
    app = mount(Portal, { target });
  }

  async function unmountShell() {
    if (app) await unmount(app);
    app = undefined;
  }

  beforeEach(async () => {
    originalUrl = location.href;
    originalTitle = document.title;
    sessionStorage.removeItem('factory.last-workbench');
    sessionStorage.removeItem('factory.scope');
    shortcuts.set('on');
    localStorage.removeItem(shortcutStorageKey);
    await resetViewport();
    target = document.createElement('div');
    document.body.append(target);
  });

  afterEach(async () => {
    await unmountShell();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    history.replaceState(null, '', originalUrl);
    document.title = originalTitle;
    sessionStorage.removeItem('factory.last-workbench');
    sessionStorage.removeItem('factory.scope');
    shortcuts.set('on');
    localStorage.removeItem(shortcutStorageKey);
    target.remove();
    await resetViewport();
  });

  function show(path: string, build = Response.json({ revision: null, builtAt: null, runUrl: null }), reply = signedOut) {
    history.replaceState(null, '', path);
    const wire = vi.fn(async (url: string, init?: RequestInit) => url === '/api/build' ? build : reply(url, init));
    vi.stubGlobal('fetch', wire);
    mountShell();
    return wire;
  }

  const footer = () => target.querySelector('#rail footer');

  const main = () => target.querySelector('main');

  const reads = (wire: ReturnType<typeof show>, url: string) => wire.mock.calls.filter(([called]) => called === url).length;

  const scopeLabel = () => target.querySelector('header [aria-haspopup="dialog"]')?.textContent?.trim();

  async function choose(name: string) {
    await page.elementLocator(target.querySelector('header [aria-haspopup="dialog"]')!).click();
    await picker().getByRole('button', { name, exact: true }).click();
  }

  return { get target() { return target; }, show, mountShell, unmountShell, footer, main, reads, scopeLabel, choose };
}
