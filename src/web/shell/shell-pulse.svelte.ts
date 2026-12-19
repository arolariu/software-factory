import type { BuildDto } from '../../shared/core/schemas.js';
import type { ControlRoomRunDto, RunsOverviewDto } from '../../shared/slices/runs/schemas.js';
import { RUNNERS_POLL_MS } from './constants.js';
import { requestVersion } from './http/client.js';
import type { Connection } from './routing/scope.js';
import { tracedFetch } from './telemetry/fetch.js';

type Row = Pick<ControlRoomRunDto, 'repoId' | 'repoName' | 'runId' | 'workItemKey' | 'title' | 'state'>
  & Partial<Pick<ControlRoomRunDto, 'connectionId' | 'stage'>>;
type Attention = { kind: string; label: string; id: string; since: string };
type Coverage = Pick<RunsOverviewDto, 'repositories' | 'unchecked'>;
type Snapshot = Partial<Coverage & Pick<RunsOverviewDto, 'summary'>> & { runs?: (Row & { pendingItems: Attention[] })[] };
type QueueAccess = { connections: readonly Connection[] } | (Coverage & Partial<Pick<RunsOverviewDto, 'runs'>>);
type Observation = { connectionId: Row['connectionId']; repoId: string; stage: Row['stage']; pending: string[] };
type AwayChange = { run: PulseRunItem; kind: 'pending' | 'stage' };
const identity = (run: Row) => JSON.stringify([run.connectionId, run.repoId, run.runId]);

/** Compact navigation target; no plans, activity or instructions are cached here. */
export interface PulseRunItem extends Row {
  href: string;
  decisionLabel: string | null;
  decisionCount?: number;
  pendingId?: string;
  pendingLabel?: string;
  since?: string;
}

/** Counts are per run, not per pending item. */
export interface RepoPulseCount { inFlight: number; needsYou: number; hasDecision: boolean }

