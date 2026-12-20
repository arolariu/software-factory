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
  /** Retain a scope-independent display while revalidating actions for the new scope. */
  watchScope?: boolean | 'retain';
  onBeforeLoad?: (cause: 'poll' | 'access' | 'scope' | 'explicit') => void;
  onReadError?: (error: unknown) => void;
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
  const access = $derived({ version: shell.accessVersion, scope: options.watchScope ? shell.scope : undefined });
  let loadedFor = $state.raw<typeof access>();
  let currentRead: AbortController | undefined;
  let data = $state<T | null>(null);
  let loading = $state(true);
  let signedOut = $state(false);
  let errorText = $state('');
  let inFlight = $state(false);

  async function load(clearData = false, cause: 'poll' | 'access' | 'scope' | 'explicit' = 'explicit') {
    if (lifetime.signal.aborted) return;
    const ticket = reads.next();
    const requestedFor = access;
    currentRead?.abort();
    currentRead = new AbortController();
    const { signal } = currentRead;
    inFlight = true;
    if (clearData) data = null;
    loading = data === null;
    errorText = '';
    options.onBeforeLoad?.(cause);
    try {
      const result = await fetcher(signal);
      if (!reads.current(ticket) || requestedFor !== access || 'deferred' in result) return;
      data = result.data;
      loadedFor = requestedFor;
      signedOut = false;
      shell.reportFreshness(
        result.freshness === undefined
          ? { kind: 'synced', at: new Date().toISOString() }
          : result.freshness,
      );
    } catch (error) {
      if (lifetime.signal.aborted || !reads.current(ticket) || requestedFor !== access) return;
      loadedFor = undefined;
      options.onReadError?.(error);
      if (accessProblem(error) === 'AUTH_REQUIRED') {
        signedOut = true;
        data = null;
        shell.reportFreshness(null);
      } else {
        errorText = unavailableText;
        shell.reportFreshness(
          data ? { kind: 'stale', since: new Date().toISOString() } : { kind: 'unavailable' },
        );
      }
    } finally {
      if (reads.current(ticket)) {
        inFlight = false;
        loading = false;
      }
    }
  }

  let seen: typeof access | undefined;
  $effect(() => {
    if (seen && seen !== access) {
      const changed = seen.scope !== access.scope;
      void load(options.watchScope === true && changed, changed ? 'scope' : 'access');
    }
    seen = access;
  });

  onMount(() => {
    void load();
    const timer = options.pollMs
      ? setInterval(() => {
          if (document.visibilityState !== 'visible' || signedOut || inFlight) return;
          if (options.pollWhile && (!data || !options.pollWhile(data))) return;
          void load(false, 'poll');
        }, options.pollMs)
      : undefined;
    return () => {
      if (timer !== undefined) clearInterval(timer);
      reads.next();
      lifetime.abort();
      currentRead?.abort();
      shell.reportFreshness(null);
    };
  });

  return {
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
    get inFlight() {
      return inFlight;
    },
    get signedOut() {
      return signedOut;
    },
    get errorText() {
      return errorText;
    },
    signal: lifetime.signal,
    /** Continuations belong to this load, not to the lifetime of the page. */
    get readSignal() {
      return currentRead?.signal ?? lifetime.signal;
    },
    load,
    markSignedOut() {
      signedOut = true;
      data = null;
      shell.reportFreshness(null);
    },
  };
}
