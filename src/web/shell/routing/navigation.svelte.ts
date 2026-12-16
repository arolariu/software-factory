import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { BROWSER_TRACER_NAME, getBrowserTelemetry } from '../telemetry/bootstrap/bootstrap.js';
import { routeTemplateOf } from './routes.js';

/** Reactive SPA history controller supporting unsaved-leave guards and telemetry navigation spans. */
export interface Navigation {
  readonly url: URL;
  readonly state: unknown;       // the current entry's history.state
  readonly visit: number;        // increases on every navigation that remounts the page
  guardLeave(unsafe: () => boolean): () => void;
  confirmLeave(): boolean;
  go(href: string, options?: { replace?: boolean; remount?: boolean; state?: unknown }): void;
  sync(): void;                  // a page changed the URL itself with pushState or replaceState
  dispose(): void;
}

function recordNavigation(from: string, to: string, trigger: 'push' | 'replace' | 'popstate'): void {
  const telemetry = getBrowserTelemetry();
  if (!telemetry || !telemetry.enabled) return;
  const attrs = {
    'ui.route.from': from,
    'ui.route.to': to,
    'ui.nav.trigger': trigger,
  };
  const span = trace.getTracer(BROWSER_TRACER_NAME).startSpan(
    'ui.navigate',
    { kind: SpanKind.INTERNAL, attributes: attrs },
    context.active(),
  );
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
  telemetry.recordMetric({
    name: 'ui.navigation.count',
    kind: 'counter',
    attrs,
    value: 1,
  });
}

function entryPosition() {
  const index: unknown = window.navigation?.currentEntry?.index ?? history.state?.factoryPosition;
  return typeof index === 'number' && Number.isSafeInteger(index) ? index : undefined;
}

// Older webviews lack the Navigation API. Mark the current entry without adding a visit.
function markPosition(position: number) {
  history.replaceState({ ...history.state, factoryPosition: position }, '');
  return position;
}

/** Creates a reactive SPA {@link Navigation} controller bound to `window` `popstate` and `beforeunload` events. */
export function createNavigation(): Navigation {
  let position = entryPosition() ?? markPosition(0);
  let restoring = false;
  let url = $state.raw(new URL(location.href));
  let state = $state.raw<unknown>(history.state);
  let visit = $state(0);
  const guards = new Set<() => boolean>();
  const unsafe = () => [...guards].some((guard) => guard());
  const confirmLeave = () => !unsafe() || window.confirm('Discard unsaved changes and leave this page?');
  const unload = (event: BeforeUnloadEvent) => {
    if (unsafe()) event.preventDefault();
  };
  const sync = (fallback = position + 1) => {
    position = entryPosition() ?? markPosition(fallback);
    url = new URL(location.href);
    state = history.state;
  };
  const onPopState = () => {
    const destination = entryPosition();
    if (restoring && destination === position) {
      restoring = false;
      return;
    }
    if ((location.pathname !== url.pathname || location.search !== url.search) && !confirmLeave()) {
      // A traversal already moved the browser. Undo its full distance, preserving forward entries.
      const distance = destination === undefined ? 1 : position - destination;
      if (distance) {
        restoring = true;
        history.go(distance);
      } else history.replaceState(state, '', url);
      return;
    }
    const from = routeTemplateOf(url);
    // Back can revisit another bookmarked scope without changing the page component.
    if (typeof history.state?.queue === 'string' && location.pathname === url.pathname && location.search !== url.search) {
      visit += 1;
    }
    sync();
    recordNavigation(from, routeTemplateOf(url), 'popstate');
  };
  addEventListener('popstate', onPopState);
  addEventListener('beforeunload', unload);
  return {
    confirmLeave,
    guardLeave(guard) {
      guards.add(guard);
      return () => { guards.delete(guard); };
    },
    get url() { return url; },
    get state() { return state; },
    get visit() { return visit; },
    go(href, { replace = false, remount = true, state: entry = null } = {}) {
      if (remount && !confirmLeave()) return;
      const from = routeTemplateOf(url);
      const next = new URL(href, location.href);
      // Like a link to the page already shown, going to the current address replaces its entry.
      const effectiveReplace = replace || next.href === location.href;
      history[effectiveReplace ? 'replaceState' : 'pushState'](entry, '', next);
      sync(effectiveReplace ? position : position + 1);
      if (remount) visit += 1;
      const to = routeTemplateOf(next);
      if (remount || to !== from) {
        recordNavigation(from, to, effectiveReplace ? 'replace' : 'push');
      }
    },
    sync,
    dispose() {
      guards.clear();
      removeEventListener('beforeunload', unload);
      removeEventListener('popstate', onPopState);
    },
  };
}
