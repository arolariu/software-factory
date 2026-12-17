import { onMount } from 'svelte';
import type { ActiveSessionSummary } from '../../../shared/slices/tasks/schemas.js';
import { useShell } from '../../shell/context.js';
import { accessProblem, readPortal, requestVersion } from '../../shell/http/client.js';

/**
 * Reactive report loader for `/api/active-sessions` managing freshness reporting,
 * access-loss resets, and automatic refreshes when `shell.accessVersion` increments.
 */
export function readActiveSessions(onRefresh: () => void) {
  const shell = useShell();
  const controller = new AbortController();
  const version = requestVersion();
  let data = $state<ActiveSessionSummary>();
  let checkedAt = $state('');
  let notice = $state('');
  let pending = $state(true);

  function clearAccess(error: unknown) {
    const problem = accessProblem(error);
    if (!problem) return false;
    version.next();
    data = undefined;
    checkedAt = '';
    pending = false;
    notice =
      problem === 'ACCESS_UNVERIFIED'
        ? 'Repository access could not be verified. Check access from the repository picker.'
        : 'Access to this view is no longer authorized. Check your sign-in and repository connections.';
    shell.reportFreshness({ kind: 'unavailable' });
    onRefresh();
    return true;
  }

  async function refresh() {
    const ticket = version.next();
    pending = true;
    notice = '';
    onRefresh();
    try {
      const current = await readPortal<ActiveSessionSummary>('/api/active-sessions', controller.signal);
      if (version.current(ticket)) {
        data = current;
        checkedAt = new Date().toISOString();
        shell.reportFreshness({ kind: 'read', at: checkedAt });
      }
    } catch (error) {
      if (!clearAccess(error) && version.current(ticket)) {
        notice = data ? 'Showing the last successful read. Refresh to retry.' : 'Active Sessions are unavailable. Try again later.';
        shell.reportFreshness(data ? { kind: 'stale', since: checkedAt } : { kind: 'unavailable' });
      }
    } finally {
      if (version.current(ticket)) pending = false;
    }
  }

  let seenAccess: number | undefined;
  $effect(() => {
    const current = shell.accessVersion;
    if (seenAccess !== undefined && seenAccess !== current) void refresh();
    seenAccess = current;
  });

  onMount(() => {
    void refresh();
    return () => {
      controller.abort();
      shell.reportFreshness(null);
    };
  });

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
      return pending;
    },
    signal: controller.signal,
    refresh,
    clearAccess,
  };
}
