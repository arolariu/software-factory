import { onDestroy, untrack } from 'svelte';
import type { ActiveSessionSummary } from '../../../shared/slices/tasks/schemas.js';
import { useShell } from '../../shell/context.js';
import { accessProblem, readPortal } from '../../shell/http/client.js';
import { bindRouteRead, type Source } from '../../shell/http/route-read.svelte.js';

export function readSessionReport(signal: AbortSignal): Promise<ActiveSessionSummary> {
  return readPortal('/api/active-sessions', signal);
}

/**
 * Reactive report loader for `/api/active-sessions` managing freshness reporting,
 * access-loss resets, and automatic refreshes when `shell.accessVersion` increments.
 */
export function readActiveSessions(source: () => Source<ActiveSessionSummary>, onRefresh: () => void) {
  const shell = useShell();
  let data = $state<ActiveSessionSummary>();
  let checkedAt = $state('');
  let notice = $state('');
  const binding = bindRouteRead('factory:active-sessions', source, (outcome) => {
    if (outcome.ok) {
      data = outcome.value;
      checkedAt = new Date().toISOString();
      shell.reportFreshness({ kind: 'read', at: checkedAt });
    } else if (!clearAccess(outcome.error)) {
      notice = data ? 'Showing the last successful read. Refresh to retry.' : 'Active Sessions are unavailable. Try again later.';
      shell.reportFreshness(data ? { kind: 'stale', since: checkedAt } : { kind: 'unavailable' });
    }
  });

  function clearAccess(error: unknown) {
    const problem = accessProblem(error);
    if (!problem) return false;
    binding.cancel();
    data = undefined;
    checkedAt = '';
    notice =
      problem === 'ACCESS_UNVERIFIED'
        ? 'Repository access could not be verified. Check access from the repository picker.'
        : 'Access to this view is no longer authorized. Check your sign-in and repository connections.';
    shell.reportFreshness({ kind: 'unavailable' });
    onRefresh();
    return true;
  }

  function refresh() {
    notice = '';
    onRefresh();
    return binding.refresh();
  }

  let seenAccess: number | undefined;
  $effect(() => {
    const current = shell.accessVersion;
    if (seenAccess !== undefined && seenAccess !== current) untrack(() => void refresh());
    seenAccess = current;
  });

  onDestroy(() => shell.reportFreshness(null));

  return {
    get data() {
      return data;
    },
    get checkedAt() {
      return checkedAt;
    },
    get notice() {
      return notice;
    },
    get pending() {
      return binding.pending;
    },
    signal: binding.signal,
    refresh,
    clearAccess,
  };
}
