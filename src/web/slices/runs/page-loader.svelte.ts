import { onMount, untrack } from 'svelte';
import { useShell } from '../../shell/context.js';
import { accessProblem } from '../../shell/http/client.js';
import { bindRouteRead, type ReadKey, type Source } from '../../shell/http/route-read.svelte.js';
import type { Freshness } from '../../shell/layout/freshness.js';

/** Result envelope returned by a `createPageLoader` fetcher callback. */
export interface LoadResult<T> {
  data: T;
  freshness?: Freshness | null;
}

/** Options configuring scope watching and background polling for {@link createPageLoader}. */
export interface PageLoaderOptions<T> {
  watchScope?: boolean;
  onBeforeLoad?: () => void;
  onData?: (data: T, signal: AbortSignal) => void;
  pollMs?: number;
  pollWhile?: (current: T) => boolean;
}

type Result<T> = LoadResult<T> | { deferred: true };
export type PageSource<T> = Source<Result<T>>;

/**
 * Shared reactive loader for Control Room pages: handles cancellation, stale-response ignoring,
 * `401` signed-out transitions, shell freshness reporting, and access-check refreshes.
 */
export function createPageLoader<T>(
  input: { key: ReadKey; source: () => PageSource<T> } | ((signal: AbortSignal) => Promise<Result<T>>),
  unavailableText: string,
  options: PageLoaderOptions<T> = {},
) {
  const shell = useShell();
  let data = $state<T | null>(null);
  let loading = $state(true);
  let signedOut = $state(false);
  let errorText = $state('');
  const route = typeof input === 'function' ? { key: null, source: () => input } : input;
  const binding = bindRouteRead<Result<T>>(route.key, route.source, (outcome) => {
    loading = false;
    if (outcome.ok) {
      const result = outcome.value;
      if ('deferred' in result) return;
      data = result.data;
      options.onData?.(result.data, binding.signal);
      signedOut = false;
      errorText = '';
      shell.reportFreshness(
        result.freshness === undefined
          ? { kind: 'synced', at: new Date().toISOString() }
          : result.freshness,
      );
    } else if (accessProblem(outcome.error) === 'AUTH_REQUIRED') {
      signedOut = true;
      data = null;
      shell.reportFreshness(null);
    } else {
      errorText = unavailableText;
      shell.reportFreshness(data ? { kind: 'stale', since: new Date().toISOString() } : { kind: 'unavailable' });
    }
  });

  async function load(clearData = false) {
    if (clearData) data = null;
    loading = data === null;
    errorText = '';
    options.onBeforeLoad?.();
    await binding.refresh();
  }

  let seenVersion: number | undefined;
  let seenScope: string | null | undefined;
  $effect(() => {
    const version = shell.accessVersion;
    const scope = options.watchScope ? shell.scope : undefined;
    if (seenVersion !== undefined && (version !== seenVersion || scope !== seenScope)) {
      if (scope !== seenScope) data = null;
      untrack(() => void load());
    }
    seenVersion = version;
    seenScope = scope;
  });

  onMount(() => {
    const timer = options.pollMs
      ? setInterval(() => {
          if (document.visibilityState !== 'visible' || signedOut || binding.pending) return;
          if (options.pollWhile && (!data || !options.pollWhile(data))) return;
          void load();
        }, options.pollMs)
      : undefined;
    return () => {
      if (timer !== undefined) clearInterval(timer);
      shell.reportFreshness(null);
    };
  });

  return {
    get pending() { return binding.pending; },
    get data() {
      return data;
    },
    get loading() {
      return loading;
    },
    get signedOut() {
      return signedOut;
    },
    get errorText() {
      return errorText;
    },
    signal: binding.signal,
    load,
    markSignedOut() {
      binding.cancel();
      signedOut = true;
      data = null;
      shell.reportFreshness(null);
    },
  };
}
