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
  /** Retain a scope-independent display while revalidating actions for the new scope. */
  watchScope?: boolean | 'retain';
  onBeforeLoad?: (cause: 'poll' | 'access' | 'scope' | 'explicit') => void;
  onData?: (data: T, signal: AbortSignal) => void;
  onReadError?: (error: unknown) => void;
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
  route: { key: ReadKey; source: () => PageSource<T> },
  unavailableText: string,
  options: PageLoaderOptions<T> = {},
) {
  const shell = useShell();
  const access = $derived({ version: shell.accessVersion, scope: options.watchScope ? shell.scope : undefined });
  let loadedFor = $state.raw<typeof access>();
  let data = $state<T | null>(null);
  let loading = $state(true);
  let signedOut = $state(false);
  let errorText = $state('');
  let requestedFor: typeof access;
  const binding = bindRouteRead<Result<T>>(route.key, () => {
    // The access watcher owns invalidation. Reading the identity here must not start a second read.
    requestedFor = untrack(() => access);
    return route.source();
  }, (outcome) => {
    if (requestedFor !== access) return;
    loading = false;
    if (outcome.ok) {
      const result = outcome.value;
      if ('deferred' in result) return;
      data = result.data;
      loadedFor = requestedFor;
      options.onData?.(result.data, binding.signal);
      signedOut = false;
      errorText = '';
      shell.reportFreshness(
        result.freshness === undefined
          ? { kind: 'synced', at: new Date().toISOString() }
          : result.freshness,
      );
    } else {
      loadedFor = undefined;
      options.onReadError?.(outcome.error);
      if (accessProblem(outcome.error) === 'AUTH_REQUIRED') {
        signedOut = true;
        data = null;
        shell.reportFreshness(null);
      } else {
        errorText = unavailableText;
        shell.reportFreshness(
          data ? { kind: 'stale', since: new Date().toISOString() } : { kind: 'unavailable' },
        );
      }
    }
  });

  async function load(clearData = false, cause: 'poll' | 'access' | 'scope' | 'explicit' = 'explicit') {
    if (clearData) data = null;
    loading = data === null;
    errorText = '';
    options.onBeforeLoad?.(cause);
    await binding.refresh();
  }

  let seen: typeof access | undefined;
  $effect(() => {
    if (seen && seen !== access) {
      const changed = seen.scope !== access.scope;
      untrack(() => void load(options.watchScope === true && changed, changed ? 'scope' : 'access'));
    }
    seen = access;
  });

  onMount(() => {
    const timer = options.pollMs
      ? setInterval(() => {
          if (document.visibilityState !== 'visible' || signedOut || binding.pending) return;
          if (options.pollWhile && (!data || !options.pollWhile(data))) return;
          void load(false, 'poll');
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
    // A retained page can be displayed without being evidence for a new decision.
    get currentAccess() {
      return data !== null && loadedFor === access ? loadedFor : undefined;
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
      loadedFor = undefined;
      signedOut = true;
      data = null;
      shell.reportFreshness(null);
    },
  };
}
