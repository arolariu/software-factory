import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { BROWSER_TRACER_NAME, getBrowserTelemetry } from '../telemetry/bootstrap.js';
import { routeTemplateOf } from './routes.js';

export interface Navigation {
  readonly url: URL;
  readonly state: unknown;       // the current entry's history.state
  readonly visit: number;        // increases on every navigation that remounts the page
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

export function createNavigation(): Navigation {
  let url = $state.raw(new URL(location.href));
  let state = $state.raw<unknown>(history.state);
  let visit = $state(0);
  const sync = () => {
    url = new URL(location.href);
    state = history.state;
  };
  const onPopState = () => {
    const from = routeTemplateOf(url);
    sync();
    recordNavigation(from, routeTemplateOf(url), 'popstate');
  };
  addEventListener('popstate', onPopState);
  return {
    get url() { return url; },
    get state() { return state; },
    get visit() { return visit; },
    go(href, { replace = false, remount = true, state: entry = null } = {}) {
      const from = routeTemplateOf(url);
      const next = new URL(href, location.href);
      // Like a link to the page already shown, going to the current address replaces its entry.
      const effectiveReplace = replace || next.href === location.href;
      history[effectiveReplace ? 'replaceState' : 'pushState'](entry, '', next);
      sync();
      if (remount) visit += 1;
      const to = routeTemplateOf(next);
      if (remount || to !== from) {
        recordNavigation(from, to, effectiveReplace ? 'replace' : 'push');
      }
    },
    sync,
    dispose: () => removeEventListener('popstate', onPopState),
  };
}