/** Project the existing summary read into global attention and navigation state. */
export function createShellPulse(isTerminal: (state: Row['state']) => boolean) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const reads = requestVersion(), probes = requestVersion(), builds = requestVersion(), runners = requestVersion();
  let summary = $state.raw<RunsOverviewDto['summary'] | null>(null);
  let unchecked = $state.raw<readonly string[]>([]);
  let stale = $state(false);
  let activeRuns = $state.raw<PulseRunItem[]>([]);
  const unavailable: ReadonlyMap<string, RepoPulseCount> = new Map();
  let repoCounts = $state.raw(unavailable);
  let offline = $state(!navigator.onLine);
  let serverUnreachable = $state(false);
  let hidden = $state(document.hidden);
  let revision: string | null = null;
  let update = $state<string | null>(null);
  let dismissed = $state<string | null>(null);
  let authRescue = $state.raw<{ unsavedText?: string } | null>(null);
  let runnersOnline = $state<number | null>(null);
  let timer: ReturnType<typeof setInterval> | undefined;
  const needsYouQueue = $derived(activeRuns.filter((run) => run.since).sort((a, b) =>
    Number(!!b.decisionLabel) - Number(!!a.decisionLabel) || a.since!.localeCompare(b.since!)));
  const incomplete = $derived(!!summary && (summary.runsInFlight !== activeRuns.length || summary.needsYouRuns !== needsYouQueue.length));
  let latest = new Map<string, Observation>();
  let departure: typeof latest | undefined;
  let partialAtDeparture = $state(false);
  let awayChanges = $state.raw<readonly AwayChange[]>([]);

  function updateAway() {
    // Repeated visibility events are not new evidence. Wait for the next normal read.
    if (hidden || stale || latest === departure || (!departure && !awayChanges.length)) return;
    const previous = new Map(awayChanges.map((item) => [identity(item.run), item]));
    const pending: AwayChange[] = [], stages: AwayChange[] = [];
    for (const [key, run] of new Map(activeRuns.map((run) => [identity(run), run]))) {
      const before = departure?.get(key);
      const current = latest.get(key)!;
      const shown = previous.get(key);
      const id = current.pending.find((id) => before
        ? !before.pending.includes(id) : shown?.kind === 'pending' && shown.run.pendingId === id);
      if (id) {
        pending.push({ kind: 'pending', run: { ...run, pendingId: id, href: `/runs/${encodeURIComponent(run.runId)}#pending-${encodeURIComponent(id)}` } });
      } else if (run.stage && (before?.stage ? before.stage !== run.stage : shown?.kind === 'stage' && shown.run.stage === run.stage)) {
        stages.push({ kind: 'stage', run });
      }
    }
    awayChanges = [...pending, ...stages];
    departure = undefined;
  }

  function recordOverview(data: Snapshot) {
    const withheld = data.unchecked?.map((repo) => repo.id) ?? [];
    const checked = new Map(data.repositories?.map((repo) => [repo.id, repo.connectionId]));
    const counts = new Map<string, RepoPulseCount>();
    const observations = new Map<string, Observation>();
    if (data.runs) {
      for (const id of checked.keys()) if (!withheld.includes(id)) counts.set(id, { inFlight: 0, needsYou: 0, hasDecision: false });
    }
    const active: PulseRunItem[] = [];
    for (const run of data.runs ?? []) {
      const { runId, repoId, repoName, workItemKey, title, state } = run;
      if (isTerminal(state) || withheld.includes(repoId)) continue;
      if (data.repositories && (!run.connectionId || checked.get(repoId) !== run.connectionId)) continue;
      const count = counts.get(repoId) ?? { inFlight: 0, needsYou: 0, hasDecision: false };
      const pending = run.pendingItems ?? [];
      observations.set(identity(run), { connectionId: run.connectionId, repoId, stage: run.stage, pending: pending.map(({ id }) => id) });
      const decisions = pending.filter((item) => item.kind === 'decision');
      const decision = decisions[0];
      const item = decision ?? pending[0];
      count.inFlight++;
      if (item) count.needsYou++;
      count.hasDecision ||= !!decision;
      counts.set(repoId, count);
      active.push({
        runId, repoId, repoName, workItemKey, title, state, decisionLabel: decision?.label ?? null, decisionCount: decisions.length,
        ...(run.connectionId && { connectionId: run.connectionId }),
        ...(run.stage && { stage: run.stage }),
        href: `/runs/${encodeURIComponent(runId)}${item ? `#pending-${encodeURIComponent(item.id)}` : ''}`,
        ...(item && { since: item.since, pendingId: item.id, pendingLabel: item.label }),
      });
    }
    // A connection retirement also supersedes any outstanding summary read.
    reads.next();
    stale = false;
    summary = data.summary ?? null;
    unchecked = withheld;
    repoCounts = counts;
    activeRuns = active;
    latest = observations;
    if (!data.runs) {
      departure = undefined;
      awayChanges = [];
    } else {
      if (departure) {
        for (const [key, { connectionId, repoId }] of departure) {
          if (withheld.includes(repoId) || (data.repositories && checked.get(repoId) !== connectionId)) departure.delete(key);
        }
      }
      updateAway();
    }
  }

  function stillWaiting(item: PulseRunItem, view: QueueAccess) {
    if ('connections' in view) return view.connections.some((connection) =>
      connection.access === 'checked' && connection.state === 'connected' &&
      connection.id === item.connectionId && connection.repoId === item.repoId);
    if (view.unchecked.some((repo) => repo.id === item.repoId) ||
      !view.repositories.some((repo) => repo.id === item.repoId && repo.connectionId === item.connectionId)) return false;
    // Overview and Runs may have fresher evidence than the shell's last poll.
    return !view.runs || view.runs.some((run) => run.runId === item.runId && run.repoId === item.repoId &&
      run.connectionId === item.connectionId && !isTerminal(run.state) && run.pendingItems.some(({ id }) => id === item.pendingId));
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
    if (!hidden && document.hidden) {
      departure = latest;
      partialAtDeparture = !!unchecked.length || incomplete;
      awayChanges = [];
    }
    hidden = document.hidden;
    if (!hidden) {
      updateAway();
      void checkBuildNow();
      if (serverUnreachable) void checkHealth();
    }
  }, { signal });

  async function loadSummary(session: AbortSignal) {
    const ticket = reads.next();
    try {
      const response = await tracedFetch('/api/runs?range=7d', { signal: session });
      if (session.aborted || !reads.current(ticket)) return;
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) recordOverview({});
        else stale = true;
        if (response.status >= 500) void checkHealth();
        return;
      }
      const data: RunsOverviewDto = await response.json();
      if (session.aborted || !reads.current(ticket)) return;
      if (!data.summary) { stale = true; return; }
      recordOverview(data);
      if (serverUnreachable) void checkHealth();
    } catch {
      if (session.aborted || !reads.current(ticket)) return;
      stale = true;
      if (!offline) void checkHealth();
    }
  }

  function stopRunners() {
    clearInterval(timer);
    timer = undefined;
    runnersOnline = null;
    runners.next();
  }
  async function loadRunners(session: AbortSignal) {
    const ticket = runners.next();
    try {
      const response = await tracedFetch('/api/runners', { signal: session });
      if (session.aborted || !runners.current(ticket)) return;
      if (response.status === 401) return stopRunners();
      if (!response.ok) return;
      const data = await response.json() as { runners?: { online?: boolean }[] };
      if (!session.aborted && runners.current(ticket) && Array.isArray(data?.runners)) {
        runnersOnline = data.runners.filter((runner) => runner.online === true).length;
      }
    } catch {
      if (!session.aborted && !offline) void checkHealth();
    }
  }
  function clearSession() {
    stopRunners();
    recordOverview({});
    authRescue = null;
  }
  return {
    get summary() { return summary; },
    get unchecked() { return unchecked.length; },
    get runnersOnline() { return runnersOnline; },
    get activeRuns() { return activeRuns; },
    get awayChanges() { return stale ? [] : awayChanges; },
    get awayPartial() { return partialAtDeparture || !!unchecked.length || incomplete; },
    dismissAway() { awayChanges = []; },
    get needsYouQueue() { return needsYouQueue; },
    get repoCounts() { return stale || incomplete ? unavailable : repoCounts; },
    get offline() { return offline; },
    get serverUnreachable() { return serverUnreachable; },
    get backgroundAttention() { return hidden && summary?.needsYouHasDecision ? summary.needsYouRuns : 0; },
    get buildUpdateAvailable() { return update !== null && update !== dismissed; },
    get authRescue() { return authRescue; },
    otherScopeNeedsYou(scope: string | null, view?: QueueAccess) {
      const other = scope ? needsYouQueue.filter((item) => item.repoId !== scope && (!view || stillWaiting(item, view))) : [];
      const partial = unchecked.some((repoId) => repoId !== scope) || !!view && ('connections' in view
        ? view.connections.some((connection) => connection.repoId !== scope && connection.access !== 'checked')
        : view.unchecked.some((repo) => repo.id !== scope));
      return {
        count: other.length, hasDecision: other.some((item) => !!item.decisionLabel),
        items: stale ? [] : other, partial, incomplete, stale,
      };
    },
    recordOverview, loadSummary, loadRunners, checkHealth, checkBuildNow, clearSession,
    startRunners(session: AbortSignal) {
      clearInterval(timer);
      timer = setInterval(() => { if (!document.hidden && !session.aborted) void loadRunners(session); }, RUNNERS_POLL_MS);
    },
    recordInitialBuild(value: string | null) { revision = value; },
    dismissUpdate() { dismissed = update; },
    reportAuthWriteBlocked(unsavedText?: string) { authRescue = unsavedText ? { unsavedText } : {}; },
    dismissAuthRescue() { authRescue = null; },
    dispose() { lifetime.abort(); clearSession(); },
  };
}

/** View-facing ports; only the shell starts polling and publishes snapshots. */
export type ShellPulse = Pick<ReturnType<typeof createShellPulse>,
  'repoCounts' | 'needsYouQueue' | 'activeRuns' | 'otherScopeNeedsYou' | 'reportAuthWriteBlocked' | 'dismissAuthRescue'>;
