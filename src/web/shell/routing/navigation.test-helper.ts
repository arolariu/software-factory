import { fromStore, writable } from 'svelte/store';
import type { createDrafts, PortalEntry } from '../context.js';
import { createNavigation as bindNavigation, type PortalRouter } from './navigation.svelte.js';
import { routeOf } from './routes.js';

/** Stand in for Kit's history events when mounting the shell outside the application. */
export function testRouter() {
  const index = () => window.navigation?.currentEntry?.index ?? history.state?.factoryPosition;
  let position: number = index() ?? 0;
  const scroll = new Map<number, number>();
  const current = writable({ url: new URL(location.href), state: history.state as PortalEntry | null });
  const value = fromStore(current);
  let notify: (from: URL, pop: boolean) => void = () => {};

  function sync(fallback = position + 1) {
    if (index() === undefined) history.replaceState({ ...history.state, factoryPosition: fallback }, '');
    position = index();
    current.set({ url: new URL(location.href), state: history.state });
  }
  sync(position);
  const router: PortalRouter = {
    get url() { return value.current.url; },
    get state() { return value.current.state; },
    get route() { return routeOf(value.current.url); },
    loading: false,
    reload() { location.reload(); },
    async goto(next, { replace, state }) {
      const from = value.current.url;
      if (!replace) scroll.set(position, scrollY);
      history[replace ? 'replaceState' : 'pushState'](state, '', next);
      sync(replace ? position : position + 1);
      notify(from, false);
    },
    listen(before, after) {
      notify = after;
      const controller = new AbortController();
      const { signal } = controller;
      window.addEventListener('beforeunload', (event) => {
        if (!before(null)) event.preventDefault();
      }, { signal });
      let restoring = false;
      window.addEventListener('popstate', () => {
        if (restoring) { restoring = false; return; }
        const from = value.current.url;
        const delta = index() - position;
        if (!before(new URL(location.href), delta, scroll.get(index()))) {
          restoring = true;
          history.go(-delta);
          return;
        }
        scroll.set(position, scrollY);
        sync();
        after(from, true);
      }, { signal });
      document.addEventListener('click', (event) => {
        if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const link = event.target instanceof Element && event.target.closest('a[href]');
        if (!(link instanceof HTMLAnchorElement) || link.target || link.hasAttribute('download') ||
          link.origin !== location.origin || /^\/(?:api|auth|assets|healthz)(?:\/|$)/.test(link.pathname)) return;
        if (link.hash && link.pathname === location.pathname && link.search === location.search) return;
        event.preventDefault();
        const next = new URL(link.href);
        if (before(next)) void router.goto(next, { replace: link.href === location.href, reset: true, shallow: false, state: null });
      }, { signal });
      return () => controller.abort();
    },
  };
  return { router, sync };
}

export function createNavigation(confirm?: (reasons: readonly string[]) => Promise<boolean>,
  queues?: () => ReturnType<typeof createDrafts>['queues'], hasDrafts?: () => boolean) {
  const { router, sync } = testRouter();
  return Object.assign(bindNavigation(router, confirm, queues, hasDrafts), { router, sync });
}
export type Navigation = ReturnType<typeof createNavigation>;
