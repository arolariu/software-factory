import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { SvelteMap } from 'svelte/reactivity';
import { BROWSER_TRACER_NAME, getBrowserTelemetry } from '../telemetry/bootstrap/bootstrap.js';
import { routeTemplateOf } from './routes.js';
import type { createDrafts } from '../context.js';

/** Reactive SPA history controller supporting unsaved-leave guards and telemetry navigation spans. */
export interface Navigation {
  readonly url: URL;
  readonly state: unknown;       // the current entry's history.state
  readonly visit: number;        // increases on every navigation that remounts the page
  readonly scrollTarget: number | null;
  guardLeave(unsafe: () => boolean | string, onDiscard?: () => void): () => void;
  pendingReasons(): readonly string[];
  confirmLeave(): boolean | Promise<boolean>;
  reload(): void;
  go(href: string, options?: { replace?: boolean; remount?: boolean; state?: unknown }): void | Promise<void>;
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
export function createNavigation(confirmDiscard?: (reasons: readonly string[]) => Promise<boolean>,
  queues?: () => ReturnType<typeof createDrafts>['queues'], hasDrafts?: () => boolean): Navigation {
  let position = entryPosition() ?? markPosition(0);
  const restoration = history.scrollRestoration;
  if (queues) history.scrollRestoration = 'manual';
  let scrollTarget: number | null = null;
  let restoring: { distance: number; reasons: string[] } | null = null;
  let replay: number | undefined;
  let disposed = false;
  let reloading = false;
  let url = $state.raw(new URL(location.href));
  let state = $state.raw<unknown>(history.state);
  let visit = $state(0);
  const guards = new SvelteMap<() => boolean | string, (() => void) | undefined>();
  const reasons = () => [...guards.keys()].flatMap((guard) => {
    const reason = guard();
    return reason ? [reason === true ? 'Unsaved changes on this page' : reason] : [];
  });
  function discardEdits() {
    for (const [guard, discard] of guards) if (discard && guard()) discard();
  }
  const confirmLeave = () => {
    const pending = reasons();
    return pending.length === 0 || (confirmDiscard?.(pending) ?? false);
  };
  const unload = (event: BeforeUnloadEvent) => {
    if (reloading) { reloading = false; return; }
    if (reasons().length || hasDrafts?.()) event.preventDefault();
  };
  const sync = (fallback = position + 1) => {
    position = entryPosition() ?? markPosition(fallback);
    url = new URL(location.href);
    state = history.state;
  };
  const onPopState = () => {
    const destination = entryPosition();
    if (restoring && destination === position) {
      const pending = restoring;
      restoring = null;
      const original = url;
      void confirmDiscard?.(pending.reasons).then((accepted) => {
        if (!accepted || disposed || original !== url || position !== entryPosition()) return;
        replay = position - pending.distance;
        history.go(-pending.distance);
      });
      return;
    }
    const authorized = replay !== undefined && replay === destination;
    replay = undefined;
    const pending = !authorized && (location.pathname !== url.pathname || location.search !== url.search) ? reasons() : [];
    if (pending.length) {
      // Restore the original entry first. Only an accepted prompt may replay this exact traversal.
      const distance = destination === undefined ? 1 : position - destination;
      if (distance) {
        restoring = { distance, reasons: pending };
        history.go(distance);
      } else history.replaceState(state, '', url);
      return;
    }
    if (authorized) discardEdits();
    const from = routeTemplateOf(url);
    queues?.().put(`scroll:${position}`, scrollY);
    scrollTarget = queues?.().read(`scroll:${destination}`, (value): value is number => typeof value === 'number') ?? null;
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
    pendingReasons: reasons,
    confirmLeave,
    reload() {
      if (disposed || reloading) return;
      // Only the synchronous beforeunload of this accepted build reload is exempt.
      reloading = true;
      try { location.reload(); } finally { reloading = false; }
    },
    guardLeave(guard, onDiscard) {
      guards.set(guard, onDiscard);
      return () => { guards.delete(guard); };
    },
    get url() { return url; },
    get state() { return state; },
    get visit() { return visit; },
    get scrollTarget() { return scrollTarget; },
    async go(href, { replace = false, remount = true, state: entry = null } = {}) {
      const original = url;
      const allowed = !remount || confirmLeave();
      if (allowed !== true && (!await allowed || disposed || url !== original)) return;
      const from = routeTemplateOf(url);
      const next = new URL(href, location.href);
      // Like a link to the page already shown, going to the current address replaces its entry.
      const effectiveReplace = replace || next.href === location.href;
      if (!effectiveReplace) queues?.().put(`scroll:${position}`, scrollY);
      if (remount || !effectiveReplace) scrollTarget = null;
      history[effectiveReplace ? 'replaceState' : 'pushState'](entry, '', next);
      if (allowed !== true) discardEdits();
      sync(effectiveReplace ? position : position + 1);
      if (!effectiveReplace) queues?.().drop(`scroll:${position}`);
      if (remount) visit += 1;
      const to = routeTemplateOf(next);
      if (remount || to !== from) {
        recordNavigation(from, to, effectiveReplace ? 'replace' : 'push');
      }
    },
    sync,
    dispose() {
      disposed = true;
      if (queues) history.scrollRestoration = restoration;
      guards.clear();
      removeEventListener('beforeunload', unload);
      removeEventListener('popstate', onPopState);
    },
  };
}

/** Wait for asynchronously loaded rows, without fighting a new user interaction. */
export function restoreScroll(main: HTMLElement, top: number) {
  const controller = new AbortController();
  const observer = new ResizeObserver(restore);
  const timer = setTimeout(stop, 3000);
  function stop() {
    clearTimeout(timer);
    observer.disconnect();
    controller.abort();
  }
  function restore() {
    scrollTo(0, top);
    if (Math.abs(scrollY - top) < 1) stop();
  }
  for (const name of ['pointerdown', 'wheel', 'keydown', 'touchstart']) {
    window.addEventListener(name, stop, { signal: controller.signal, capture: true });
  }
  observer.observe(main);
  restore();
  return stop;
}
