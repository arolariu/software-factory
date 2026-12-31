import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { SvelteMap } from 'svelte/reactivity';
import type { createDrafts, PortalEntry } from '../context.js';
import { BROWSER_TRACER_NAME, getBrowserTelemetry } from '../telemetry/bootstrap/bootstrap.js';
import { routeTemplateOf, type Route } from './routes.js';

export interface PortalRouter {
  readonly url: URL;
  readonly state: PortalEntry | null;
  readonly route: Route;
  readonly loading: boolean;
  reload(): void;
  goto(url: URL, options: { replace: boolean; reset: boolean; shallow: boolean; state: PortalEntry | null }): Promise<void>;
  listen(
    before: (url: URL | null, delta?: number, scroll?: number) => boolean,
    after: (from: URL, pop: boolean) => void,
  ): void | (() => void);
}

function recordNavigation(from: string, to: string, trigger: 'push' | 'replace' | 'popstate'): void {
  const telemetry = getBrowserTelemetry();
  if (!telemetry?.enabled) return;
  const attrs = { 'ui.route.from': from, 'ui.route.to': to, 'ui.nav.trigger': trigger };
  const span = trace.getTracer(BROWSER_TRACER_NAME).startSpan(
    'ui.navigate', { kind: SpanKind.INTERNAL, attributes: attrs }, context.active(),
  );
  span.setStatus({ code: SpanStatusCode.OK });
  span.end();
  telemetry.recordMetric({ name: 'ui.navigation.count', kind: 'counter', attrs, value: 1 });
}

type Guard = () => boolean | string;
type GoOptions = { replace?: boolean; remount?: boolean; shallow?: boolean; state?: PortalEntry | null };

/** Kit owns history; the portal decides when it is safe to leave and retire an editor. */
export function createNavigation(router: PortalRouter, confirmDiscard?: (reasons: readonly string[]) => Promise<boolean>,
  queues?: () => ReturnType<typeof createDrafts>['queues'], hasDrafts?: () => boolean) {
  const guards = new SvelteMap<Guard, { discard: (() => void) | undefined; confirm: (() => Promise<boolean>) | undefined }>();
  let version = 0;
  let disposed = false;
  // Set while an accepted reload may still ask whether it can leave.
  let reloading: ReturnType<typeof setTimeout> | undefined;
  function endReload() {
    clearTimeout(reloading);
    reloading = undefined;
  }
  let visit = $state(0);
  let reentry = $state(0);
  let scrollTarget: number | null = null;
  let replay: { href: string; delta: number } | null = null;
  let intent: { href: string; replace: boolean; remount: boolean; discard: (() => void)[] } | null = null;
  let opening = $state.raw<URL | null>(null);
  const pending = () => [...guards].flatMap(([guard, options]) => {
    const reason = guard();
    return reason ? [{ ...options, message: reason === true ? 'Unsaved changes on this page' : reason }] : [];
  });
  const reasons = () => pending().map(item => item.message);
  const discards = () => pending().flatMap(item => item.discard ? [item.discard] : []);
  function confirmLeave() {
    const work = pending();
    if (!work.length) return true;
    const ticket = ++version;
    const confirm = work.length === 1 && work[0]?.confirm;
    const answer = confirm ? confirm() : confirmDiscard?.(work.map(item => item.message));
    return answer?.then((accepted) => accepted && ticket === version) ?? false;
  }

  async function go(href: string, { replace = false, remount = true, shallow = false, state = null }: GoOptions = {}) {
    const original = router.url.href;
    const allowed = !remount || confirmLeave();
    if (allowed !== true && (!await allowed || router.url.href !== original)) return;
    const next = new URL(href, original);
    replace ||= next.href === original;
    intent = { href: next.href, replace, remount, discard: allowed === true ? [] : discards() };
    if (remount) scrollTarget = null;
    if (!shallow) opening = next;
    try {
      await router.goto(next, { replace, reset: remount, shallow, state });
    } finally {
      if (opening === next) opening = null;
    }
  }

  const stop = router.listen((next, delta, scroll) => {
    if (!next) {
      if (reloading) { endReload(); return true; }
      return reasons().length === 0 && !hasDrafts?.();
    }
    const original = router.url;
    const approved = replay?.href === next.href && replay.delta === delta;
    replay = null;
    // A link back to the base page re-enters it, even from a shallow tab.
    // A scoped history traversal can restore a different queue at the same URL.
    // Repository fragments select distinct editors, even at an identical path and query.
    const fragment = router.route.page !== 'repositories' && next.pathname === original.pathname && next.search === original.search &&
      next.hash !== original.hash && (delta ? !router.route.scoped : !!next.hash);
    const allowed = approved || fragment || confirmLeave();
    if (allowed !== true) {
      // Kit reverses a cancelled traversal asynchronously. Wait for the original entry before replay.
      const restored = delta
        ? new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))
        : undefined;
      const ticket = version;
      void Promise.all([allowed, restored]).then(([accepted]) => {
        if (!accepted || version !== ticket || original.href !== router.url.href || location.href !== original.href) return;
        if (delta) {
          replay = { href: next.href, delta };
          history.go(delta);
        } else {
          intent = { href: next.href, replace: false, remount: true, discard: discards() };
          // oxlint-disable-next-line promise/no-callback-in-promise -- next is a URL here
          void router.goto(next, { replace: false, reset: true, shallow: false, state: null });
        }
      });
      return false;
    }
    scrollTarget = scroll ?? null;
    intent = { href: next.href, replace: false, remount: !delta && !fragment, discard: approved ? discards() : [] };
    return true;
  }, (from, pop) => {
    const next = router.url;
    const committed = intent?.href === next.href ? intent : null;
    intent = null;
    for (const discard of committed?.discard ?? []) discard();
    // Kit's `from` omits shallow changes. Reuse the decision made by the guard.
    if (committed?.remount && from.pathname === next.pathname) reentry++;
    if (committed?.remount || (pop && from.pathname === next.pathname && from.search !== next.search &&
      queues?.().has(`queue:${router.state?.queue}`))) visit++;
    const source = routeTemplateOf(from);
    const target = routeTemplateOf(next);
    if (pop || committed?.remount || source !== target) {
      recordNavigation(source, target, pop ? 'popstate' : committed?.replace ? 'replace' : 'push');
    }
  });

  return {
    confirmLeave, go,
    pendingReasons: reasons,
    reload() {
      if (disposed) return;
      // Only the beforeunload of this accepted reload is exempt. WebKit fires it a moment after the call.
      endReload();
      reloading = setTimeout(endReload, 1_000);
      router.reload();
    },
    guardLeave(guard: Guard, discard?: () => void, confirm?: () => Promise<boolean>) {
      version++;
      guards.set(guard, { discard, confirm });
      return () => { guards.delete(guard); version++; };
    },
    get url() { return router.url; },
    get state() { return router.state; },
    /** Whether a page is on its way, also in the few steps before Kit reports one that `go` asked for. */
    get loading() { return router.loading || opening !== null; },
    get visit() { return visit; },
    get reentry() { return reentry; },
    get scrollTarget() { return scrollTarget; },
    dispose() {
      disposed = true;
      version++;
      guards.clear();
      stop?.();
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
