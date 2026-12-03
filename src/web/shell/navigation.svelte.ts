export interface Navigation {
  readonly url: URL;
  readonly state: unknown;       // the current entry's history.state
  readonly visit: number;        // increases on every navigation that remounts the page
  go(href: string, options?: { replace?: boolean; remount?: boolean; state?: unknown }): void;
  sync(): void;                  // a page changed the URL itself with pushState or replaceState
  dispose(): void;
}

export function createNavigation(): Navigation {
  let url = $state.raw(new URL(location.href));
  let state = $state.raw<unknown>(history.state);
  let visit = $state(0);
  const sync = () => {
    url = new URL(location.href);
    state = history.state;
  };
  addEventListener('popstate', sync);
  return {
    get url() { return url; },
    get state() { return state; },
    get visit() { return visit; },
    go(href, { replace = false, remount = true, state: entry = null } = {}) {
      const next = new URL(href, location.href);
      // Like a link to the page already shown, going to the current address replaces its entry.
      history[replace || next.href === location.href ? 'replaceState' : 'pushState'](entry, '', next);
      sync();
      if (remount) visit += 1;
    },
    sync,
    dispose: () => removeEventListener('popstate', sync),
  };
}
