import type { BuildDto } from '../../shared/core/schemas.js';
import type { RunPulseDto } from '../../shared/slices/runs/schemas.js';
import { RUNNERS_POLL_MS } from './constants.js';
import { requestVersion } from './http/client.js';
import { tracedFetch } from './telemetry/fetch.js';

type Row = Omit<RunPulseDto['runs'][number], 'pending'>;

/** Compact navigation target; no plans, activity or instructions are cached here. */
export interface PulseRunItem extends Row {
  href: string;
  decisionLabel: string | null;
  since?: string;
}

/** Counts are per run, not per pending item. */
export interface RepoPulseCount { inFlight: number; needsYou: number; hasDecision: boolean }

/** Project the existing summary read into global attention and navigation state. */
export function createShellPulse() {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const reads = requestVersion(), probes = requestVersion(), builds = requestVersion(), runners = requestVersion();
  let summary = $state.raw<RunPulseDto['summary'] | null>(null);
  let unchecked = $state(0);
  let activeRuns = $state.raw<PulseRunItem[]>([]);
  let repoCounts = $state.raw<ReadonlyMap<string, RepoPulseCount>>(new Map());
  let offline = $state(!navigator.onLine);
  let serverUnreachable = $state(false);
  let hidden = $state(document.hidden);
  let revision: string | null = null;
  let update = $state<string | null>(null);
  let dismissed = $state<string | null>(null);
  let authRescue = $state.raw<{ unsavedText?: string } | null>(null);
  let runnersOnline = $state<number | null>(null);
  let runnerRead: AbortController | undefined;
  let pulseRead: AbortController | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const needsYouQueue = $derived(activeRuns.filter((run) => run.since).sort((a, b) =>
    Number(!!b.decisionLabel) - Number(!!a.decisionLabel) || a.since!.localeCompare(b.since!)));

  function recordPulse(data: RunPulseDto | null) {
    if (!data) {
      pulseRead?.abort();
      pulseRead = undefined;
      reads.next();
    }
    summary = data?.summary ?? null;
    unchecked = data?.uncheckedCount ?? 0;
    const counts = new Map<string, RepoPulseCount>();
    const active: PulseRunItem[] = [];
    for (const { pending, ...run } of data?.runs ?? []) {
      const { runId, repoId } = run;
      const count = counts.get(repoId) ?? { inFlight: 0, needsYou: 0, hasDecision: false };
      const decision = pending?.kind === 'decision';
      count.inFlight++;
      if (pending) count.needsYou++;
      count.hasDecision ||= decision;
      counts.set(repoId, count);
      active.push({
        ...run, decisionLabel: decision ? pending.label : null,
        href: `/runs/${encodeURIComponent(runId)}${pending ? `#pending-${encodeURIComponent(pending.id)}` : ''}`,
        ...(pending && { since: pending.since }),
      });
    }
    repoCounts = counts;
    activeRuns = active;
  }

  async function checkHealth() {
    const ticket = probes.next();
    try {
      const response = await tracedFetch('/healthz', { signal, cache: 'no-store' });
      const ready = response.ok && (await response.json())?.status === 'ok';
      if (!signal.aborted && probes.current(ticket)) serverUnreachable = !ready;
    } catch {
      if (!signal.aborted && probes.current(ticket)) serverUnreachable = true;
    }
  }

  async function checkBuildNow() {
    if (!revision) return;
    const ticket = builds.next();
    try {
      const result = await tracedFetch('/api/build', { signal, cache: 'no-store' });
      if (!result.ok) return;
      const build: BuildDto = await result.json();
      if (!signal.aborted && builds.current(ticket) && build.revision) {
        update = build.revision === revision ? null : build.revision;
      }
    } catch {
      if (!signal.aborted) void checkHealth();
    }
  }

  window.addEventListener('offline', () => { offline = true; }, { signal });
  window.addEventListener('online', () => { offline = false; void checkHealth(); }, { signal });
  document.addEventListener('visibilitychange', () => {
    hidden = document.hidden;
    if (!hidden) {
      void checkBuildNow();
      if (serverUnreachable) void checkHealth();
    }
  }, { signal });

  async function loadSummary(session: AbortSignal, poll = false) {
    if (poll && pulseRead) return;
    pulseRead?.abort();
    pulseRead = new AbortController();
    const ticket = reads.next();
    try {
      const response = await tracedFetch('/api/run-pulse', { signal: AbortSignal.any([session, pulseRead.signal]) });
      if (session.aborted || !reads.current(ticket)) return;
      if (!response.ok) {
        if (response.status === 401) recordPulse(null);
        if (response.status >= 500) void checkHealth();
        return;
      }
      const data: RunPulseDto = await response.json();
      if (!session.aborted && reads.current(ticket) && data.summary) {
        recordPulse(data);
        if (serverUnreachable) void checkHealth();
      }
    } catch {
      if (!session.aborted && reads.current(ticket) && !offline) void checkHealth();
    } finally {
      if (reads.current(ticket)) pulseRead = undefined;
    }
  }

  function stopRunners() {
    runnerRead?.abort();
    runnerRead = undefined;
    clearInterval(timer);
    timer = undefined;
    runnersOnline = null;
    runners.next();
  }
  async function loadRunners(session: AbortSignal) {
    runnerRead?.abort();
    runnerRead = new AbortController();
    const ticket = runners.next();
    try {
      const response = await tracedFetch('/api/runners', { signal: AbortSignal.any([session, runnerRead.signal]) });
      if (session.aborted || !runners.current(ticket)) return;
      if (response.status === 401) return stopRunners();
      if (!response.ok) return;
      const data = await response.json() as { runners?: { online?: boolean }[] };
      if (!session.aborted && runners.current(ticket) && Array.isArray(data?.runners)) {
        runnersOnline = data.runners.filter((runner) => runner.online === true).length;
      }
    } catch {
      if (!session.aborted && runners.current(ticket) && !offline) void checkHealth();
    } finally {
      if (runners.current(ticket)) runnerRead = undefined;
    }
  }
  function clearSession() {
    stopRunners();
    recordPulse(null);
    authRescue = null;
  }
  return {
    get summary() { return summary; },
    get unchecked() { return unchecked; },
    get runnersOnline() { return runnersOnline; },
    get activeRuns() { return activeRuns; },
    get needsYouQueue() { return needsYouQueue; },
    get repoCounts() { return repoCounts; },
    get offline() { return offline; },
    get serverUnreachable() { return serverUnreachable; },
    get backgroundAttention() { return hidden && summary?.needsYouHasDecision ? summary.needsYouRuns : 0; },
    get buildUpdateAvailable() { return update !== null && update !== dismissed; },
    get authRescue() { return authRescue; },
    otherScopeNeedsYou(scope: string | null) {
      const other = scope ? needsYouQueue.filter((item) => item.repoId !== scope) : [];
      return { count: other.length, hasDecision: other.some((item) => !!item.decisionLabel) };
    },
    recordPulse, loadSummary, loadRunners, checkHealth, checkBuildNow, clearSession,
    startRunners(session: AbortSignal) {
      clearInterval(timer);
      timer = setInterval(() => { if (!document.hidden && !session.aborted && !runnerRead) void loadRunners(session); }, RUNNERS_POLL_MS);
    },
    recordInitialBuild(value: string | null) { revision ??= value; },
    dismissUpdate() { dismissed = update; },
    reportAuthWriteBlocked(unsavedText?: string) { authRescue = unsavedText ? { unsavedText } : {}; },
    dismissAuthRescue() { authRescue = null; },
    dispose() { lifetime.abort(); clearSession(); },
  };
}

/** View-facing ports; only the shell starts polling and publishes snapshots. */
export type ShellPulse = Pick<ReturnType<typeof createShellPulse>,
  'repoCounts' | 'needsYouQueue' | 'activeRuns' | 'otherScopeNeedsYou' | 'reportAuthWriteBlocked' | 'dismissAuthRescue'>;
