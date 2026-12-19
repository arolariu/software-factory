import { onMount } from 'svelte';
import { useShell } from '../../shell/context.js';
import { accessProblem, requestVersion } from '../../shell/http/client.js';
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
  clearOnError?: (error: unknown) => boolean;
  pollMs?: number;
  pollWhile?: (current: T) => boolean;
}

/**
 * Shared reactive loader for Control Room pages: handles cancellation, stale-response ignoring,
 * `401` signed-out transitions, shell freshness reporting, and access-check refreshes.
 */
export function createPageLoader<T>(
  fetcher: (signal: AbortSignal) => Promise<LoadResult<T> | { deferred: true }>,
  unavailableText: string,
  options: PageLoaderOptions<T> = {},
) {
  const shell = useShell();
  const lifetime = new AbortController();
  const reads = requestVersion();
  let data = $state<T | null>(null);
  let loading = $state(true);
  let signedOut = $state(false);
  let errorText = $state('');
  let inFlight = 0;

  async function load(clearData = false) {
    const ticket = reads.next();
    inFlight += 1;
    if (clearData) data = null;
    loading = data === null;
    errorText = '';
    options.onBeforeLoad?.();
    try {
      const result = await fetcher(lifetime.signal);
      if (!reads.current(ticket) || 'deferred' in result) return;
      data = result.data;
      signedOut = false;
      shell.reportFreshness(
        result.freshness === undefined
          ? { kind: 'synced', at: new Date().toISOString() }
          : result.freshness,
      );
    } catch (error) {
      if (lifetime.signal.aborted || !reads.current(ticket)) return;
      if (accessProblem(error) === 'AUTH_REQUIRED') {
        signedOut = true;
        data = null;
        shell.reportFreshness(null);
      } else {
        if (options.clearOnError?.(error)) data = null;
        errorText = unavailableText;
        shell.reportFreshness(
          data ? { kind: 'stale', since: new Date().toISOString() } : { kind: 'unavailable' },
        );
      }
    } finally {
      inFlight -= 1;
      if (reads.current(ticket)) loading = false;
    }
  }

  let seenVersion: number | undefined;
  let seenScope: string | null | undefined;
  $effect(() => {
    const version = shell.accessVersion;
    const scope = options.watchScope ? shell.scope : undefined;
    if (seenVersion !== undefined && (version !== seenVersion || scope !== seenScope)) {
      if (scope !== seenScope) data = null;
      void load();
    }
    seenVersion = version;
    seenScope = scope;
  });

  onMount(() => {
    void load();
    const timer = options.pollMs
      ? setInterval(() => {
          if (document.visibilityState !== 'visible' || signedOut || inFlight > 0) return;
          if (options.pollWhile && (!data || !options.pollWhile(data))) return;
          void load();
        }, options.pollMs)
      : undefined;
    return () => {
      if (timer !== undefined) clearInterval(timer);
      reads.next();
      lifetime.abort();
      shell.reportFreshness(null);
    };
  });

  return {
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
    signal: lifetime.signal,
    load,
    markSignedOut() {
      signedOut = true;
      data = null;
      shell.reportFreshness(null);
    },
  };
}
